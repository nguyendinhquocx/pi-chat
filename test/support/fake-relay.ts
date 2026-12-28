/**
 * In-memory relay. Client tests run against it, and it is the reference for what the
 * Durable Object in `relay/` must do.
 */
import type { SocketLike } from "../../src/interfaces.ts";
import { randomId, sha256, utf8, b64 } from "../../src/protocol/encoding.ts";
import { type ClientFrame, encodeFrame, type ErrorCode, parseClientFrame, type RelayFrame } from "../../src/protocol/frames.ts";
import { chunkCount, LIMITS, sealedChunkMax } from "../../src/protocol/limits.ts";
import { applyRecord, type Membership, recordHash, type SignedRecord } from "../../src/protocol/membership.ts";
import { authPayload, joinPayload, webCryptoVerifier } from "../../src/protocol/verify.ts";

interface Mail {
	mid: string;
	from: string;
	to: string;
	sealed: string;
	seq: number;
	expiresAt: number;
	rcpt: boolean;
	blobId?: string;
}

interface Blob {
	from: string;
	to: string;
	size: number;
	chunks: number;
	data: Map<number, string>;
	mid?: string;
	createdAt: number;
	expiresAt: number;
}

class Group {
	state: Membership;
	log: SignedRecord[];
	mail: Mail[] = [];
	dedup = new Map<string, { to: string; digest: string; seq: number; expiresAt: number; keepUntil: number }>();
	seq = new Map<string, number>();
	blobs = new Map<string, Blob>();
	invites = new Map<string, number>();
	/** requestId -> joining connection */
	joins = new Map<string, { conn: Conn; inviteId: string; deadline: number }>();
	joinTimes = new Map<string, number[]>();
	constructor(state: Membership, genesis: SignedRecord) {
		this.state = state;
		this.log = [genesis];
	}
}

class Conn implements SocketLike {
	onopen: SocketLike["onopen"] = null;
	onmessage: SocketLike["onmessage"] = null;
	onclose: SocketLike["onclose"] = null;
	onerror: SocketLike["onerror"] = null;
	readonly id = randomId(16);
	readonly nonce = randomId(32);
	pub?: string;
	focus = 0;
	active = false;
	closed = false;
	sent: number[] = [];
	/** Frames are handled one at a time, in order, like a Durable Object does. */
	queue: Promise<void> = Promise.resolve();
	private readonly relay: FakeRelay;
	readonly groupId: string;
	constructor(relay: FakeRelay, groupId: string) {
		this.relay = relay;
		this.groupId = groupId;
	}
	send(data: string): void {
		if (this.closed) return;
		this.queue = this.queue.then(() => this.relay.receive(this, data));
	}
	push(frame: RelayFrame | string): void {
		const data = typeof frame === "string" ? frame : encodeFrame(frame);
		setImmediate(() => {
			if (!this.closed) this.onmessage?.({ data });
		});
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		// Frames already sent are still handled before the relay notices the close.
		this.queue = this.queue.then(() => this.relay.disconnected(this));
		setImmediate(() => this.onclose?.({ code: 1000 }));
	}
}

export class FakeRelay {
	readonly groups = new Map<string, Group>();
	readonly conns: Conn[] = [];
	readonly url = "ws://localhost/fake";
	token: string;
	now: () => number = () => Date.now();
	private focusClock = 0;

	constructor(token = "create-token") {
		this.token = token;
	}

	connect = (url: string): SocketLike => {
		const groupId = url.split("/g/")[1] ?? "";
		const conn = new Conn(this, groupId);
		this.conns.push(conn);
		setImmediate(() => {
			if (conn.closed) return;
			conn.onopen?.({});
			conn.push({ t: "challenge", nonce: conn.nonce, connId: conn.id });
		});
		return conn;
	};

	/** Cut every socket of a machine without a close handshake, like a lost network. */
	drop(pub: string): void {
		for (const conn of [...this.conns]) if (conn.pub === pub) conn.close();
	}

