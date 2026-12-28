import { DurableObject } from "cloudflare:workers";
import { b64, randomId, sha256, utf8 } from "../../src/protocol/encoding.ts";
import { encodeFrame, parseClientFrame, type ClientFrame, type ErrorCode, type RelayFrame } from "../../src/protocol/frames.ts";
import { chunkCount, LIMITS, sealedChunkMax } from "../../src/protocol/limits.ts";
import { applyRecord, recordHash, type Membership, type SignedRecord } from "../../src/protocol/membership.ts";
import { authPayload, joinPayload, webCryptoVerifier } from "../../src/protocol/verify.ts";

export interface Env {
	ROOM: DurableObjectNamespace<GroupRoom>;
	ROOM_CREATE_TOKEN: string;
}

const GROUP_RE = /^\/g\/([A-Za-z0-9_-]{43})$/;
/** Sockets that have not authenticated, per group. */
const UNAUTH_SOCKETS = 16;

/**
 * Everything a socket is between hibernations lives in its attachment:
 * challenge identity, authenticated pub, focus/active election state and the
 * rate-limit window. Nothing socket-scoped may live only in memory.
 */
interface Attachment {
	connId: string;
	nonce: string;
	groupId: string;
	pub: string | null;
	focus: number;
	active: boolean;
	/** Fixed rate-limit window; an attachment is small and must stay small. */
	rateStart: number;
	rateCount: number;
	connectedAt: number;
	/** Set when the close path already ran (error and close events can both fire). */
	closed?: boolean;
}

interface MailRow {
	from_pub: string;
	mid: string;
	to_pub: string;
	sealed: string;
	seq: number;
	expires_at: number;
	rcpt: number;
	blob_id: string | null;
}

const SCHEMA = [
	"CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
	"CREATE TABLE IF NOT EXISTS members (pub TEXT PRIMARY KEY, name TEXT NOT NULL)",
	"CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY, body TEXT NOT NULL)",
	"CREATE TABLE IF NOT EXISTS mail (from_pub TEXT NOT NULL, mid TEXT NOT NULL, to_pub TEXT NOT NULL, sealed TEXT NOT NULL, seq INTEGER NOT NULL, expires_at INTEGER NOT NULL, rcpt INTEGER NOT NULL, blob_id TEXT, PRIMARY KEY (from_pub, mid))",
	"CREATE INDEX IF NOT EXISTS mail_to_seq ON mail (to_pub, seq)",
	"CREATE TABLE IF NOT EXISTS dedup (from_pub TEXT NOT NULL, mid TEXT NOT NULL, to_pub TEXT NOT NULL, digest TEXT NOT NULL, seq INTEGER NOT NULL, expires_at INTEGER NOT NULL, keep_until INTEGER NOT NULL, PRIMARY KEY (from_pub, mid))",
	"CREATE INDEX IF NOT EXISTS mail_expiry ON mail (expires_at)",
	"CREATE TABLE IF NOT EXISTS seqs (to_pub TEXT PRIMARY KEY, seq INTEGER NOT NULL)",
	"CREATE TABLE IF NOT EXISTS blobs (blob_id TEXT PRIMARY KEY, from_pub TEXT NOT NULL, to_pub TEXT NOT NULL, size INTEGER NOT NULL, chunks INTEGER NOT NULL, mid TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
	"CREATE INDEX IF NOT EXISTS dedup_expiry ON dedup (keep_until)",
	"CREATE INDEX IF NOT EXISTS blobs_expiry ON blobs (expires_at)",
	"CREATE TABLE IF NOT EXISTS blob_chunks (blob_id TEXT NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (blob_id, n))",
	"CREATE TABLE IF NOT EXISTS invites (invite_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)",
	"CREATE TABLE IF NOT EXISTS joins (request_id TEXT PRIMARY KEY, invite_id TEXT NOT NULL, conn_id TEXT NOT NULL, deadline INTEGER NOT NULL)",
	"CREATE TABLE IF NOT EXISTS join_times (invite_id TEXT NOT NULL, at INTEGER NOT NULL)",
	"CREATE INDEX IF NOT EXISTS join_times_invite ON join_times (invite_id, at)",
];

export class GroupRoom extends DurableObject<Env> {
	/** Serialises message/close handling like the fake relay's per-connection queue. */
	private chain: Promise<void> = Promise.resolve();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	// -- storage helpers -------------------------------------------------------

	private get sql() {
		return this.ctx.storage.sql;
	}

