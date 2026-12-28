/**
 * Room client: owns the socket, the membership log sync, the mailbox order
 * (store -> receipt outbox -> ack) and the outbox retry loop.
 * Crypto is loaded lazily on first use so importing/starting Pi stays cheap.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	BlobTransport,
	Connect,
	Connection,
	JoinProgress,
	Peer,
	RoomClient,
	RoomError as RoomErrorType,
	RoomEvent,
	RoomSnapshot,
	SendOptions,
	SocketLike,
} from "../interfaces.ts";
import { t } from "../i18n/index.ts";
import { loadCrypto, type ClientCrypto, type Identity } from "../protocol/crypto.ts";
import { b64, randomId, sha256, unb64, utf8 } from "../protocol/encoding.ts";
import { encodeFrame, parseRelayFrame, type ClientFrame, type RelayFrame } from "../protocol/frames.ts";
import { decodeInvite, encodeInvite, InviteError, isRelayUrl, checkJoinMac, joinMac, type Invite } from "../protocol/invite.ts";
import { LIMITS } from "../protocol/limits.ts";
import { sealMail, openMail, type Message } from "../protocol/messages.ts";
import {
	applyRecord,
	groupIdOf,
	recordHash,
	verifyLog,
	type Membership,
	type SignedRecord,
} from "../protocol/membership.ts";
import { sanitizeLine, isName } from "../protocol/sanitize.ts";
import { authPayload, joinPayload, recordPayload } from "../protocol/verify.ts";
import {
	itemKey,
	type Approval,
	type ApprovalKey,
	type GroupState,
	type Item,
	type OutRecord,
	type OutStatus,
	type RoomStore,
} from "../store/store.ts";
import { RoomError } from "../interfaces.ts";

export interface RoomClientOptions {
	store: RoomStore;
	connect: Connect;
	now?: () => number;
	hostname?: string;
	/** How often this window looks at what other windows changed. */
	syncMs?: number;
}

const PUB = /^[A-Za-z0-9_-]{43}$/;
const APPEND_CONFIRM_MS = 10_000;

const syncFingerprint = (pub: string): string =>
	createHash("sha256").update(pub, "utf8").digest("hex").slice(0, 8);

interface ConnCtx {
	id: number;
	socket: SocketLike;
	authed: boolean;
	closed: boolean;
	/** This socket is being closed on purpose (stop / blocked / succeeded join). */
	intentional: boolean;
	authResolve: (ok: boolean) => void;
	authPromise: Promise<boolean>;
	openedAt: number;
	lastSeen: number;
	opened: boolean;
}

interface CreatePending {
	state: GroupState;
	token: string;
	resolve: () => void;
	reject: (error: Error) => void;
}

interface JoinPending {
	invite: Invite;
	name: string;
	requestId: string;
	resolve: () => void;
	reject: (error: Error) => void;
	progress: (progress: JoinProgress) => void;
	settled: boolean;
}

interface ProbePending {
	invite: Invite;
	name: string;
	resolve: () => void;
	reject: (error: Error) => void;
	settled: boolean;
}

interface BlobWaiter {
	resolve: (value: any) => void;
	reject: (error: Error) => void;
}

const abortError = (): Error => {
	const error = new Error("aborted");
	error.name = "AbortError";
	return error;
};

export class RoomClientImpl implements RoomClient {
	private readonly store: RoomStore;
	private readonly connectFn: Connect;
	private readonly nowFn: () => number;

	private crypto?: ClientCrypto;
	private identity?: Identity;
	private peekedPub: string | undefined;
	private peeked = false;

	private ctx?: ConnCtx;
	private connSeq = 0;
	private socketOpen = false;
	private stopped = true;
	/** stop() was called (session shutdown): sending must not resurrect the socket. */
	private halted = false;
	private blockedReason: "removed" | "log_mismatch" | undefined;
	private membership: Membership | undefined;
	private onlinePubs = new Set<string>();
	private activeFlag = false;
	private elsewhere = 0;
	private everAuth = false;

	private listeners = new Set<(event: RoomEvent) => void>();
	private opQueue: Promise<void> = Promise.resolve();
	private sendWaiters = new Map<string, ((status: OutStatus) => void)[]>();
	private blobWaiters = new Map<string, BlobWaiter>();
	private inviteWaiters = new Map<string, BlobWaiter>();

	private frameTimes: number[] = [];
	private frameQueue: string[] = [];
	private pumpTimer: ReturnType<typeof setTimeout> | undefined;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private pingTimer: ReturnType<typeof setInterval> | undefined;
	private backoffExp = 0;
	private connectingPromise: Promise<boolean> | undefined;
	private syncTimer: ReturnType<typeof setInterval> | undefined;
	private readonly syncMs: number;
	private lastView = "";
	private rejectJoining: ((error: Error) => void) | undefined;

	private creating?: CreatePending;
	private joining?: JoinPending;
	private probing?: ProbePending;

	readonly blobs: BlobTransport;

	constructor(options: RoomClientOptions) {
		this.store = options.store;
		this.connectFn = options.connect;
		this.nowFn = options.now ?? (() => Date.now());
		this.syncMs = options.syncMs ?? 2000;
		this.blobs = {
			init: (blobId, to, size, chunks) =>
				this.blobCall(`ready:${blobId}`, () => {
					if (!this.requireOnline()) throw new RoomError("offline");
					this.sendFrame({ t: "blob_init", blobId, to, size, chunks });
				}).then(() => undefined),
			put: (blobId, index, sealed) =>
				this.blobCall(`ack:${blobId}:${index}`, () => {
					if (!this.requireOnline()) throw new RoomError("offline");
					this.sendFrame({ t: "blob_put", blobId, n: index, data: b64(sealed) });
				}).then(() => undefined),
			get: (blobId, index) =>
				this.blobCall<Uint8Array<ArrayBuffer>>(`data:${blobId}:${index}`, () => {
					if (!this.requireOnline()) throw new RoomError("offline");
					this.sendFrame({ t: "blob_get", blobId, n: index });
				}),
			abort: (blobId) => {
				this.cancelBlobWaiters(blobId);
				this.sendFrame({ t: "blob_abort", blobId });
			},
			done: (blobId) => {
				this.sendFrame({ t: "blob_done", blobId });
			},
		};
	}

	// ---- helpers ----

	private ownPub(): string | undefined {
		if (this.identity) return this.identity.pub;
		if (!this.peeked) {
			this.peeked = true;
			try {
				const raw = JSON.parse(readFileSync(join(this.store.root, "identity.json"), "utf8"));
				if (typeof raw?.pub === "string" && PUB.test(raw.pub)) this.peekedPub = raw.pub;
			} catch {
				/* no identity yet */
			}
		}
		return this.peekedPub;
	}

	private async ensureCrypto(): Promise<{ crypto: ClientCrypto; identity: Identity }> {
		if (!this.crypto) this.crypto = await loadCrypto();
		if (!this.identity) {
			this.identity = this.store.identity(this.crypto);
			this.peekedPub = this.identity.pub;
			this.peeked = true;
		}
		return { crypto: this.crypto, identity: this.identity };
	}