	/** Resolves when every frame sent so far has been handled and delivered. */
	async settle(): Promise<void> {
		for (let i = 0; i < 20; i++) {
			await Promise.all(this.conns.map((conn) => conn.queue));
			await new Promise((resolve) => setImmediate(resolve));
		}
	}

	async receive(conn: Conn, data: string): Promise<void> {
		if (data === "ping") return conn.push("pong");
		if (!conn.pub && utf8(data).length > LIMITS.unauthFrameBytes) return this.error(conn, "too_large");
		conn.sent = conn.sent.filter((at) => at > this.now() - LIMITS.rateWindowMs);
		if (conn.sent.length >= LIMITS.framesPerWindow) return this.error(conn, "rate_limited");
		conn.sent.push(this.now());
		const frame = parseClientFrame(data);
		if (!frame) return this.error(conn, "bad_frame");
		if (!conn.pub && frame.t !== "auth" && frame.t !== "create" && frame.t !== "join") return this.error(conn, "bad_auth");
		const group = this.groups.get(conn.groupId);
		if (frame.t === "create") return this.create(conn, frame);
		if (!group) return this.error(conn, "no_group");
		if (frame.t === "auth") return this.auth(conn, group, frame);
		if (frame.t === "join") return this.join(conn, group, frame);
		const me = conn.pub!;
		if (group.state.members[me] === undefined) return this.error(conn, "not_member");
		const owner = me === group.state.owner;
		switch (frame.t) {
			case "focus":
				conn.focus = ++this.focusClock;
				return this.elect(group, me);
			case "post":
				return this.post(conn, group, frame);
			case "ack": {
				const index = group.mail.findIndex((m) => m.to === me && m.from === frame.from && m.mid === frame.mid);
				if (index >= 0) group.mail.splice(index, 1);
				return;
			}
			case "invite_open":
				if (!owner) return this.error(conn, "not_owner", frame.inviteId);
				for (const [id, expiresAt] of group.invites) if (expiresAt <= this.now()) group.invites.delete(id);
				if (group.invites.size >= LIMITS.invitesPerGroup) return this.error(conn, "rate_limited", frame.inviteId);
				group.invites.set(frame.inviteId, Math.min(frame.expiresAt, this.now() + LIMITS.inviteTtlMs));
				return conn.push({ t: "invite_ok", inviteId: frame.inviteId });
			case "invite_cancel":
				if (owner) group.invites.delete(frame.inviteId);
				return;
			case "join_hold":
			case "join_drop":
			case "join_reject":
			case "welcome": {
				if (!owner) return this.error(conn, "not_owner", frame.requestId);
				this.expireJoins(group);
				const pending = group.joins.get(frame.requestId);
				if (!pending) return;
				const joiner = pending.conn;
				if (frame.t === "join_hold") {
					pending.deadline = group.invites.get(pending.inviteId) ?? this.now();
					return joiner.push({ t: "join_hold", expiresAt: pending.deadline });
				}
				group.joins.delete(frame.requestId);
				if (frame.t === "join_drop") return this.error(joiner, "invite_invalid");
				if (frame.t === "join_reject") return joiner.push({ t: "join_reject" });
				group.invites.delete(pending.inviteId);
				return joiner.push({ t: "welcome", records: group.log });
			}
			case "member_append":
				return this.append(conn, group, frame.record);
			case "blob_init": {
				const { blobId, to, size, chunks } = frame;
				if (group.state.members[to] === undefined) return this.error(conn, "not_member", blobId);
				if (size < 0 || size > LIMITS.fileBytes || chunks !== chunkCount(size)) {
					return this.error(conn, "too_large", blobId);
				}
				const all = [...group.blobs.values()];
				const held = (list: Blob[]) => list.reduce((sum, blob) => sum + blob.size, 0);
				if (
					held(all.filter((b) => b.to === to)) + size > LIMITS.blobRecipientBytes ||
					held(all) + size > LIMITS.blobGroupBytes ||
					all.filter((b) => b.from === me && !b.mid).length >= LIMITS.blobUploadsPerSender
				) {
					return this.error(conn, "mailbox_full", blobId);
				}
				if (group.blobs.has(blobId)) return this.error(conn, "mid_conflict", blobId);
				group.blobs.set(blobId, { from: me, to, size, chunks, data: new Map(), createdAt: this.now(), expiresAt: this.now() + LIMITS.blobOrphanMs });
				return conn.push({ t: "blob_ready", blobId });
			}
			case "blob_put": {
				const blob = group.blobs.get(frame.blobId);
				if (!blob || blob.from !== me || blob.mid || frame.n < 0 || frame.n >= blob.chunks) return this.error(conn, "blob_unknown", frame.blobId);
				if (frame.data.length > Math.ceil((sealedChunkMax(blob.size, frame.n) * 4) / 3)) return this.error(conn, "too_large", frame.blobId);
				blob.data.set(frame.n, frame.data);
				return conn.push({ t: "blob_ack", blobId: frame.blobId, n: frame.n });
			}
			case "blob_get": {
				const blob = group.blobs.get(frame.blobId);
				const chunk = blob?.to === me ? blob.data.get(frame.n) : undefined;
				if (chunk === undefined) return this.error(conn, "blob_unknown", frame.blobId);
				return conn.push({ t: "blob", blobId: frame.blobId, n: frame.n, data: chunk });
			}
			case "blob_abort":
				if (group.blobs.get(frame.blobId)?.from === me) group.blobs.delete(frame.blobId);
				return;
			case "blob_done":
				if (group.blobs.get(frame.blobId)?.to === me) group.blobs.delete(frame.blobId);
				return;
		}
	}