	private exec(sql: string, ...params: (string | number | null)[]): any[] {
		return this.sql.exec(sql, ...params).toArray() as any[];
	}

	/** Schema is created lazily, only once a create has validated (spec: no storage writes pre-auth). */
	private ensureSchema(): void {
		for (const stmt of SCHEMA) this.sql.exec(stmt);
	}

	private metaGet(key: string): string | undefined {
		try {
			return this.exec("SELECT v FROM meta WHERE k = ?", key)[0]?.v as string | undefined;
		} catch {
			return undefined; // tables do not exist yet -> no group
		}
	}

	private metaSet(key: string, value: string): void {
		this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", key, value);
	}

	/** Full membership state rebuilt from SQLite, or null when the group does not exist. */
	private loadState(): Membership | null {
		const groupId = this.metaGet("groupId");
		const owner = this.metaGet("owner");
		if (groupId === undefined || owner === undefined) return null;
		const members: Record<string, string> = {};
		for (const row of this.exec("SELECT pub, name FROM members")) members[row.pub as string] = row.name as string;
		return {
			groupId,
			owner,
			members,
			head: { seq: Number(this.metaGet("headSeq") ?? -1), hash: this.metaGet("headHash") ?? "" },
		};
	}

	private loadLog(): SignedRecord[] {
		return this.exec("SELECT body FROM log ORDER BY seq").map((row) => JSON.parse(row.body as string) as SignedRecord);
	}

	private isMember(pub: string): boolean {
		try {
			return this.exec("SELECT 1 AS one FROM members WHERE pub = ?", pub).length > 0;
		} catch {
			return false;
		}
	}

	// -- socket helpers --------------------------------------------------------

	private attOf(ws: WebSocket): Attachment | null {
		return ws.deserializeAttachment() as Attachment | null;
	}

	private saveAtt(ws: WebSocket, att: Attachment): void {
		ws.serializeAttachment(att);
	}

	private sockets(): { ws: WebSocket; att: Attachment }[] {
		const out: { ws: WebSocket; att: Attachment }[] = [];
		for (const ws of this.ctx.getWebSockets()) {
			const att = this.attOf(ws);
			// A socket we already gave up on may linger until the close handshake ends.
			if (att && !att.closed) out.push({ ws, att });
		}
		return out;
	}

	private peers(pub: string, exceptConnId?: string): { ws: WebSocket; att: Attachment }[] {
		return this.sockets().filter((s) => s.att.pub === pub && s.att.connId !== exceptConnId);
	}

	private online(): string[] {
		return [...new Set(this.sockets().map((s) => s.att.pub).filter((p): p is string => p !== null))];
	}

	private send(ws: WebSocket, frame: RelayFrame | string): void {
		try {
			ws.send(typeof frame === "string" ? frame : encodeFrame(frame));
		} catch {
			/* socket already gone */
		}
	}

	private error(ws: WebSocket, code: ErrorCode, ref?: string): void {
		this.send(ws, { t: "error", code, ...(ref ? { ref } : {}) });
	}

	private broadcast(frame: RelayFrame, exceptPub?: string): void {
		for (const { ws, att } of this.sockets()) {
			if (att.pub !== null && att.pub !== exceptPub) this.send(ws, frame);
		}
	}

	private socketByConnId(connId: string): WebSocket | undefined {
		return this.sockets().find((s) => s.att.connId === connId)?.ws;
	}

	private ownerActiveSocket(state: Membership): WebSocket | undefined {
		return this.sockets().find((s) => s.att.pub === state.owner && s.att.active)?.ws;
	}

	// -- entry points ----------------------------------------------------------

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const match = GROUP_RE.exec(url.pathname);
		if (!match) return new Response("not found", { status: 404 });
		if ((request.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
			return new Response("upgrade required", { status: 426 });
		}
		if (this.sockets().filter((s) => s.att.pub === null).length >= UNAUTH_SOCKETS) return new Response("busy", { status: 429 });
		const pair = new WebSocketPair();
		const server = pair[1];
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		this.ctx.acceptWebSocket(server);
		const att: Attachment = {
			connId: randomId(16),
			nonce: randomId(32),
			groupId: match[1]!,
			pub: null,
			focus: 0,
			active: false,
			rateStart: 0,
			rateCount: 0,
			connectedAt: Date.now(),
		};
		this.saveAtt(server, att);
		this.send(server, { t: "challenge", nonce: att.nonce, connId: att.connId });
		// A socket that never pings must still be reaped: arm the dead-socket check.
		// Awaited: a dangling promise may be cut off when the DO hibernates after fetch.
		await this.scheduleAlarm();
		return new Response(null, { status: 101, webSocket: pair[0] });
	}

	webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		// scheduleAlarm runs (awaited) after every frame so no mutation can be left
		// without an alarm even if the DO hibernates right after the handler returns.
		this.chain = this.chain
			.then(async () => {
				await this.handleMessage(ws, message);
				await this.scheduleAlarm();
			})
			.then(undefined, () => {});
		return this.chain;
	}

	webSocketClose(ws: WebSocket): Promise<void> {
		this.chain = this.chain
			.then(async () => {
				await this.handleClose(ws);
				await this.scheduleAlarm();
			})
			.then(undefined, () => {});
		return this.chain;
	}

	webSocketError(ws: WebSocket): Promise<void> {
		return this.webSocketClose(ws);
	}

	// -- message handling (mirrors test/support/fake-relay.ts) -----------------

	private async handleMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		const att = this.attOf(ws);
		if (!att || att.closed) return;
		const data = typeof message === "string" ? message : new TextDecoder().decode(message);
		if (data === "ping") return this.send(ws, "pong"); // normally the auto-response answers first
		const now = Date.now();
		if (!att.pub && utf8(data).length > LIMITS.unauthFrameBytes) return this.error(ws, "too_large");
		if (now - att.rateStart >= LIMITS.rateWindowMs) {
			att.rateStart = now;
			att.rateCount = 0;
		}
		att.rateCount += 1;
		this.saveAtt(ws, att);
		// The client stays well below the limit; a socket far past it is cut off.
		if (att.rateCount > 2 * LIMITS.framesPerWindow) return this.drop(ws);
		if (att.rateCount > LIMITS.framesPerWindow) return this.error(ws, "rate_limited");
		const frame = parseClientFrame(data);
		if (!frame) return this.error(ws, "bad_frame");
		if (!att.pub && frame.t !== "auth" && frame.t !== "create" && frame.t !== "join") return this.error(ws, "bad_auth");
		if (!att.pub && now - att.connectedAt > LIMITS.challengeTtlMs) {
			this.error(ws, "bad_auth");
			return this.drop(ws);
		}
		if (frame.t === "create") return this.handleCreate(ws, att, frame);
		const state = this.loadState();
		if (!state) return this.error(ws, "no_group");
		if (frame.t === "auth") return this.handleAuth(ws, att, state, frame);
		if (frame.t === "join") return this.handleJoin(ws, att, state, frame);
		const me = att.pub!;
		if (state.members[me] === undefined) return this.error(ws, "not_member");
		const owner = me === state.owner;
		switch (frame.t) {
			case "focus": {
				const clock = Number(this.metaGet("focusClock") ?? 0) + 1;
				this.metaSet("focusClock", String(clock));
				att.focus = clock;
				this.saveAtt(ws, att);
				this.elect(me);
				return;
			}
			case "post":
				return this.handlePost(ws, att, state, frame);
			case "ack":
				this.sql.exec("DELETE FROM mail WHERE to_pub = ? AND from_pub = ? AND mid = ?", me, frame.from, frame.mid);
				return;
			case "invite_open": {
				if (!owner) return this.error(ws, "not_owner", frame.inviteId);
				this.sql.exec("DELETE FROM invites WHERE expires_at <= ?", now);
				const count = this.exec("SELECT COUNT(*) AS c FROM invites")[0]?.c as number;
				if (count >= LIMITS.invitesPerGroup) return this.error(ws, "rate_limited", frame.inviteId);
				this.sql.exec(
					"INSERT OR REPLACE INTO invites (invite_id, expires_at) VALUES (?, ?)",
					frame.inviteId,
					Math.min(frame.expiresAt, now + LIMITS.inviteTtlMs),
				);
				this.send(ws, { t: "invite_ok", inviteId: frame.inviteId });
				return;
			}
			case "invite_cancel":
				if (owner) this.sql.exec("DELETE FROM invites WHERE invite_id = ?", frame.inviteId);
				return;
			case "join_hold":
			case "join_drop":
			case "join_reject":
			case "welcome": {
				if (!owner) return this.error(ws, "not_owner", frame.requestId);
				return this.ownerJoinAction(state, frame);
			}
			case "member_append":
				return this.handleAppend(ws, att, state, frame.record);
			case "blob_init":
				return this.handleBlobInit(ws, att, state, frame);
			case "blob_put":
				return this.handleBlobPut(ws, att, frame);
			case "blob_get": {
				const blob = this.exec("SELECT to_pub FROM blobs WHERE blob_id = ?", frame.blobId)[0];
				const chunk =
					blob?.to_pub === me
						? this.exec("SELECT data FROM blob_chunks WHERE blob_id = ? AND n = ?", frame.blobId, frame.n)[0]?.data
						: undefined;
				if (chunk === undefined) return this.error(ws, "blob_unknown", frame.blobId);
				return this.send(ws, { t: "blob", blobId: frame.blobId, n: frame.n, data: chunk as string });
			}
			case "blob_abort":
				if (this.exec("SELECT from_pub FROM blobs WHERE blob_id = ?", frame.blobId)[0]?.from_pub === me) this.dropBlob(frame.blobId);
				return;
			case "blob_done":
				if (this.exec("SELECT to_pub FROM blobs WHERE blob_id = ?", frame.blobId)[0]?.to_pub === me) this.dropBlob(frame.blobId);
				return;
		}
	}

	private dropBlob(blobId: string): void {
		this.sql.exec("DELETE FROM blob_chunks WHERE blob_id = ?", blobId);
		this.sql.exec("DELETE FROM blobs WHERE blob_id = ?", blobId);
	}

	private async handleCreate(ws: WebSocket, att: Attachment, frame: Extract<ClientFrame, { t: "create" }>): Promise<void> {
		if (frame.token !== this.env.ROOM_CREATE_TOKEN) return this.error(ws, "bad_token");
		if (this.loadState() !== null) return this.error(ws, "group_exists");
		let state: Membership;
		try {
			state = await applyRecord(null, frame.genesis, webCryptoVerifier);
		} catch {
			return this.error(ws, "bad_record");
		}
		if (state.groupId !== att.groupId || state.owner !== frame.ownerPub) return this.error(ws, "bad_record");
		this.ensureSchema();
		this.metaSet("groupId", state.groupId);
		this.metaSet("owner", state.owner);
		this.metaSet("headSeq", String(state.head.seq));
		this.metaSet("headHash", state.head.hash);
		this.metaSet("focusClock", "0");
		this.sql.exec("INSERT INTO members (pub, name) VALUES (?, ?)", state.owner, state.members[state.owner]!);
		this.sql.exec("INSERT INTO log (seq, body) VALUES (?, ?)", 0, JSON.stringify(frame.genesis));
		this.send(ws, { t: "created" });
	}

	private async handleAuth(ws: WebSocket, att: Attachment, state: Membership, frame: Extract<ClientFrame, { t: "auth" }>): Promise<void> {
		const ok = await webCryptoVerifier.verify(frame.pub, authPayload(att.groupId, frame.pub, att.nonce, att.connId), frame.sig);
		if (!ok || att.pub) return this.error(ws, "bad_auth");
		if (state.members[frame.pub] === undefined) return this.error(ws, "not_member");
		const wasOnline = this.peers(frame.pub).some((s) => s.att.connId !== att.connId);
		att.pub = frame.pub;
		att.focus = 0;
		att.active = !this.peers(frame.pub).some((s) => s.att.connId !== att.connId && s.att.active);
		this.saveAtt(ws, att);
		const log = this.loadLog();
		const known = log[frame.seq];
		const matches = known !== undefined && frame.hash !== undefined && frame.hash === (await recordHash(known));
		const records = frame.seq < 0 || !matches ? log : log.slice(frame.seq + 1);
		if (!wasOnline) this.broadcast({ t: "presence", pub: frame.pub, online: true }, frame.pub);
		this.send(ws, {
			t: "auth_ok",
			records,
			headSeq: state.head.seq,
			headHash: state.head.hash,
			online: this.online(),
			active: att.active,
			pending: this.exec("SELECT COUNT(*) AS c FROM mail WHERE to_pub = ?", frame.pub)[0]?.c as number,
		});
		if (att.active) this.flush(ws, att);
	}

	private async handleJoin(ws: WebSocket, att: Attachment, state: Membership, frame: Extract<ClientFrame, { t: "join" }>): Promise<void> {
		const ok = await webCryptoVerifier.verify(frame.pub, joinPayload(att.groupId, att.nonce, att.connId, frame.requestId, frame.pub), frame.sig);
		if (!ok) return this.error(ws, "bad_auth");
		const now = Date.now();
		const invite = this.exec("SELECT expires_at FROM invites WHERE invite_id = ?", frame.inviteId)[0];
		if (!invite) return this.error(ws, "invite_invalid");
		if ((invite.expires_at as number) <= now) return this.error(ws, "invite_expired");
		this.expireJoins(state, now);
		const recent = this.exec("SELECT COUNT(*) AS c FROM join_times WHERE invite_id = ? AND at > ?", frame.inviteId, now - 60_000)[0]?.c as number;
		if (recent >= LIMITS.joinPerMinute) return this.error(ws, "rate_limited");
		this.sql.exec("INSERT INTO join_times (invite_id, at) VALUES (?, ?)", frame.inviteId, now);
		const pending = this.exec("SELECT COUNT(*) AS c FROM joins")[0]?.c as number;
		if (pending >= LIMITS.joinPending) return this.error(ws, "invite_busy");
		const ownerWs = this.ownerActiveSocket(state);
		if (!ownerWs) return this.error(ws, "owner_offline");
		this.sql.exec(
			"INSERT OR REPLACE INTO joins (request_id, invite_id, conn_id, deadline) VALUES (?, ?, ?, ?)",
			frame.requestId,
			frame.inviteId,
			att.connId,
			now + LIMITS.joinCheckMs,
		);
		this.send(ownerWs, {
			t: "join_request",
			requestId: frame.requestId,
			inviteId: frame.inviteId,
			pub: frame.pub,
			name: frame.name,
			mac: frame.mac,
			sig: frame.sig,
			nonce: att.nonce,
			connId: att.connId,
		});
	}

	private ownerJoinAction(state: Membership, frame: Extract<ClientFrame, { t: "join_hold" | "join_drop" | "join_reject" | "welcome" }>): void {
		const now = Date.now();
		this.expireJoins(state, now);
		const pending = this.exec("SELECT invite_id, conn_id FROM joins WHERE request_id = ?", frame.requestId)[0];
		if (!pending) return;
		const joinerWs = this.socketByConnId(pending.conn_id as string);
		if (frame.t === "join_hold") {
			const invite = this.exec("SELECT expires_at FROM invites WHERE invite_id = ?", pending.invite_id)[0];
			const deadline = (invite?.expires_at as number | undefined) ?? now;
			this.sql.exec("UPDATE joins SET deadline = ? WHERE request_id = ?", deadline, frame.requestId);
			if (joinerWs) this.send(joinerWs, { t: "join_hold", expiresAt: deadline });
			return;
		}
		this.sql.exec("DELETE FROM joins WHERE request_id = ?", frame.requestId);
		if (!joinerWs) return;
		if (frame.t === "join_drop") this.error(joinerWs, "invite_invalid");
		else if (frame.t === "join_reject") this.send(joinerWs, { t: "join_reject" });
		else {
			this.sql.exec("DELETE FROM invites WHERE invite_id = ?", pending.invite_id);
			this.send(joinerWs, { t: "welcome", records: this.loadLog() });
		}
	}

	private async handleAppend(ws: WebSocket, att: Attachment, state: Membership, signed: SignedRecord): Promise<void> {
		const me = att.pub!;
		const kind = signed.record?.kind;
		if (kind !== "member_leave" && me !== state.owner) return this.error(ws, "not_owner");
		if (signed.record?.seq !== state.head.seq + 1) return this.error(ws, "stale_head");
		let next: Membership;
		try {
			next = await applyRecord(state, signed, webCryptoVerifier);
		} catch {
			return this.error(ws, "bad_record");
		}
		// All writes in one synchronous block: no other handler can interleave.
		this.sql.exec("INSERT INTO log (seq, body) VALUES (?, ?)", signed.record.seq, JSON.stringify(signed));
		this.metaSet("headSeq", String(next.head.seq));
		this.metaSet("headHash", next.head.hash);
		if (kind === "member_add") {
			this.sql.exec("INSERT OR REPLACE INTO members (pub, name) VALUES (?, ?)", signed.record.pub, next.members[signed.record.pub]!);
		} else {
			this.sql.exec("DELETE FROM members WHERE pub = ?", signed.record.pub);
		}
		this.broadcast({ t: "member", record: signed });
		if (kind === "member_remove" || kind === "member_leave") {
			const gone = signed.record.pub;
			this.sql.exec("DELETE FROM mail WHERE to_pub = ? OR from_pub = ?", gone, gone);
			this.sql.exec("DELETE FROM blob_chunks WHERE blob_id IN (SELECT blob_id FROM blobs WHERE to_pub = ? OR from_pub = ?)", gone, gone);
			this.sql.exec("DELETE FROM blobs WHERE to_pub = ? OR from_pub = ?", gone, gone);
			for (const { ws: other } of this.peers(gone)) this.drop(other);
		}
	}

	private async handlePost(ws: WebSocket, att: Attachment, state: Membership, frame: Extract<ClientFrame, { t: "post" }>): Promise<void> {
		const { mid, to, sealed, blobId } = frame;
		const from = att.pub!;
		const rcpt = frame.rcpt === true;
		const digest = b64(await sha256(utf8(sealed)));
		const seen = this.exec("SELECT to_pub, digest, seq, expires_at FROM dedup WHERE from_pub = ? AND mid = ?", from, mid)[0];
		if (seen) {
			if (seen.to_pub !== to || seen.digest !== digest) return this.error(ws, "mid_conflict", mid);
			return this.send(ws, { t: "stored", mid, seq: seen.seq as number, expiresAt: seen.expires_at as number });
		}
		if (state.members[to] === undefined) return this.error(ws, "not_member", mid);
		const now = Date.now();
		const waiting = this.exec("SELECT COUNT(*) AS c FROM mail WHERE to_pub = ? AND rcpt = ?", to, rcpt ? 1 : 0)[0]?.c as number;
		if (rcpt) {
			if (sealed.length > LIMITS.receiptBytes) return this.error(ws, "too_large", mid);
			if (waiting >= LIMITS.receiptItems) return this.error(ws, "mailbox_full", mid);
		} else {
			const mine = this.exec("SELECT COUNT(*) AS c FROM mail WHERE to_pub = ? AND rcpt = 0 AND from_pub = ?", to, from)[0]?.c as number;
			if (waiting >= LIMITS.mailboxItems || mine >= LIMITS.senderPendingItems) return this.error(ws, "mailbox_full", mid);
		}
		if (blobId) {
			const blob = this.exec("SELECT from_pub, to_pub, chunks FROM blobs WHERE blob_id = ?", blobId)[0];
			const have = blob ? (this.exec("SELECT COUNT(*) AS c FROM blob_chunks WHERE blob_id = ?", blobId)[0]?.c as number) : 0;
			if (!blob || blob.from_pub !== from || blob.to_pub !== to || have !== blob.chunks) return this.error(ws, "blob_unknown", mid);
		}
		// seq allocation + insert with no await in between.
		const seq = (this.exec("SELECT seq FROM seqs WHERE to_pub = ?", to)[0]?.seq as number | undefined) ?? 0;
		const nextSeq = seq + 1;
		this.sql.exec("INSERT OR REPLACE INTO seqs (to_pub, seq) VALUES (?, ?)", to, nextSeq);
		const expiresAt = now + LIMITS.mailTtlMs;
		if (blobId) this.sql.exec("UPDATE blobs SET mid = ?, expires_at = ? WHERE blob_id = ?", mid, expiresAt, blobId);
		this.sql.exec(
			"INSERT INTO mail (from_pub, mid, to_pub, sealed, seq, expires_at, rcpt, blob_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			from,
			mid,
			to,
			sealed,
			nextSeq,
			expiresAt,
			rcpt ? 1 : 0,
			blobId ?? null,
		);
		this.sql.exec(
			"INSERT INTO dedup (from_pub, mid, to_pub, digest, seq, expires_at, keep_until) VALUES (?, ?, ?, ?, ?, ?, ?)",
			from,
			mid,
			to,
			digest,
			nextSeq,
			expiresAt,
			now + LIMITS.dedupTtlMs,
		);
		this.send(ws, { t: "stored", mid, seq: nextSeq, expiresAt });
		const mail: MailRow = { from_pub: from, mid, to_pub: to, sealed, seq: nextSeq, expires_at: expiresAt, rcpt: rcpt ? 1 : 0, blob_id: blobId ?? null };
		for (const peer of this.peers(to)) {
			if (peer.att.active) this.deliver(peer.ws, mail, false);
			else {
				const count = this.exec("SELECT COUNT(*) AS c FROM mail WHERE to_pub = ? AND rcpt = 0", to)[0]?.c as number;
				this.send(peer.ws, { t: "notify", count });
			}
		}
			}

	private handleBlobInit(ws: WebSocket, att: Attachment, state: Membership, frame: Extract<ClientFrame, { t: "blob_init" }>): void {
		const { blobId, to, size, chunks } = frame;
		const me = att.pub!;
		if (state.members[to] === undefined) return this.error(ws, "not_member", blobId);
		if (size < 0 || size > LIMITS.fileBytes || chunks !== chunkCount(size)) return this.error(ws, "too_large", blobId);
		const recipientBytes = this.exec("SELECT COALESCE(SUM(size), 0) AS s FROM blobs WHERE to_pub = ?", to)[0]?.s as number;
		const groupBytes = this.exec("SELECT COALESCE(SUM(size), 0) AS s FROM blobs")[0]?.s as number;
		const uploading = this.exec("SELECT COUNT(*) AS c FROM blobs WHERE from_pub = ? AND mid IS NULL", me)[0]?.c as number;
		if (recipientBytes + size > LIMITS.blobRecipientBytes || groupBytes + size > LIMITS.blobGroupBytes || uploading >= LIMITS.blobUploadsPerSender) {
			return this.error(ws, "mailbox_full", blobId);
		}
		if (this.exec("SELECT 1 AS one FROM blobs WHERE blob_id = ?", blobId).length > 0) return this.error(ws, "mid_conflict", blobId);
		const now = Date.now();
		this.sql.exec(
			"INSERT INTO blobs (blob_id, from_pub, to_pub, size, chunks, mid, created_at, expires_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)",
			blobId,
			me,
			to,
			size,
			chunks,
			now,
			now + LIMITS.blobOrphanMs,
		);
		this.send(ws, { t: "blob_ready", blobId });
	}

	private handleBlobPut(ws: WebSocket, att: Attachment, frame: Extract<ClientFrame, { t: "blob_put" }>): void {
		const blob = this.exec("SELECT from_pub, size, chunks, mid FROM blobs WHERE blob_id = ?", frame.blobId)[0];
		if (!blob || blob.from_pub !== att.pub || blob.mid !== null || frame.n < 0 || frame.n >= (blob.chunks as number)) {
			return this.error(ws, "blob_unknown", frame.blobId);
		}
		if (frame.data.length > Math.ceil((sealedChunkMax(blob.size as number, frame.n) * 4) / 3)) return this.error(ws, "too_large", frame.blobId);
		this.sql.exec("INSERT OR REPLACE INTO blob_chunks (blob_id, n, data) VALUES (?, ?, ?)", frame.blobId, frame.n, frame.data);
		this.send(ws, { t: "blob_ack", blobId: frame.blobId, n: frame.n });
	}

	// -- election / delivery ---------------------------------------------------

	/** Highest focus wins; among equals the oldest connection. */
	private elect(pub: string, exceptConnId?: string): void {
		const peers = this.peers(pub, exceptConnId);
		let best: { ws: WebSocket; att: Attachment } | undefined;
		for (const peer of peers) {
			const wins = !best || peer.att.focus > best.att.focus || (peer.att.focus === best.att.focus && peer.att.connectedAt < best.att.connectedAt);
			if (wins) best = peer;
		}
		for (const peer of peers) {
			const active = peer === best;
			if (peer.att.active === active) continue;
			peer.att.active = active;
			this.saveAtt(peer.ws, peer.att);
			this.send(peer.ws, { t: "active", active });
			if (active) this.flush(peer.ws, peer.att);
		}
	}

	private flush(ws: WebSocket, att: Attachment): void {
		const rows = this.exec("SELECT * FROM mail WHERE to_pub = ? ORDER BY seq", att.pub!) as MailRow[];
		for (const mail of rows) this.deliver(ws, mail, true);
	}

	private deliver(ws: WebSocket, mail: MailRow, queued: boolean): void {
		this.send(ws, {
			t: "mail",
			mid: mail.mid,
			from: mail.from_pub,
			seq: mail.seq,
			sealed: mail.sealed,
			queued,
			...(mail.rcpt ? { rcpt: true } : {}),
			...(mail.blob_id ? { blobId: mail.blob_id } : {}),
		});
	}

	/** A request the owner machine never answered stops holding a slot. */
	private expireJoins(state: Membership, now: number): void {
		const rows = this.exec("SELECT request_id, conn_id FROM joins WHERE deadline <= ?", now);
		for (const row of rows) {
			this.sql.exec("DELETE FROM joins WHERE request_id = ?", row.request_id);
			const joinerWs = this.socketByConnId(row.conn_id as string);
			if (joinerWs) this.error(joinerWs, "invite_invalid");
			const ownerWs = this.ownerActiveSocket(state);
			if (ownerWs) this.send(ownerWs, { t: "join_cancelled", requestId: row.request_id as string });
		}
	}

	/** Forget a socket now, without waiting for the other side to answer the close. */
	private drop(ws: WebSocket): void {
		this.handleClose(ws);
		try {
			ws.close();
		} catch {
			/* already gone */
		}
	}

	private handleClose(ws: WebSocket): void {
		const att = this.attOf(ws);
		if (!att || att.closed) return;
		att.closed = true;
		this.saveAtt(ws, att);
		const state = this.loadState();
		if (!state) return;
		// Joiner left while waiting.
		const joins = this.exec("SELECT request_id FROM joins WHERE conn_id = ?", att.connId);
		for (const row of joins) {
			this.sql.exec("DELETE FROM joins WHERE request_id = ?", row.request_id);
			const ownerWs = this.ownerActiveSocket(state);
			if (ownerWs) this.send(ownerWs, { t: "join_cancelled", requestId: row.request_id as string });
		}
		if (!att.pub) return;
		const remaining = this.peers(att.pub, att.connId);
		if (remaining.length === 0) {
			// Unattached blobs of a machine that is fully gone are dropped (fake relay parity).
			this.sql.exec("DELETE FROM blob_chunks WHERE blob_id IN (SELECT blob_id FROM blobs WHERE mid IS NULL AND from_pub = ?)", att.pub);
			this.sql.exec("DELETE FROM blobs WHERE mid IS NULL AND from_pub = ?", att.pub);
			this.broadcast({ t: "presence", pub: att.pub, online: false }, att.pub);
		} else {
			this.elect(att.pub, att.connId);
		}
	}

	// -- alarm -----------------------------------------------------------------

	private async scheduleAlarm(): Promise<void> {
		try {
			// An alarm is a storage write: none for a group that was never created.
			if (this.metaGet("groupId") === undefined) return;
			const candidates: number[] = [];
			try {
				const mins = [
					"SELECT MIN(expires_at) AS m FROM mail",
					"SELECT MIN(keep_until) AS m FROM dedup",
					"SELECT MIN(expires_at) AS m FROM blobs",
					"SELECT MIN(expires_at) AS m FROM invites",
					"SELECT MIN(deadline) AS m FROM joins",
				];
				for (const q of mins) {
					const m = this.exec(q)[0]?.m;
					if (typeof m === "number") candidates.push(m);
				}
			} catch {
				/* no schema yet */
			}
			for (const { ws, att } of this.sockets()) {
				let base: number | null = null;
				try {
					base = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null;
				} catch {
					base = null;
				}
				candidates.push((base ?? att.connectedAt) + LIMITS.deadMs + 1000);
			}
			const current = await this.ctx.storage.getAlarm();
			if (candidates.length === 0) {
				if (current !== null) await this.ctx.storage.deleteAlarm();
				return;
			}
			const next = Math.min(...candidates);
			if (current !== next) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 250));
		} catch {
			/* alarm bookkeeping must never break frame handling */
		}
	}

	async alarm(): Promise<void> {
		await this.chain; // never sweep halfway through a frame
		const now = Date.now();
		this.sweep(now);
		await this.scheduleAlarm();
	}

	private sweep(now: number): void {
		// Dead sockets first: no auto-response ping for over deadMs.
		for (const { ws, att } of this.sockets()) {
			let base: number | null = null;
			try {
				base = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null;
			} catch {
				base = null;
			}
			if (now - (base ?? att.connectedAt) > LIMITS.deadMs) this.drop(ws);
		}
		const state = this.loadState();
		if (!state) return;
		this.expireJoins(state, now);
		this.sql.exec("DELETE FROM mail WHERE expires_at <= ?", now);
		this.sql.exec("DELETE FROM dedup WHERE keep_until <= ?", now);
		this.sql.exec("DELETE FROM blob_chunks WHERE blob_id IN (SELECT blob_id FROM blobs WHERE expires_at <= ?)", now);
		this.sql.exec("DELETE FROM blobs WHERE expires_at <= ?", now);
		this.sql.exec("DELETE FROM invites WHERE expires_at <= ?", now);
		this.sql.exec("DELETE FROM join_times WHERE at <= ?", now - 60_000);
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const match = GROUP_RE.exec(url.pathname);
		if (!match) return new Response("not found", { status: 404 });
		if ((request.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
			return new Response("upgrade required", { status: 426 });
		}
		const stub = env.ROOM.get(env.ROOM.idFromName(match[1]!));
		return stub.fetch(request);
	},
} satisfies ExportedHandler<Env>;