	private emit(event: RoomEvent): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch {
				/* a broken listener must not break the client */
			}
		}
	}

	private changed(): void {
		this.emit({ type: "changed" });
	}

	private enqueueOp(fn: () => Promise<void>): void {
		this.opQueue = this.opQueue
			.then(fn)
			.catch(() => {
				/* ops report through events; the chain must survive */
			});
	}

	private requireOnline(): boolean {
		return Boolean(this.ctx && !this.ctx.closed && this.ctx.authed && !this.blockedReason);
	}

	private groupUrl(group: GroupState): string {
		return `${group.relayUrl.replace(/\/+$/, "")}/g/${group.groupId}`;
	}

	private deriveMembers(group: GroupState): { members: Record<string, string>; owner: string } {
		const members: Record<string, string> = {};
		let owner = group.ownerPub;
		for (const signed of group.log) {
			const record = signed?.record;
			if (!record) continue;
			if (record.kind === "genesis") {
				owner = record.pub;
				members[record.pub] = record.name;
			} else if (record.kind === "member_add") members[record.pub] = record.name;
			else delete members[record.pub];
		}
		return { members, owner };
	}

	private currentMembership(): Membership | undefined {
		const group = this.store.group();
		if (!group) return undefined;
		if (this.membership && this.membership.groupId === group.groupId && this.membership.head.seq === (group.log.at(-1)?.record.seq ?? -1)) {
			return this.membership;
		}
		return undefined;
	}

	private async verifiedMembership(group: GroupState): Promise<Membership> {
		const cached = this.currentMembership();
		if (cached) return cached;
		const crypto = await loadCrypto();
		const membership = await verifyLog(group.log, { groupId: group.groupId, owner: group.ownerPub }, crypto.verifier);
		this.membership = membership;
		return membership;
	}

	// ---- snapshot / subscription ----

	snapshot(): RoomSnapshot {
		const group = this.store.group();
		const own = this.ownPub();
		if (!group) {
			return {
				connection: "none",
				active: false,
				name: undefined,
				isOwner: false,
				peers: [],
				approvals: { ask: "auto", answer: "auto", file: "auto" },
				elsewhere: this.elsewhere,
			};
		}
		// The verified copy only while it matches the log on disk: another window may have removed somebody.
		const verified = this.currentMembership();
		const { members, owner } = verified ?? this.deriveMembers(group);
		const peers: Peer[] = Object.entries(members).map(([pub, name]) => ({
			pub,
			name,
			// Presence is only known while connected.
			online: this.ctx?.authed === true && !this.ctx.closed && this.onlinePubs.has(pub),
			owner: pub === owner,
			self: pub === own,
			fingerprint: syncFingerprint(pub),
		}));
		let connection: Connection;
		if (this.blockedReason) connection = "blocked";
		else if (!group.enabled || this.stopped) connection = "off";
		else if (this.ctx && !this.ctx.closed && this.ctx.authed) connection = "online";
		else if (this.everAuth || this.reconnectTimer) connection = "reconnecting";
		else connection = "connecting";
		return {
			connection,
			...(this.blockedReason ? { blockedReason: this.blockedReason } : {}),
			active: this.activeFlag && connection === "online",
			name: group.name,
			isOwner: own !== undefined && own === group.ownerPub,
			peers,
			approvals: { ...group.approvals },
			elsewhere: this.elsewhere,
		};
	}

	subscribe(listener: (event: RoomEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	// ---- connection lifecycle ----

	async start(): Promise<void> {
		const group = this.store.group();
		if (!group) return;
		this.stopped = false;
		this.halted = false;
		this.startSync();
		if (!group.enabled || this.blockedReason) return;
		await this.attemptConnect();
	}

	// Other windows share the store: `/chat off`, leaving, approvals and cards must reach this one.
	private startSync(): void {
		if (this.syncTimer) return;
		this.syncTimer = setInterval(() => {
			try {
				this.sync();
			} catch {
				/* a bad read is retried on the next tick */
			}
		}, this.syncMs);
		this.syncTimer.unref?.();
	}

	private stopSync(): void {
		if (this.syncTimer) clearInterval(this.syncTimer);
		this.syncTimer = undefined;
	}

	private sync(): void {
		const group = this.store.group();
		if (!group || !group.enabled) {
			this.clearReconnect();
			this.closeSocket(true);
		} else if (!this.halted && !this.blockedReason) {
			const ctx = this.ctx;
			const busy = this.creating || this.joining || this.probing;
			if (!ctx || ctx.closed) {
				if (!this.reconnectTimer && !this.connectingPromise && !busy) void this.start().catch(() => undefined);
			} else if (!busy) {
				const now = this.nowFn();
				// A dead network leaves a socket that looks open: no pong, no close.
				const silent = ctx.authed ? now - ctx.lastSeen > LIMITS.deadMs : now - ctx.openedAt > 20_000;
				if (silent) this.closeSocket(false);
				else if (ctx.authed && this.activeFlag) this.flushUnsent((record) => record.createdAt <= now - LIMITS.outboxTakeoverMs);
			}
		}
		const view = JSON.stringify([group?.enabled, group?.approvals, group?.log.length, this.store.pendingCards().map((c) => c.card)]);
		if (view !== this.lastView) {
			this.lastView = view;
			this.changed();
		}
	}

	stop(): void {
		this.stopped = true;
		this.halted = true;
		this.stopSync();
		this.cancelPending(new RoomError("offline"));
		this.clearReconnect();
		this.closeSocket(true);
	}

	/** Nobody may be left awaiting a join or a create whose socket we are closing. */
	private cancelPending(error: Error): void {
		const { joining, probing, creating } = this;
		this.joining = undefined;
		this.probing = undefined;
		this.creating = undefined;
		if (joining && !joining.settled) {
			joining.settled = true;
			joining.reject(error);
		}
		if (probing && !probing.settled) {
			probing.settled = true;
			probing.reject(error);
		}
		this.rejectJoining?.(error);
		creating?.reject(error);
	}

	private clearReconnect(): void {
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
		}
	}

	private closeSocket(intentional: boolean): void {
		const ctx = this.ctx;
		if (!ctx || ctx.closed) return;
		ctx.intentional = intentional;
		try {
			ctx.socket.close();
		} catch {
			/* already gone */
		}
		// Tidy up synchronously so a fresh connection can start right away;
		// the socket's own close event will no-op afterwards.
		this.onSocketGone(ctx);
	}

	private scheduleReconnect(immediate = false): void {
		if (this.stopped || this.blockedReason) return;
		const group = this.store.group();
		if (!group || !group.enabled) return;
		if (this.reconnectTimer) return;
		const delay = immediate ? 0 : Math.min(LIMITS.backoffMaxMs, LIMITS.backoffMinMs * 2 ** this.backoffExp);
		this.backoffExp = Math.min(this.backoffExp + 1, 10);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			void this.attemptConnect();
		}, delay);
		this.reconnectTimer.unref?.();
		this.changed();
	}

	private async attemptConnect(): Promise<boolean> {
		if (this.ctx && !this.ctx.closed) return this.ctx.authPromise;
		if (this.connectingPromise) return this.connectingPromise;
		const group = this.store.group();
		if (!group || !group.enabled || this.blockedReason) return false;
		this.connectingPromise = (async () => {
			try {
				const { identity } = await this.ensureCrypto();
				// The group may have changed while crypto loaded.
				const fresh = this.store.group();
				if (!fresh || !fresh.enabled || this.blockedReason || this.stopped) return false;
				if (this.ctx && !this.ctx.closed) return this.ctx.authPromise;
				const ctx = this.openSocket(this.groupUrl(fresh));
				void identity;
				return await ctx.authPromise;
			} finally {
				this.connectingPromise = undefined;
			}
		})();
		return this.connectingPromise;
	}

	private openSocket(url: string): ConnCtx {
		const socket = this.connectFn(url);
		let authResolve!: (ok: boolean) => void;
		const authPromise = new Promise<boolean>((resolve) => {
			authResolve = resolve;
		});
		const ctx: ConnCtx = {
			id: ++this.connSeq,
			socket,
			authed: false,
			closed: false,
			intentional: false,
			authResolve,
			authPromise,
			openedAt: this.nowFn(),
			lastSeen: this.nowFn(),
			opened: false,
		};
		this.ctx = ctx;
		this.socketOpen = false;
		this.frameQueue = [];

		socket.onopen = () => {
			if (this.ctx !== ctx || ctx.closed) return;
			this.socketOpen = true;
			ctx.opened = true;
			this.startPing(ctx);
		};
		socket.onmessage = (event) => {
			if (this.ctx !== ctx || ctx.closed) return;
			ctx.lastSeen = this.nowFn();
			this.onSocketMessage(ctx, String(event.data));
		};
		const gone = () => this.onSocketGone(ctx);
		socket.onclose = gone;
		socket.onerror = gone;
		return ctx;
	}

	private startPing(ctx: ConnCtx): void {
		this.stopPing();
		this.pingTimer = setInterval(() => {
			if (this.ctx === ctx && !ctx.closed && this.socketOpen) {
				try {
					ctx.socket.send("ping");
				} catch {
					/* close handler will tidy up */
				}
			}
		}, LIMITS.pingMs);
		this.pingTimer.unref?.();
	}

	private stopPing(): void {
		if (this.pingTimer) {
			clearInterval(this.pingTimer);
			this.pingTimer = undefined;
		}
	}

	private onSocketGone(ctx: ConnCtx): void {
		if (ctx.closed) return;
		ctx.closed = true;
		ctx.authed = false;
		ctx.authResolve(false);
		if (this.ctx === ctx) {
			this.ctx = undefined;
			this.socketOpen = false;
			this.stopPing();
			this.frameQueue = [];
			this.activeFlag = false;
			this.rejectAllBlobWaiters(new RoomError("offline"));
			this.resolveAllSendWaiters();
		}
		// A join/probe socket dying is handled by its own recovery path.
		if (this.joining && !this.joining.settled && !ctx.intentional) {
			const joining = this.joining;
			this.joining = undefined;
			if (!ctx.opened) {
				joining.settled = true;
				joining.reject(new RoomError("offline"));
				return;
			}
			void this.recoverJoin(joining).catch(() => undefined);
			return;
		}
		if (this.probing && !this.probing.settled && !ctx.intentional) {
			const probing = this.probing;
			this.probing = undefined;
			probing.settled = true;
			probing.reject(new RoomError("not_member"));
			return;
		}
		if (this.creating && !ctx.intentional) {
			const creating = this.creating;
			this.creating = undefined;
			creating.reject(new RoomError("offline"));
			return;
		}
		if (ctx.intentional || this.stopped || this.blockedReason) {
			this.changed();
			return;
		}
		this.scheduleReconnect();
		this.changed();
	}

	private setBlocked(reason: "removed" | "log_mismatch"): void {
		this.blockedReason = reason;
		this.backoffExp = 0;
		this.clearReconnect();
		this.onlinePubs = new Set(
			this.membership ? Object.keys(this.membership.members).filter((pub) => pub !== this.ownPub()) : [],
		);
		this.emit({ type: "problem", problem: reason === "removed" ? "not_member" : "bad_record", ref: "log" });
		this.closeSocket(true);
		this.changed();
	}

	// ---- frame IO (rate limited to 500 frames / 10 s, below the relay's 600) ----

	private sendFrame(frame: ClientFrame): boolean {
		const ctx = this.ctx;
		if (!ctx || ctx.closed || !this.socketOpen) return false;
		this.frameQueue.push(encodeFrame(frame));
		this.pumpFrames();
		return true;
	}

	private pumpFrames(): void {
		const ctx = this.ctx;
		if (!ctx || ctx.closed) return;
		const now = this.nowFn();
		this.frameTimes = this.frameTimes.filter((at) => at > now - LIMITS.rateWindowMs);
		const budget = 500;
		while (this.frameQueue.length > 0 && this.frameTimes.length < budget) {
			const data = this.frameQueue.shift()!;
			try {
				ctx.socket.send(data);
			} catch {
				return;
			}
			this.frameTimes.push(this.nowFn());
		}
		if (this.frameQueue.length > 0 && !this.pumpTimer) {
			this.pumpTimer = setTimeout(() => {
				this.pumpTimer = undefined;
				this.pumpFrames();
			}, 50);
			this.pumpTimer.unref?.();
		}
	}

	private onSocketMessage(ctx: ConnCtx, data: string): void {
		if (data === "pong") return;
		const frame = parseRelayFrame(data);
		if (!frame) {
			this.emit({ type: "problem", problem: "unreadable" });
			return;
		}
		switch (frame.t) {
			case "challenge":
				void this.onChallenge(ctx, frame.nonce, frame.connId);
				return;
			case "created":
				this.onCreated();
				return;
			case "auth_ok":
				this.enqueueOp(() => this.onAuthOk(ctx, frame));
				return;
			case "welcome":
				this.onWelcome(frame.records);
				return;
			case "join_hold":
				if (this.joining && !this.joining.settled) {
					void this.joinProgress(this.joining, "waiting", frame.expiresAt);
				}
				return;
			case "join_reject":
				if (this.joining && !this.joining.settled) {
					const joining = this.joining;
					this.joining = undefined;
					joining.settled = true;
					this.closeSocket(true);
					const error = new Error("join_rejected") as Error & { code?: string };
					error.code = "join_rejected";
					joining.reject(error);
				}
				return;
			case "join_request":
				this.enqueueOp(() => this.onJoinRequest(frame));
				return;
			case "join_cancelled": {
				const item = this.findJoinItem(frame.requestId);
				if (item) this.store.close(item.key, "cancelled");
				this.changed();
				return;
			}
			case "member":
				this.enqueueOp(() => this.onMemberRecord(frame.record));
				return;
			case "presence":
				if (frame.online) this.onlinePubs.add(frame.pub);
				else this.onlinePubs.delete(frame.pub);
				this.changed();
				return;
			case "active":
				this.enqueueOp(async () => {
					if (this.ctx !== ctx) return;
					this.activeFlag = frame.active;
					if (frame.active) {
						this.elsewhere = 0;
						this.flushUnsent((record) => record.createdAt <= this.nowFn() - LIMITS.outboxTakeoverMs);
					}
					this.changed();
				});
				this.changed();
				return;
			case "notify":
				this.elsewhere = frame.count;
				this.changed();
				return;
			case "mail":
				// Decide inside the op queue: auth_ok (which sets activeFlag) is
				// enqueued ahead of the mail the relay flushes right after it.
				this.enqueueOp(() => this.onMail(frame));
				void ctx;
				return;
			case "stored": {
				this.store.markStored(frame.mid, frame.seq, frame.expiresAt);
				this.emit({ type: "out", mid: frame.mid });
				this.resolveSendWaiter(frame.mid);
				this.changed();
				return;
			}
			case "invite_ok": {
				const waiter = this.inviteWaiters.get(frame.inviteId);
				if (waiter) {
					this.inviteWaiters.delete(frame.inviteId);
					waiter.resolve(undefined);
				}
				return;
			}
			case "blob_ready":
				this.resolveBlobWaiter(`ready:${frame.blobId}`, undefined);
				return;
			case "blob_ack":
				this.resolveBlobWaiter(`ack:${frame.blobId}:${frame.n}`, undefined);
				return;
			case "blob":
				this.resolveBlobWaiter(`data:${frame.blobId}:${frame.n}`, unb64(frame.data));
				return;
			case "error":
				this.onErrorFrame(frame.code, frame.ref);
				return;
		}
	}

	private async onChallenge(ctx: ConnCtx, nonce: string, connId: string): Promise<void> {
		try {
			if (this.creating) {
				this.createChallenge = { nonce, connId };
				const { token, state } = this.creating;
				this.sendFrame({ t: "create", token, ownerPub: state.ownerPub, salt: state.salt, genesis: state.log[0]! });
				return;
			}
			if (this.joining && !this.joining.settled) {
				const { invite, name, requestId } = this.joining;
				const { crypto, identity } = await this.ensureCrypto();
				if (this.ctx !== ctx || ctx.closed || !this.joining) return;
				const mac = await joinMac(invite, identity.pub, name);
				const sig = crypto.sign(identity, joinPayload(invite.groupId, nonce, connId, requestId, identity.pub));
				if (this.ctx !== ctx || ctx.closed || !this.joining) return;
				this.sendFrame({ t: "join", requestId, inviteId: invite.inviteId, pub: identity.pub, name, mac, sig });
				await this.joinProgress(this.joining, "sent", invite.expiresAt);
				return;
			}
			if (this.probing && !this.probing.settled) {
				await this.sendAuth(ctx, nonce, connId, this.probing.invite.groupId, -1, undefined);
				return;
			}
			const group = this.store.group();
			if (!group) return;
			const head = group.log.at(-1);
			await this.sendAuth(ctx, nonce, connId, group.groupId, head?.record.seq ?? -1, head ? await recordHash(head) : undefined);
		} catch {
			this.closeSocket(true);
		}
	}

	private async sendAuth(ctx: ConnCtx, nonce: string, connId: string, groupId: string, seq: number, hash: string | undefined): Promise<void> {
		const { crypto, identity } = await this.ensureCrypto();
		if (this.ctx !== ctx || ctx.closed) return;
		const sig = crypto.sign(identity, authPayload(groupId, identity.pub, nonce, connId));
		this.sendFrame({ t: "auth", pub: identity.pub, sig, seq, ...(hash ? { hash } : {}) });
	}

	private onCreated(): void {
		const creating = this.creating;
		if (!creating) return;
		this.creating = undefined;
		if (!this.store.createGroup(creating.state)) {
			// Another window created it first (or we raced ourselves); the stored one wins.
			const existing = this.store.group();
			if (!existing || existing.groupId !== creating.state.groupId) {
				creating.reject(new RoomError("group_exists"));
				this.closeSocket(true);
				return;
			}
		}
		creating.resolve();
		// Auth on the same connection; the challenge handler is gone, so sign with the
		// nonce/connId we still owe: we stored them in onChallenge via creating? Instead,
		// the relay will not re-challenge. We kept nonce/connId on the pending object.
		void this.authAfterCreate();
	}

	private createChallenge: { nonce: string; connId: string } | undefined;

	private async authAfterCreate(): Promise<void> {
		const ctx = this.ctx;
		const challenge = this.createChallenge;
		this.createChallenge = undefined;
		if (!ctx || !challenge) return;
		const group = this.store.group() ?? undefined;
		if (!group) return;
		await this.sendAuth(ctx, challenge.nonce, challenge.connId, group.groupId, -1, undefined);
	}

	private async joinProgress(joining: JoinPending, state: "sent" | "waiting", expiresAt?: number): Promise<void> {
		const { identity } = await this.ensureCrypto();
		const progress: JoinProgress = {
			state,
			expiresAt,
			ownerFingerprint: syncFingerprint(joining.invite.ownerPub),
			ownFingerprint: syncFingerprint(identity.pub),
		};
		try {
			joining.progress(progress);
		} catch {
			/* UI callback must not break joining */
		}
	}

	// ---- membership sync ----

	private async onAuthOk(ctx: ConnCtx, frame: Extract<RelayFrame, { t: "auth_ok" }>): Promise<void> {
		if (this.probing && !this.probing.settled) {
			await this.onProbeAuthOk(ctx, frame);
			return;
		}
		const group = this.store.group();
		if (!group) {
			ctx.authResolve(false);
			return;
		}
		const { crypto, identity } = await this.ensureCrypto();
		let membership: Membership;
		let persistLog: SignedRecord[] | undefined;
		try {
			const result = await this.syncLog(group, frame.records, frame.headSeq, frame.headHash, crypto);
			membership = result.membership;
			persistLog = result.persistLog;
		} catch {
			ctx.authResolve(false);
			this.setBlocked("log_mismatch");
			return;
		}
		if (persistLog) {
			this.store.updateGroup((state) => {
				const merged = mergeLogs(state.log, persistLog!);
				if (!merged) return undefined;
				if (merged.length === state.log.length && merged.every((r, i) => r === state.log[i] || sameRecord(r, state.log[i]!))) return undefined;
				state.log = merged;
				return state;
			});
			// Re-read: another window may hold a newer log.
			const fresh = this.store.group();
			if (fresh && fresh.groupId === group.groupId) {
				try {
					this.membership = await verifyLog(fresh.log, { groupId: group.groupId, owner: group.ownerPub }, crypto.verifier);
				} catch {
					this.membership = membership;
				}
			} else {
				this.membership = membership;
			}
		} else {
			this.membership = membership;
		}
		const current = this.membership;
		if (!current.members[identity.pub]) {
			ctx.authResolve(false);
			this.setBlocked("removed");
			return;
		}
		ctx.authed = true;
		this.everAuth = true;
		this.backoffExp = 0;
		this.onlinePubs = new Set(frame.online);
		this.activeFlag = frame.active;
		this.elsewhere = frame.active ? 0 : frame.pending;
		ctx.authResolve(true);
		this.changed();
		// Re-open stored invites so the relay knows them again on this connection.
		const fresh = this.store.group();
		if (fresh && identity.pub === fresh.ownerPub) {
			for (const invite of fresh.invites) {
				if (invite.expiresAt > this.nowFn()) {
					this.sendFrame({ t: "invite_open", inviteId: invite.inviteId, expiresAt: invite.expiresAt });
				}
			}
		}
		this.flushUnsent();
	}

	private async syncLog(
		group: GroupState,
		records: SignedRecord[],
		headSeq: number,
		headHash: string,
		crypto: ClientCrypto,
	): Promise<{ membership: Membership; persistLog?: SignedRecord[] }> {
		const expected = { groupId: group.groupId, owner: group.ownerPub };
		const stored = group.log;
		if (stored.length === 0) {
			const membership = await verifyLog(records, expected, crypto.verifier);
			if (membership.head.seq !== headSeq || membership.head.hash !== headHash) throw new Error("head mismatch");
			return { membership, persistLog: records };
		}
		const storedMembership = await verifyLog(stored, expected, crypto.verifier);
		if (headSeq < storedMembership.head.seq) throw new Error("rollback");
		if (records.length > 0 && records[0]!.record.seq === 0) {
			// Full log replacement: must be a compatible extension of what we stored.
			const full = await verifyLog(records, expected, crypto.verifier);
			if (full.head.seq !== headSeq || full.head.hash !== headHash) throw new Error("head mismatch");
			for (let i = 0; i < Math.min(stored.length, records.length); i++) {
				if ((await recordHash(records[i]!)) !== (await recordHash(stored[i]!))) throw new Error("fork");
			}
			if (records.length === stored.length) return { membership: full };
			return { membership: full, persistLog: records };
		}
		let state = storedMembership;
		for (const record of records) state = await applyRecord(state, record, crypto.verifier);
		if (state.head.seq !== headSeq || state.head.hash !== headHash) throw new Error("head mismatch");
		if (records.length === 0) return { membership: state };
		return { membership: state, persistLog: [...stored, ...records] };
	}

	private async onMemberRecord(signed: SignedRecord): Promise<void> {
		const group = this.store.group();
		if (!group || this.blockedReason) return;
		const { crypto, identity } = await this.ensureCrypto();
		let membership = this.membership;
		if (!membership || membership.groupId !== group.groupId) {
			try {
				membership = await verifyLog(group.log, { groupId: group.groupId, owner: group.ownerPub }, crypto.verifier);
			} catch {
				return;
			}
			this.membership = membership;
		}
		const record = signed?.record;
		if (!record || typeof record.seq !== "number") return;
		if (record.seq <= membership.head.seq) {
			const known = group.log[record.seq];
			if (known && (await recordHash(known)) === (await recordHash(signed))) return; // echo of our own append
			// Fork or rollback: resync from the relay.
			this.closeSocket(false);
			this.scheduleReconnect(true);
			return;
		}
		if (record.seq !== membership.head.seq + 1 || record.prev !== membership.head.hash) {
			this.closeSocket(false);
			this.scheduleReconnect(true);
			return;
		}
		let next: Membership;
		try {
			next = await applyRecord(membership, signed, crypto.verifier);
		} catch {
			this.setBlocked("log_mismatch");
			return;
		}
		this.membership = next;
		this.store.updateGroup((state) => {
			if (state.log.length === record.seq) {
				state.log = [...state.log, signed];
				return state;
			}
			if (state.log.length > record.seq && sameRecord(state.log[record.seq]!, signed)) return undefined;
			return undefined;
		});
		if (record.kind === "member_remove" || record.kind === "member_leave") {
			this.onlinePubs.delete(record.pub);
			if (record.pub === identity.pub && record.kind === "member_remove") {
				this.setBlocked("removed");
				return;
			}
		}
		this.changed();
	}

	// ---- errors ----

	private onErrorFrame(code: string, ref: string | undefined): void {
		const errCode = code as string;
		if (this.joining && !this.joining.settled) {
			const joining = this.joining;
			this.joining = undefined;
			joining.settled = true;
			this.closeSocket(true);
			joining.reject(new RoomError(errCode as any));
			return;
		}
		if (this.probing && !this.probing.settled) {
			const probing = this.probing;
			this.probing = undefined;
			probing.settled = true;
			this.closeSocket(true);
			probing.reject(new RoomError(errCode as any));
			return;
		}
		if (this.creating) {
			const creating = this.creating;
			this.creating = undefined;
			this.closeSocket(true);
			creating.reject(new RoomError(errCode as any));
			return;
		}
		if (!this.ctx?.authed && errCode === "not_member") {
			this.setBlocked("removed");
			return;
		}
		if (ref) {
			this.rejectBlobWaiterMatching(ref, new RoomError(errCode as any));
			const inviteWaiter = this.inviteWaiters.get(ref);
			if (inviteWaiter) {
				this.inviteWaiters.delete(ref);
				inviteWaiter.reject(new RoomError(errCode as any));
			}
			const record = this.store.outRecord(ref);
			if (record && errCode !== "rate_limited") {
				this.store.markFailed(ref, errCode);
				this.emit({ type: "out", mid: ref });
				this.resolveSendWaiter(ref);
			}
		}
		this.emit({ type: "problem", problem: errCode as any, ref });
		this.changed();
	}

	// ---- mail ----

	private async onMail(frame: Extract<RelayFrame, { t: "mail" }>): Promise<void> {
		if (!this.ctx?.authed || !this.activeFlag) {
			// Not the active window (yet): never process or ack; the relay
			// redelivers when this window becomes active or reconnects.
			this.elsewhere += 1;
			this.changed();
			return;
		}
		const group = this.store.group();
		// Turned off in another window: leave the mail on the relay.
		if (!group || !group.enabled || this.blockedReason) return;
		const { crypto, identity } = await this.ensureCrypto();
		const fresh = this.store.group();
		if (!fresh) return;
		let members = this.currentMembership()?.members ?? this.deriveMembers(fresh).members;
		const result = openMail(crypto, identity, frame.sealed, {
			groupId: fresh.groupId,
			from: frame.from,
			mid: frame.mid,
			isMember: (pub) => members[pub] !== undefined,
			now: this.nowFn(),
		});
		if (!result.ok) {
			if (result.reason === "clock") {
				this.emit({ type: "problem", problem: "clock", ref: frame.mid });
				return; // not acked: redelivery after the clock is fixed
			}
			this.emit({ type: "problem", problem: "unreadable", ref: frame.mid });
			this.sendFrame({ t: "ack", from: frame.from, mid: frame.mid });
			return;
		}
		const mail = result.mail;
		if (mail.type === "receipt") {
			const record = this.store.outRecord(mail.body.of);
			if (record && record.to === frame.from) {
				this.store.markDelivered(mail.body.of);
				this.emit({ type: "out", mid: mail.body.of });
				this.resolveSendWaiter(mail.body.of);
			}
			this.sendFrame({ t: "ack", from: frame.from, mid: frame.mid });
			this.changed();
			return;
		}
		const key = itemKey(mail.from, mail.mid);
		const now = this.nowFn();
		const name = members[mail.from] ?? sanitizeLine(mail.from.slice(0, 8));
		let data: any;
		switch (mail.type) {
			case "chat":
				data = { text: mail.body.text, room: mail.body.room };
				break;
			case "ask":
				data = { question: mail.body.question };
				break;
			case "answer":
				data = { of: mail.body.of, ok: mail.body.ok, text: mail.body.text, by: mail.body.by };
				break;
			case "file":
			case "task":
			case "task_state":
			case "task_result":
				data = { ...mail.body };
				break;
			default:
				data = {};
		}
		const item: Item = {
			key,
			kind: mail.type,
			from: mail.from,
			name,
			mid: mail.mid,
			seq: frame.seq,
			ts: mail.ts,
			receivedAt: now,
			queued: frame.queued,
			expiresAt: now + LIMITS.mailTtlMs,
			data,
		};
		const isNew = this.store.addItem(item);
		// Receipt first (into the outbox, byte-identical on resend), then ack.
		// Files get their receipt only after the file is safely downloaded (T5 feature).
		if (mail.type !== "file") {
			await this.ensureReceipt(mail.from, mail.mid, fresh, name);
		}
		const ack = () => this.sendFrame({ t: "ack", from: frame.from, mid: frame.mid });
		// A redelivery of something a killed window stored but never finished is handled again.
		if (!isNew && (this.store.outcome(key) !== undefined || (mail.type === "chat" && this.store.handled(key)))) {
			ack();
			this.changed();
			return;
		}
		if (mail.type === "ask" || mail.type === "file") {
			this.store.ensureCard(key);
		}
		this.emit({ type: "item", item: this.store.item(key) ?? item });
		// Last: a window that dies before these lines gets the mail again.
		this.store.markHandled(key);
		ack();
		this.changed();
	}

	private async ensureReceipt(toPub: string, ofMid: string, group: GroupState, toName: string): Promise<void> {
		const { crypto, identity } = await this.ensureCrypto();
		const digest = await sha256(utf8(`pir-rcpt-v1:${ofMid}:${identity.pub}`));
		const mid = b64(digest.subarray(0, 16));
		const existing = this.store.outRecord(mid);
		if (existing) {
			if (this.store.outStatus(mid, this.nowFn()).state === "waiting") this.sendPost(existing);
			return;
		}
		const sealed = sealMail(crypto, identity, {
			v: 1,
			groupId: group.groupId,
			from: identity.pub,
			to: toPub,
			type: "receipt",
			mid,
			ts: this.nowFn(),
			body: { of: ofMid },
		});
		const record: OutRecord = {
			mid,
			to: toPub,
			toName,
			type: "receipt",
			preview: t().error.receipt(toName),
			sealed,
			rcpt: true,
			createdAt: this.nowFn(),
		};
		this.store.addOut(record);
		this.sendPost(record);
	}

	// ---- sending ----

	private sendPost(record: OutRecord): void {
		this.sendFrame({
			t: "post",
			mid: record.mid,
			to: record.to,
			sealed: record.sealed,
			...(record.rcpt ? { rcpt: true } : {}),
			...(record.blobId ? { blobId: record.blobId } : {}),
		});
	}

	private flushUnsent(predicate?: (record: OutRecord) => boolean): void {
		if (!this.requireOnline()) return;
		for (const record of this.store.unsent()) {
			if (!predicate || predicate(record)) this.sendPost(record);
		}
	}

	async send(to: string, message: Message, options: SendOptions, signal?: AbortSignal): Promise<{ mid: string; status: OutStatus }> {
		const group = this.store.group();
		if (!group) throw new RoomError("not_member");
		if (!group.enabled) throw new RoomError("off");
		if (this.blockedReason) throw new RoomError("not_member", this.blockedReason);
		const { crypto, identity } = await this.ensureCrypto();
		const mid = options.mid ?? randomId(16);
		let record = this.store.outRecord(mid);
		if (!record) {
			const sealed = sealMail(crypto, identity, {
				v: 1,
				groupId: group.groupId,
				from: identity.pub,
				to,
				mid,
				ts: this.nowFn(),
				...message,
			});
			const members = this.deriveMembers(group).members;
			record = {
				mid,
				to,
				toName: members[to] ?? sanitizeLine(to.slice(0, 8)),
				type: message.type,
				preview: options.preview,
				sealed,
				...(message.type === "receipt" ? { rcpt: true } : {}),
				...(options.blobId ? { blobId: options.blobId } : {}),
				createdAt: this.nowFn(),
				...(options.batch ? { batch: options.batch } : {}),
			};
			this.store.addOut(record);
			record = this.store.outRecord(mid) ?? record;
			// Local history items for asks/files we originate.
			if (message.type === "ask" || message.type === "file") {
				const now = this.nowFn();
				this.store.addItem({
					key: itemKey(identity.pub, mid),
					kind: message.type === "ask" ? "out_ask" : "out_file",
					from: identity.pub,
					name: group.name,
					mid,
					seq: 0,
					ts: now,
					receivedAt: now,
					queued: false,
					expiresAt: now + LIMITS.mailTtlMs,
					data: message.type === "ask" ? { to, question: (message.body as any).question } : { to, ...(message.body as any) },
				});
			}
		}
		if (signal?.aborted) return { mid, status: this.store.outStatus(mid, this.nowFn()) };
		if (!this.requireOnline()) {
			// Offline: the outbox keeps the sealed bytes; we flush on reconnect.
			if (!this.halted) void this.start();
			return { mid, status: this.store.outStatus(mid, this.nowFn()) };
		}
		this.sendPost(record);
		const status = await new Promise<OutStatus>((resolve) => {
			const done = (value: OutStatus) => {
				signal?.removeEventListener("abort", onAbort);
				resolve(value);
			};
			const onAbort = () => done(this.store.outStatus(mid, this.nowFn()));
			signal?.addEventListener("abort", onAbort, { once: true });
			const list = this.sendWaiters.get(mid) ?? [];
			list.push(done);
			this.sendWaiters.set(mid, list);
			// A refusal without a reference (e.g. rate limit) must not hang the caller.
			setTimeout(() => done(this.store.outStatus(mid, this.nowFn())), 15_000).unref?.();
			// It may already have been answered synchronously by a fast relay.
			const current = this.store.outStatus(mid, this.nowFn());
			if (current.state !== "waiting") done(current);
		});
		return { mid, status };
	}

	private resolveSendWaiter(mid: string): void {
		const list = this.sendWaiters.get(mid);
		if (!list) return;
		this.sendWaiters.delete(mid);
		const status = this.store.outStatus(mid, this.nowFn());
		for (const resolve of list) resolve(status);
	}

	private resolveAllSendWaiters(): void {
		for (const mid of [...this.sendWaiters.keys()]) this.resolveSendWaiter(mid);
	}

	// ---- blobs ----

	private blobCall<T>(key: string, send: () => void): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			try {
				send();
			} catch (error) {
				reject(error as Error);
				return;
			}
			const timer = setTimeout(() => {
				if (this.blobWaiters.delete(key)) reject(new RoomError("timeout"));
			}, 30_000);
			timer.unref?.();
			this.blobWaiters.set(key, {
				resolve: (value) => {
					clearTimeout(timer);
					resolve(value);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
		});
	}

	private resolveBlobWaiter(key: string, value: any): void {
		const waiter = this.blobWaiters.get(key);
		if (!waiter) return;
		this.blobWaiters.delete(key);
		waiter.resolve(value);
	}

	private rejectBlobWaiterMatching(ref: string, error: Error): void {
		for (const [key, waiter] of [...this.blobWaiters.entries()]) {
			if (key.includes(ref)) {
				this.blobWaiters.delete(key);
				waiter.reject(error);
			}
		}
	}

	private rejectAllBlobWaiters(error: Error): void {
		for (const waiter of this.blobWaiters.values()) waiter.reject(error);
		this.blobWaiters.clear();
	}

	private cancelBlobWaiters(blobId: string): void {
		this.rejectBlobWaiterMatching(blobId, new RoomError("storage", "blob aborted"));
	}

	// ---- group operations ----

	async createGroup(input: { relayUrl: string; token: string; name: string }): Promise<void> {
		const relayUrl = input.relayUrl.trim().replace(/\/+$/, "");
		if (!isRelayUrl(relayUrl)) throw new Error(t().error.relayAddress);
		if (!isName(input.name)) throw new Error(t().error.machineName);
		if (!input.token) throw new RoomError("bad_token");
		if (this.store.group()) throw new RoomError("group_exists");
		const { crypto, identity } = await this.ensureCrypto();
		if (this.store.group()) throw new RoomError("group_exists");
		this.stop();
		this.stopped = false;
		this.halted = false;
		this.blockedReason = undefined;
		this.backoffExp = 0;
		const salt = randomId(16);
		const groupId = await groupIdOf(identity.pub, salt);
		const record = {
			kind: "genesis" as const,
			seq: 0 as const,
			prev: "" as const,
			groupId,
			pub: identity.pub,
			name: input.name,
			salt,
			ts: this.nowFn(),
		};
		const genesis: SignedRecord = { record, sig: crypto.sign(identity, recordPayload(record as never)) };
		const state: GroupState = {
			relayUrl,
			groupId,
			ownerPub: identity.pub,
			salt,
			name: input.name,
			enabled: true,
			approvals: { ask: "auto", answer: "auto", file: "auto" },
			invites: [],
			log: [genesis],
		};
		const ctx = this.openSocket(`${relayUrl}/g/${groupId}`);
		await new Promise<void>((resolve, reject) => {
			const fail = setTimeout(() => {
				if (this.creating) {
					this.creating = undefined;
					this.closeSocket(true);
					reject(new RoomError("timeout"));
				}
			}, 15_000);
			fail.unref?.();
			this.creating = {
				state,
				token: input.token,
				resolve: () => {
					clearTimeout(fail);
					resolve();
				},
				reject: (error) => {
					clearTimeout(fail);
					reject(error);
				},
			};
		});
		const ok = await ctx.authPromise;
		if (!ok && this.store.group()?.groupId === groupId && !this.blockedReason) {
			// Created on the relay; reconnecting will finish the job.
			this.scheduleReconnect(true);
			return;
		}
		if (!ok) throw new RoomError("bad_auth");
	}

	async join(
		input: { code: string; name: string },
		onProgress: (progress: JoinProgress) => void,
		signal?: AbortSignal,
	): Promise<void> {
		const invite = decodeInvite(input.code, this.nowFn());
		if (!isName(input.name)) throw new Error(t().error.machineName);
		if (this.store.group()) throw new RoomError("group_exists");
		const { identity } = await this.ensureCrypto();
		void identity;
		if (signal?.aborted) throw abortError();
		this.stop();
		this.stopped = false;
		this.halted = false;
		this.blockedReason = undefined;
		const ctx = this.openSocket(`${invite.relayUrl.replace(/\/+$/, "")}/g/${invite.groupId}`);
		const joined = new Promise<void>((resolve, reject) => {
			this.rejectJoining = reject;
			this.joining = {
				invite,
				name: input.name,
				requestId: randomId(16),
				resolve,
				reject,
				progress: onProgress,
				settled: false,
			};
		});
		const onAbort = () => {
			if (this.joining && !this.joining.settled) {
				this.joining.settled = true;
				this.joining = undefined;
			}
			this.rejectJoining?.(abortError());
			this.closeSocket(true);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			await joined;
		} finally {
			signal?.removeEventListener("abort", onAbort);
			this.rejectJoining = undefined;
		}
		void ctx;
	}

	private async recoverJoin(joining: JoinPending): Promise<void> {
		// The welcome may have been lost after the owner added us: probe with a plain auth.
		try {
			const { identity } = await this.ensureCrypto();
			void identity;
			const groupId = joining.invite.groupId;
			const ctx = this.openSocket(`${joining.invite.relayUrl.replace(/\/+$/, "")}/g/${groupId}`);
			await new Promise<void>((resolve, reject) => {
				this.probing = { invite: joining.invite, name: joining.name, resolve, reject, settled: false };
				const fail = setTimeout(() => {
					if (this.probing) {
						this.probing = undefined;
						this.closeSocket(true);
						reject(new RoomError("timeout"));
					}
				}, 10_000);
				fail.unref?.();
				this.probing.resolve = () => {
					clearTimeout(fail);
					resolve();
				};
				this.probing.reject = (error) => {
					clearTimeout(fail);
					reject(error);
				};
				void ctx;
			});
			joining.settled = true;
			joining.resolve();
		} catch (error) {
			joining.settled = true;
			joining.reject(error as Error);
		}
	}

	private async onProbeAuthOk(ctx: ConnCtx, frame: Extract<RelayFrame, { t: "auth_ok" }>): Promise<void> {
		const probing = this.probing!;
		this.probing = undefined;
		probing.settled = true;
		try {
			const { crypto, identity } = await this.ensureCrypto();
			const membership = await verifyLog(
				frame.records,
				{ groupId: probing.invite.groupId, owner: probing.invite.ownerPub },
				crypto.verifier,
			);
			if (membership.head.seq !== frame.headSeq || membership.head.hash !== frame.headHash) throw new Error("head mismatch");
			if (membership.members[identity.pub] !== probing.name) throw new RoomError("not_member");
			const genesis = frame.records[0]!.record;
			if (genesis.kind !== "genesis") throw new Error("no genesis");
			const state: GroupState = {
				relayUrl: probing.invite.relayUrl.replace(/\/+$/, ""),
				groupId: probing.invite.groupId,
				ownerPub: probing.invite.ownerPub,
				salt: genesis.salt,
				name: probing.name,
				enabled: true,
				approvals: { ask: "auto", answer: "auto", file: "auto" },
				invites: [],
				log: frame.records,
			};
			this.store.createGroup(state);
			this.membership = membership;
			ctx.authed = true;
			this.everAuth = true;
			this.onlinePubs = new Set(frame.online);
			this.activeFlag = frame.active;
			this.elsewhere = frame.active ? 0 : frame.pending;
			ctx.authResolve(true);
			probing.resolve();
			this.changed();
		} catch (error) {
			ctx.authResolve(false);
			this.closeSocket(true);
			probing.reject(error as Error);
		}
	}

	private onWelcome(records: SignedRecord[]): void {
		const joining = this.joining;
		if (!joining || joining.settled) return;
		void (async () => {
			try {
				const { crypto, identity } = await this.ensureCrypto();
				if (this.joining !== joining || joining.settled) return;
				const membership = await verifyLog(
					records,
					{ groupId: joining.invite.groupId, owner: joining.invite.ownerPub },
					crypto.verifier,
				);
				if (membership.members[identity.pub] !== joining.name) throw new RoomError("not_member");
				const genesis = records[0]!.record;
				if (genesis.kind !== "genesis") throw new Error("no genesis");
				const state: GroupState = {
					relayUrl: joining.invite.relayUrl.replace(/\/+$/, ""),
					groupId: joining.invite.groupId,
					ownerPub: joining.invite.ownerPub,
					salt: genesis.salt,
					name: joining.name,
					enabled: true,
					approvals: { ask: "auto", answer: "auto", file: "auto" },
					invites: [],
					log: records,
				};
				this.store.createGroup(state);
				this.membership = membership;
				joining.settled = true;
				this.joining = undefined;
				this.closeSocket(true);
				this.stopped = false;
				await this.attemptConnect();
				joining.resolve();
			} catch (error) {
				if (this.joining === joining && !joining.settled) {
					this.joining = undefined;
					this.closeSocket(true);
					joining.reject(error as Error);
				}
			}
		})();
	}

	async createInvite(): Promise<{ code: string; expiresAt: number }> {
		const group = this.store.group();
		if (!group) throw new RoomError("not_member");
		const { identity } = await this.ensureCrypto();
		if (identity.pub !== group.ownerPub) throw new RoomError("not_owner");
		const inviteId = randomId(16);
		const secret = randomId(32);
		const expiresAt = this.nowFn() + LIMITS.inviteTtlMs;
		let full = false;
		this.store.updateGroup((state) => {
			state.invites = state.invites.filter((inv) => inv.expiresAt > this.nowFn());
			if (state.invites.length >= LIMITS.invitesPerGroup) {
				full = true;
				return undefined;
			}
			state.invites = [...state.invites, { inviteId, secret, expiresAt }];
			return state;
		});
		if (full) throw new RoomError("rate_limited");
		const code = encodeInvite({
			relayUrl: group.relayUrl,
			groupId: group.groupId,
			ownerPub: group.ownerPub,
			inviteId,
			secret,
			expiresAt,
		});
		if (this.requireOnline()) {
			this.sendFrame({ t: "invite_open", inviteId, expiresAt });
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 2000);
				timer.unref?.();
				this.inviteWaiters.set(inviteId, {
					resolve: () => {
						clearTimeout(timer);
						resolve();
					},
					reject: () => {
						clearTimeout(timer);
						resolve();
					},
				});
			});
		}
		return { code, expiresAt };
	}

	cancelInvites(): void {
		const group = this.store.group();
		if (!group) return;
		const ids = group.invites.map((inv) => inv.inviteId);
		this.store.updateGroup((state) => {
			state.invites = [];
			return state;
		});
		for (const inviteId of ids) this.sendFrame({ t: "invite_cancel", inviteId });
		this.changed();
	}

	private findJoinItem(requestId: string): Item | undefined {
		return this.store.items().find((item) => item.kind === "join" && item.data?.requestId === requestId);
	}

	private async onJoinRequest(frame: Extract<RelayFrame, { t: "join_request" }>): Promise<void> {
		const group = this.store.group();
		if (!group) return;
		const { identity } = await this.ensureCrypto();
		if (identity.pub !== group.ownerPub) return;
		const stored = group.invites.find((inv) => inv.inviteId === frame.inviteId);
		if (!stored || stored.expiresAt <= this.nowFn()) {
			this.sendFrame({ t: "join_drop", requestId: frame.requestId });
			return;
		}
		const name = sanitizeLine(frame.name);
		const invite: Invite = {
			relayUrl: group.relayUrl,
			groupId: group.groupId,
			ownerPub: group.ownerPub,
			inviteId: frame.inviteId,
			secret: stored.secret,
			expiresAt: stored.expiresAt,
		};
		const taken = Object.values(this.deriveMembers(group).members).includes(name);
		const macOk = isName(frame.name) && !taken && (await checkJoinMac(invite, frame.pub, frame.name, frame.mac));
		const { crypto } = await this.ensureCrypto();
		const sigOk = await crypto.verifier.verify(
			frame.pub,
			joinPayload(group.groupId, frame.nonce, frame.connId, frame.requestId, frame.pub),
			frame.sig,
		);
		if (!macOk || !sigOk) {
			// Bad MAC/signature or unusable name: drop silently, invite stays intact.
			this.sendFrame({ t: "join_drop", requestId: frame.requestId });
			return;
		}
		// The relay only waits a few seconds for this check; hold the request while the owner decides.
		this.sendFrame({ t: "join_hold", requestId: frame.requestId });
		const now = this.nowFn();
		const item: Item = {
			key: itemKey(frame.pub, frame.requestId),
			kind: "join",
			from: frame.pub,
			name,
			mid: frame.requestId,
			seq: 0,
			ts: now,
			receivedAt: now,
			queued: false,
			expiresAt: stored.expiresAt,
			data: {
				requestId: frame.requestId,
				inviteId: frame.inviteId,
				pub: frame.pub,
				name,
			},
		};
		const isNew = this.store.addItem(item);
		this.store.ensureCard(item.key);
		if (isNew) this.emit({ type: "item", item: this.store.item(item.key) ?? item });
		this.changed();
	}

	async approveJoin(item: Item): Promise<void> {
		const group = this.store.group();
		if (!group) throw new RoomError("not_member");
		const { crypto, identity } = await this.ensureCrypto();
		if (identity.pub !== group.ownerPub) throw new RoomError("not_owner");
		if (!this.requireOnline()) throw new RoomError("offline");
		const ticket = this.store.claim(item.key, "join");
		if (ticket === 0) return;
		const requestId = item.data?.requestId as string;
		const inviteId = item.data?.inviteId as string;
		const pub = (item.data?.pub as string) ?? item.from;
		const name = item.data?.name as string;
		const fresh = this.store.group();
		if (!fresh) throw new RoomError("not_member");
		const membership = await this.verifiedMembership(fresh);
		// An earlier try may have been accepted by the relay after we stopped waiting.
		if (membership.members[pub] !== name) {
			const stored = fresh.invites.find((inv) => inv.inviteId === inviteId);
			if (!stored || stored.expiresAt <= this.nowFn()) {
				this.store.close(item.key, "expired");
				throw new RoomError("invite_invalid");
			}
			if (membership.members[pub] !== undefined || Object.values(membership.members).includes(name)) {
				this.store.close(item.key, "name_taken");
				throw new RoomError("bad_record", "name taken or already a member");
			}
			if (!this.store.reserveInvite(inviteId, item.key)) {
				this.store.close(item.key, "invite_used");
				throw new RoomError("invite_invalid");
			}
			const record = {
				kind: "member_add" as const,
				seq: membership.head.seq + 1,
				prev: membership.head.hash,
				pub,
				name,
				ts: this.nowFn(),
			};
			const signed: SignedRecord = { record, sig: crypto.sign(identity, recordPayload(record as never)) };
			this.sendFrame({ t: "member_append", record: signed });
		}
		// Approved only once the relay has really added the machine.
		if (!(await this.memberAdded(pub))) {
			this.store.release(item.key, "join", ticket);
			throw new RoomError("offline", t().error.unconfirmed);
		}
		// The invite is spent only now; until here a retry can still use it.
		this.store.updateGroup((state) => {
			state.invites = state.invites.filter((inv) => inv.inviteId !== inviteId);
			return state;
		});
		this.sendFrame({ t: "welcome", requestId });
		this.sendFrame({ t: "invite_cancel", inviteId });
		this.store.close(item.key, "approved");
		this.changed();
	}

	/** The relay echoes every accepted record; wait for ours to reach the shared log. */
	private async memberAdded(pub: string): Promise<boolean> {
		const end = Date.now() + APPEND_CONFIRM_MS;
		while (Date.now() < end) {
			if (this.store.group()?.log.some((entry) => entry.record.kind === "member_add" && entry.record.pub === pub)) return true;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		return false;
	}

	async rejectJoin(item: Item): Promise<void> {
		if (this.store.claim(item.key, "join") === 0) return;
		const requestId = item.data?.requestId as string;
		this.sendFrame({ t: "join_reject", requestId });
		this.store.close(item.key, "rejected");
		this.changed();
	}

	async removeMember(pub: string): Promise<void> {
		const group = this.store.group();
		if (!group) throw new RoomError("not_member");
		const { crypto, identity } = await this.ensureCrypto();
		if (identity.pub !== group.ownerPub) throw new RoomError("not_owner");
		if (!this.requireOnline()) throw new RoomError("offline");
		const membership = await this.verifiedMembership(group);
		if (membership.members[pub] === undefined || pub === group.ownerPub) throw new RoomError("bad_record");
		const record = {
			kind: "member_remove" as const,
			seq: membership.head.seq + 1,
			prev: membership.head.hash,
			pub,
			ts: this.nowFn(),
		};
		const signed: SignedRecord = { record, sig: crypto.sign(identity, recordPayload(record as never)) };
		this.sendFrame({ t: "member_append", record: signed });
	}

	async leave(): Promise<void> {
		const group = this.store.group();
		if (!group) return;
		const { crypto, identity } = await this.ensureCrypto();
		const isOwner = identity.pub === group.ownerPub;
		if (!isOwner && this.requireOnline()) {
			try {
				const membership = await this.verifiedMembership(group);
				const record = {
					kind: "member_leave" as const,
					seq: membership.head.seq + 1,
					prev: membership.head.hash,
					pub: identity.pub,
					ts: this.nowFn(),
				};
				const signed: SignedRecord = { record, sig: crypto.sign(identity, recordPayload(record as never)) };
				this.sendFrame({ t: "member_append", record: signed });
			} catch {
				/* leaving locally still works */
			}
		}
		this.stopped = true;
		this.clearReconnect();
		this.closeSocket(true);
		this.store.leaveGroup();
		this.membership = undefined;
		this.onlinePubs.clear();
		this.activeFlag = false;
		this.elsewhere = 0;
		this.blockedReason = undefined;
		this.changed();
	}

	setEnabled(enabled: boolean): void {
		const group = this.store.group();
		if (!group) return;
		this.store.updateGroup((state) => {
			state.enabled = enabled;
			return state;
		});
		if (!enabled) {
			this.clearReconnect();
			this.closeSocket(true);
			this.rejectAllBlobWaiters(new RoomError("off"));
			this.resolveAllSendWaiters();
		} else {
			this.stopped = false;
			this.blockedReason = undefined;
			void this.start();
		}
		this.changed();
	}

	setApproval(key: ApprovalKey, value: Approval): void {
		this.store.updateGroup((state) => {
			state.approvals = { ...state.approvals, [key]: value };
			return state;
		});
		this.changed();
	}

	focus(): void {
		if (this.halted) return;
		const group = this.store.group();
		if (!group || !group.enabled || this.blockedReason) return;
		// Take over outbox records an older/closed window left behind.
		this.flushUnsent((record) => record.createdAt <= this.nowFn() - LIMITS.outboxTakeoverMs);
		if (!this.requireOnline()) {
			void this.start();
			return;
		}
		this.sendFrame({ t: "focus" });
	}
}

function sameRecord(a: SignedRecord, b: SignedRecord): boolean {
	return a.sig === b.sig && JSON.stringify(a.record) === JSON.stringify(b.record);
}

/** Merge a full log coming from the relay with the stored one; undefined on fork. */
function mergeLogs(current: SignedRecord[], incoming: SignedRecord[]): SignedRecord[] | undefined {
	const n = Math.min(current.length, incoming.length);
	for (let i = 0; i < n; i++) {
		if (!sameRecord(current[i]!, incoming[i]!)) return undefined;
	}
	return incoming.length >= current.length ? incoming : current;
}

export function createRoomClient(options: RoomClientOptions): RoomClient {
	return new RoomClientImpl(options);
}

export { InviteError };
export type { RoomErrorType };