	private error(conn: Conn, code: ErrorCode, ref?: string): void {
		conn.push({ t: "error", code, ...(ref ? { ref } : {}) });
	}

	private async create(conn: Conn, frame: Extract<ClientFrame, { t: "create" }>): Promise<void> {
		if (frame.token !== this.token) return this.error(conn, "bad_token");
		if (this.groups.has(conn.groupId)) return this.error(conn, "group_exists");
		let state: Membership;
		try {
			state = await applyRecord(null, frame.genesis, webCryptoVerifier);
		} catch {
			return this.error(conn, "bad_record");
		}
		if (state.groupId !== conn.groupId || state.owner !== frame.ownerPub) return this.error(conn, "bad_record");
		this.groups.set(conn.groupId, new Group(state, frame.genesis));
		conn.push({ t: "created" });
	}

	private async auth(conn: Conn, group: Group, frame: Extract<ClientFrame, { t: "auth" }>): Promise<void> {
		const ok = await webCryptoVerifier.verify(frame.pub, authPayload(conn.groupId, frame.pub, conn.nonce, conn.id), frame.sig);
		if (!ok || conn.pub) return this.error(conn, "bad_auth");
		if (group.state.members[frame.pub] === undefined) return this.error(conn, "not_member");
		const wasOnline = this.online(group).includes(frame.pub);
		conn.pub = frame.pub;
		const known = group.log[frame.seq];
		const matches = known !== undefined && frame.hash === (await recordHash(known));
		const records = frame.seq < 0 || !matches ? group.log : group.log.slice(frame.seq + 1);
		if (!wasOnline) this.broadcast(group, { t: "presence", pub: frame.pub, online: true }, frame.pub);
		const peers = this.peers(group, frame.pub);
		conn.active = !peers.some((other) => other !== conn && other.active);
		conn.push({
			t: "auth_ok",
			records,
			headSeq: group.state.head.seq,
			headHash: group.state.head.hash,
			online: this.online(group),
			active: conn.active,
			pending: group.mail.filter((m) => m.to === frame.pub).length,
		});
		if (conn.active) this.flush(group, conn);
	}

	private async join(conn: Conn, group: Group, frame: Extract<ClientFrame, { t: "join" }>): Promise<void> {
		const message = joinPayload(conn.groupId, conn.nonce, conn.id, frame.requestId, frame.pub);
		if (!(await webCryptoVerifier.verify(frame.pub, message, frame.sig))) return this.error(conn, "bad_auth");
		const expiresAt = group.invites.get(frame.inviteId);
		if (expiresAt === undefined) return this.error(conn, "invite_invalid");
		if (expiresAt <= this.now()) return this.error(conn, "invite_expired");
		this.expireJoins(group);
		const recent = (group.joinTimes.get(frame.inviteId) ?? []).filter((at) => at > this.now() - 60_000);
		if (recent.length >= LIMITS.joinPerMinute) return this.error(conn, "rate_limited");
		group.joinTimes.set(frame.inviteId, [...recent, this.now()]);
		if (group.joins.size >= LIMITS.joinPending) return this.error(conn, "invite_busy");
		const owner = this.peers(group, group.state.owner).find((c) => c.active);
		if (!owner) return this.error(conn, "owner_offline");
		group.joins.set(frame.requestId, { conn, inviteId: frame.inviteId, deadline: this.now() + LIMITS.joinCheckMs });
		const { requestId, inviteId, pub, name, mac, sig } = frame;
		owner.push({ t: "join_request", requestId, inviteId, pub, name, mac, sig, nonce: conn.nonce, connId: conn.id });
	}

	private async post(conn: Conn, group: Group, frame: Extract<ClientFrame, { t: "post" }>): Promise<void> {
		const { mid, to, sealed, blobId } = frame;
		const from = conn.pub!;
		const rcpt = frame.rcpt === true;
		const digest = b64(await sha256(utf8(sealed)));
		const seen = group.dedup.get(`${from} ${mid}`);
		if (seen) {
			if (seen.to !== to || seen.digest !== digest) return this.error(conn, "mid_conflict", mid);
			return conn.push({ t: "stored", mid, seq: seen.seq, expiresAt: seen.expiresAt });
		}
		if (group.state.members[to] === undefined) return this.error(conn, "not_member", mid);
		const waiting = group.mail.filter((m) => m.to === to && m.rcpt === rcpt);
		if (rcpt) {
			if (sealed.length > LIMITS.receiptBytes) return this.error(conn, "too_large", mid);
			if (waiting.length >= LIMITS.receiptItems) return this.error(conn, "mailbox_full", mid);
		} else if (waiting.length >= LIMITS.mailboxItems || waiting.filter((m) => m.from === from).length >= LIMITS.senderPendingItems) {
			return this.error(conn, "mailbox_full", mid);
		}
		const blob = blobId ? group.blobs.get(blobId) : undefined;
		if (blobId && (!blob || blob.from !== from || blob.to !== to || blob.data.size !== blob.chunks)) {
			return this.error(conn, "blob_unknown", mid);
		}
		const seq = (group.seq.get(to) ?? 0) + 1;
		group.seq.set(to, seq);
		const expiresAt = this.now() + LIMITS.mailTtlMs;
		if (blob) {
			blob.mid = mid;
			blob.expiresAt = expiresAt;
		}
		const mail: Mail = { mid, from, to, sealed, seq, expiresAt, rcpt, ...(blobId ? { blobId } : {}) };
		group.mail.push(mail);
		group.dedup.set(`${from} ${mid}`, { to, digest, seq, expiresAt, keepUntil: this.now() + LIMITS.dedupTtlMs });
		const stored = { t: "stored", mid, seq, expiresAt } as const;
		conn.push(stored);
		for (const peer of this.peers(group, to)) {
			if (peer.active) this.deliver(peer, mail, false);
			else peer.push({ t: "notify", count: group.mail.filter((m) => m.to === to && !m.rcpt).length });
		}
	}

	private async append(conn: Conn, group: Group, signed: SignedRecord): Promise<void> {
		const me = conn.pub!;
		const kind = signed.record?.kind;
		if (kind !== "member_leave" && me !== group.state.owner) return this.error(conn, "not_owner");
		if (signed.record?.seq !== group.state.head.seq + 1) return this.error(conn, "stale_head");
		try {
			group.state = await applyRecord(group.state, signed, webCryptoVerifier);
		} catch {
			return this.error(conn, "bad_record");
		}
		group.log.push(signed);
		this.broadcast(group, { t: "member", record: signed });
		if (kind === "member_remove" || kind === "member_leave") {
			const gone = signed.record.pub;
			group.mail = group.mail.filter((m) => m.to !== gone && m.from !== gone);
			for (const [id, blob] of group.blobs) if (blob.to === gone || blob.from === gone) group.blobs.delete(id);
			for (const other of this.peers(group, gone)) other.close();
		}
	}

	disconnected(conn: Conn): void {
		this.conns.splice(this.conns.indexOf(conn), 1);
		const group = this.groups.get(conn.groupId);
		if (!group) return;
		for (const [requestId, joiner] of group.joins) {
			if (joiner.conn !== conn) continue;
			group.joins.delete(requestId);
			this.peers(group, group.state.owner).find((c) => c.active)?.push({ t: "join_cancelled", requestId });
		}
		if (!conn.pub) return;
		for (const blobEntry of group.blobs) {
			const [id, blob] = blobEntry;
			if (!blob.mid && blob.from === conn.pub && this.peers(group, conn.pub).length === 0) group.blobs.delete(id);
		}
		if (this.peers(group, conn.pub).length === 0) this.broadcast(group, { t: "presence", pub: conn.pub, online: false });
		else this.elect(group, conn.pub);
	}

	/** Drop mail, dedup marks and blobs past their time (the Durable Object does this in an alarm). */
	sweep(): void {
		const now = this.now();
		for (const group of this.groups.values()) {
			this.expireJoins(group);
			group.mail = group.mail.filter((m) => m.expiresAt > now);
			for (const [key, mark] of group.dedup) if (mark.keepUntil <= now) group.dedup.delete(key);
			for (const [id, blob] of group.blobs) if (blob.expiresAt <= now) group.blobs.delete(id);
		}
	}

	/** A request the owner machine never answered stops holding a slot. */
	private expireJoins(group: Group): void {
		for (const [requestId, pending] of group.joins) {
			if (pending.deadline > this.now()) continue;
			group.joins.delete(requestId);
			this.error(pending.conn, "invite_invalid");
			this.peers(group, group.state.owner).find((c) => c.active)?.push({ t: "join_cancelled", requestId });
		}
	}

	private peers(group: Group, pub: string): Conn[] {
		return this.conns.filter((c) => !c.closed && c.pub === pub && this.groups.get(c.groupId) === group);
	}

	private online(group: Group): string[] {
		return [...new Set(this.conns.filter((c) => !c.closed && c.pub && this.groups.get(c.groupId) === group).map((c) => c.pub!))];
	}

	private broadcast(group: Group, frame: RelayFrame, except?: string): void {
		for (const conn of this.conns) {
			if (!conn.closed && conn.pub && conn.pub !== except && this.groups.get(conn.groupId) === group) conn.push(frame);
		}
	}

	/** Highest focus wins; among equals the oldest connection. */
	private elect(group: Group, pub: string): void {
		const peers = this.peers(group, pub);
		let best: Conn | undefined;
		for (const conn of peers) if (!best || conn.focus > best.focus) best = conn;
		for (const conn of peers) {
			const active = conn === best;
			if (conn.active === active) continue;
			conn.active = active;
			conn.push({ t: "active", active });
			if (active) this.flush(group, conn);
		}
	}

	private flush(group: Group, conn: Conn): void {
		for (const mail of group.mail.filter((m) => m.to === conn.pub).sort((a, b) => a.seq - b.seq)) this.deliver(conn, mail, true);
	}

	private deliver(conn: Conn, mail: Mail, queued: boolean): void {
		const { mid, from, seq, sealed, rcpt, blobId } = mail;
		conn.push({ t: "mail", mid, from, seq, sealed, queued, ...(rcpt ? { rcpt } : {}), ...(blobId ? { blobId } : {}) });
	}
}
