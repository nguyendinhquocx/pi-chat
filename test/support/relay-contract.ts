/**
 * Behaviour every relay must have, expressed in raw frames. Runs against the fake relay here and
 * against the Durable Object in `test/relay/`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Connect, SocketLike } from "../../src/interfaces.ts";
import { type ClientCrypto, type Identity, loadCrypto } from "../../src/protocol/crypto.ts";
import { b64, randomId } from "../../src/protocol/encoding.ts";
import { type ClientFrame, encodeFrame, parseRelayFrame, type RelayFrame } from "../../src/protocol/frames.ts";
import { LIMITS } from "../../src/protocol/limits.ts";
import { groupIdOf, type MembershipRecord, recordHash, type SignedRecord } from "../../src/protocol/membership.ts";
import { authPayload, joinPayload, recordPayload } from "../../src/protocol/verify.ts";

export interface RelayUnderTest {
	/** Base URL; the group socket is `<url>/g/<groupId>`. */
	url: string;
	token: string;
	connect: Connect;
}

type Of<T extends RelayFrame["t"]> = Extract<RelayFrame, { t: T }>;

export class Raw {
	private frames: RelayFrame[] = [];
	private waiters: (() => void)[] = [];
	closed = false;
	readonly socket: SocketLike;
	constructor(socket: SocketLike) {
		this.socket = socket;
		socket.onmessage = (event) => {
			const frame = parseRelayFrame(String(event.data));
			if (frame) this.frames.push(frame);
			this.wake();
		};
		socket.onclose = () => {
			this.closed = true;
			this.wake();
		};
		socket.onerror = () => {};
	}
	private wake() {
		for (const waiter of this.waiters.splice(0)) waiter();
	}
	send(frame: ClientFrame) {
		this.socket.send(encodeFrame(frame));
	}
	/** Take the first frame of this type, waiting for it if needed. */
	async next<T extends RelayFrame["t"]>(type: T, timeoutMs = 5000): Promise<Of<T>> {
		const end = Date.now() + timeoutMs;
		for (;;) {
			const index = this.frames.findIndex((frame) => frame.t === type);
			if (index >= 0) return this.frames.splice(index, 1)[0] as Of<T>;
			const left = end - Date.now();
			if (left <= 0) throw new Error(`no ${type} frame; have ${this.frames.map((f) => (f.t === "error" ? `error:${f.code}` : f.t)).join(",")}`);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, left);
				this.waiters.push(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	}
	async none(type: RelayFrame["t"], ms = 150) {
		await new Promise((resolve) => setTimeout(resolve, ms));
		assert.equal(this.frames.find((frame) => frame.t === type), undefined, `unexpected ${type}`);
	}
	async error(code: string) {
		assert.equal((await this.next("error")).code, code);
	}
	async close() {
		this.socket.close();
		await new Promise((resolve) => setTimeout(resolve, 60));
	}
}

export interface Group {
	crypto: ClientCrypto;
	groupId: string;
	owner: Identity;
	log: SignedRecord[];
	open(): Promise<{ raw: Raw; nonce: string; connId: string }>;
	/** Open and authenticate. */
	login(identity: Identity): Promise<{ raw: Raw; ok: Of<"auth_ok"> }>;
	/** Append a signed record through `raw` and wait for its broadcast. */
	append(raw: Raw, signer: Identity, record: Partial<MembershipRecord> & { kind: MembershipRecord["kind"]; pub: string; name?: string }): Promise<void>;
}

export async function makeGroup(relay: RelayUnderTest): Promise<Group & { ownerRaw: Raw }> {
	const crypto = await loadCrypto();
	const owner = crypto.generateIdentity();
	const salt = randomId(16);
	const groupId = await groupIdOf(owner.pub, salt);
	const sign = (who: Identity, record: MembershipRecord): SignedRecord => ({ record, sig: crypto.sign(who, recordPayload(record as never)) });
	const genesis = sign(owner, { kind: "genesis", seq: 0, prev: "", groupId, pub: owner.pub, name: "quoc", salt, ts: Date.now() });
	const log = [genesis];

	const open = async () => {
		const raw = new Raw(relay.connect(`${relay.url}/g/${groupId}`));
		const challenge = await raw.next("challenge");
		return { raw, nonce: challenge.nonce, connId: challenge.connId };
	};
	const authenticate = async (raw: Raw, identity: Identity, nonce: string, connId: string) => {
		raw.send({ t: "auth", pub: identity.pub, sig: crypto.sign(identity, authPayload(groupId, identity.pub, nonce, connId)), seq: -1 });
		return raw.next("auth_ok");
	};
	const login = async (identity: Identity) => {
		const { raw, nonce, connId } = await open();
		return { raw, ok: await authenticate(raw, identity, nonce, connId) };
	};

	const first = await open();
	first.raw.send({ t: "create", token: relay.token, ownerPub: owner.pub, salt, genesis });
	await first.raw.next("created");
	await authenticate(first.raw, owner, first.nonce, first.connId);

	return {
		crypto,
		groupId,
		owner,
		log,
		open,
		login,
		ownerRaw: first.raw,
		async append(raw, signer, partial) {
			const record = { ...partial, seq: log.length, prev: await recordHash(log.at(-1)!), ts: Date.now() } as MembershipRecord;
			const entry = sign(signer, record);
			raw.send({ t: "member_append", record: entry });
			await raw.next("member");
			log.push(entry);
		},
	};
}

const post = (to: Identity, over: Partial<Extract<ClientFrame, { t: "post" }>> = {}) =>
	({ t: "post", mid: randomId(16), to: to.pub, sealed: "c2VhbGVk", ...over }) as Extract<ClientFrame, { t: "post" }>;

/** `withFriend` = group of two with the friend not yet connected. */
async function withFriend(relay: RelayUnderTest) {
	const group = await makeGroup(relay);
	const friend = group.crypto.generateIdentity();
	await group.append(group.ownerRaw, group.owner, { kind: "member_add", pub: friend.pub, name: "binh" });
	return { group, friend, owner: group.owner, ownerRaw: group.ownerRaw };
}

export function relayContract(label: string, relay: () => Promise<RelayUnderTest> | RelayUnderTest): void {
	const it = (name: string, body: (relay: RelayUnderTest) => Promise<void>) =>
		test(`${label}: ${name}`, { timeout: 60_000 }, async () => body(await relay()));

	it("create needs the token and a matching genesis; outsiders are refused", async (r) => {
		const group = await makeGroup(r);
		const again = await group.open();
		again.raw.send({ t: "create", token: r.token, ownerPub: group.owner.pub, salt: "x", genesis: group.log[0]! });
		await again.raw.error("group_exists");

		const stranger = group.crypto.generateIdentity();
		const unknown = await group.open();
		unknown.raw.send({ t: "auth", pub: stranger.pub, sig: group.crypto.sign(stranger, authPayload(group.groupId, stranger.pub, unknown.nonce, unknown.connId)), seq: -1 });
		await unknown.raw.error("not_member");
		unknown.raw.send({ t: "focus" });
		await unknown.raw.error("bad_auth");

		// A signature made for another connection does not work here.
		const replay = await group.open();
		replay.raw.send({ t: "auth", pub: group.owner.pub, sig: group.crypto.sign(group.owner, authPayload(group.groupId, group.owner.pub, unknown.nonce, unknown.connId)), seq: -1 });
		await replay.raw.error("bad_auth");

		const other = new Raw(r.connect(`${r.url}/g/${await groupIdOf(stranger.pub, "s")}`));
		await other.next("challenge");
		other.send({ t: "create", token: "wrong", ownerPub: stranger.pub, salt: "s", genesis: group.log[0]! });
		await other.error("bad_token");
		other.send({ t: "create", token: r.token, ownerPub: stranger.pub, salt: "s", genesis: group.log[0]! });
		await other.error("bad_record");
	});

	it("invite and join: bad MAC leaves the invite usable, a welcomed machine can log in", async (r) => {
		const group = await makeGroup(r);
		const { ownerRaw } = group;
		const joiner = group.crypto.generateIdentity();
		const inviteId = randomId(16);
		const expiresAt = Date.now() + 60_000;
		ownerRaw.send({ t: "invite_open", inviteId, expiresAt });
		await ownerRaw.next("invite_ok");

		const attempt = async (id = inviteId) => {
			const { raw, nonce, connId } = await group.open();
			const requestId = randomId(16);
			const sig = group.crypto.sign(joiner, joinPayload(group.groupId, nonce, connId, requestId, joiner.pub));
			raw.send({ t: "join", requestId, inviteId: id, pub: joiner.pub, name: "binh", mac: "bWFj", sig });
			return { raw, requestId };
		};

		await (await attempt(randomId(16))).raw.error("invite_invalid");

		const first = await attempt();
		const request = await ownerRaw.next("join_request");
		assert.equal(request.pub, joiner.pub);
		ownerRaw.send({ t: "join_drop", requestId: request.requestId });
		await first.raw.error("invite_invalid");

		const second = await attempt();
		await ownerRaw.next("join_request");
		ownerRaw.send({ t: "join_hold", requestId: second.requestId });
		assert.ok((await second.raw.next("join_hold")).expiresAt <= expiresAt);
		await group.append(ownerRaw, group.owner, { kind: "member_add", pub: joiner.pub, name: "binh" });
		ownerRaw.send({ t: "welcome", requestId: second.requestId });
		assert.equal((await second.raw.next("welcome")).records.length, 2);
		const { ok } = await group.login(joiner);
		assert.equal(ok.headSeq, 1);
		assert.deepEqual([...ok.online].sort(), [group.owner.pub, joiner.pub].sort());

		await (await attempt()).raw.error("invite_invalid"); // used up
	});

	it("join is refused when the owner is away, cancelled when the joiner leaves", async (r) => {
		const group = await makeGroup(r);
		const inviteId = randomId(16);
		group.ownerRaw.send({ t: "invite_open", inviteId, expiresAt: Date.now() + 60_000 });
		await group.ownerRaw.next("invite_ok");
		const joiner = group.crypto.generateIdentity();
		const attempt = async () => {
			const { raw, nonce, connId } = await group.open();
			const requestId = randomId(16);
			raw.send({ t: "join", requestId, inviteId, pub: joiner.pub, name: "b", mac: "bWFj", sig: group.crypto.sign(joiner, joinPayload(group.groupId, nonce, connId, requestId, joiner.pub)) });
			return { raw, requestId };
		};
		const waiting = await attempt();
		await group.ownerRaw.next("join_request");
		await waiting.raw.close();
		assert.equal((await group.ownerRaw.next("join_cancelled")).requestId, waiting.requestId);
		await group.ownerRaw.close();
		await (await attempt()).raw.error("owner_offline");
	});

	it("mail to an offline member waits, arrives in order with queued=true, and goes only after ack", async (r) => {
		const { group, friend, ownerRaw } = await withFriend(r);
		const sent = [post(friend), post(friend), post(friend)];
		for (const frame of sent) ownerRaw.send(frame);
		const stored = [await ownerRaw.next("stored"), await ownerRaw.next("stored"), await ownerRaw.next("stored")];
		assert.deepEqual(stored.map((s) => s.seq), [1, 2, 3]);
		assert.ok(stored[0]!.expiresAt > Date.now() + LIMITS.mailTtlMs - 60_000);

		const one = await group.login(friend);
		assert.equal(one.ok.pending, 3);
		for (const [index, frame] of sent.entries()) {
			const mail = await one.raw.next("mail");
			assert.deepEqual([mail.mid, mail.seq, mail.queued, mail.from], [frame.mid, index + 1, true, group.owner.pub]);
		}
		one.raw.send({ t: "ack", from: group.owner.pub, mid: sent[0]!.mid });
		await one.raw.close();
		const two = await group.login(friend);
		assert.equal(two.ok.pending, 2);
		assert.equal((await two.raw.next("mail")).mid, sent[1]!.mid);
	});

	it("posting is idempotent even after the mail was acknowledged", async (r) => {
		const { group, friend, ownerRaw } = await withFriend(r);
		const { raw } = await group.login(friend);
		const frame = post(friend);
		ownerRaw.send(frame);
		const stored = await ownerRaw.next("stored");
		assert.equal((await raw.next("mail")).queued, false);
		raw.send({ t: "ack", from: group.owner.pub, mid: frame.mid });
		await new Promise((resolve) => setTimeout(resolve, 60));
		ownerRaw.send(frame);
		assert.deepEqual(await ownerRaw.next("stored"), stored);
		await raw.none("mail");
		ownerRaw.send({ ...frame, sealed: "b3RoZXI" });
		await ownerRaw.error("mid_conflict");
		ownerRaw.send(post(group.crypto.generateIdentity()));
		await ownerRaw.error("not_member");
	});

	it("one active window per machine; focus moves it and unacked mail follows", async (r) => {
		const { group, friend, ownerRaw } = await withFriend(r);
		const one = await group.login(friend);
		const two = await group.login(friend);
		assert.equal(one.ok.active, true);
		assert.equal(two.ok.active, false);
		const frame = post(friend);
		ownerRaw.send(frame);
		assert.equal((await one.raw.next("mail")).queued, false);
		assert.equal((await two.raw.next("notify")).count, 1);
		await two.raw.none("mail", 60);

		two.raw.send({ t: "focus" });
		assert.equal((await two.raw.next("active")).active, true);
		assert.equal((await one.raw.next("active")).active, false);
		const again = await two.raw.next("mail");
		assert.deepEqual([again.mid, again.queued], [frame.mid, true]);

		await two.raw.close();
		assert.equal((await one.raw.next("active")).active, true);
		assert.equal((await one.raw.next("mail")).mid, frame.mid);
	});

	it("presence: offline only when the last window closes", async (r) => {
		const { group, friend, ownerRaw } = await withFriend(r);
		const one = await group.login(friend);
		assert.deepEqual(await ownerRaw.next("presence"), { t: "presence", pub: friend.pub, online: true });
		const two = await group.login(friend);
		await one.raw.close();
		await ownerRaw.none("presence");
		await two.raw.close();
		assert.deepEqual(await ownerRaw.next("presence"), { t: "presence", pub: friend.pub, online: false });
	});

	it("only the owner changes membership; removal disconnects and drops mail both ways", async (r) => {
		const { group, friend, ownerRaw } = await withFriend(r);
		ownerRaw.send(post(friend));
		await ownerRaw.next("stored");
		const { raw } = await group.login(friend);
		raw.send(post(group.owner));
		await raw.next("stored");
		raw.send({ t: "member_append", record: group.log[1]! });
		await raw.error("not_owner");
		ownerRaw.send({ t: "member_append", record: group.log[1]! });
		await ownerRaw.error("stale_head");
		await ownerRaw.next("mail");
		await group.append(ownerRaw, group.owner, { kind: "member_remove", pub: friend.pub });
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(raw.closed, true);
		const after = await group.open();
		after.raw.send({ t: "auth", pub: friend.pub, sig: group.crypto.sign(friend, authPayload(group.groupId, friend.pub, after.nonce, after.connId)), seq: -1 });
		await after.raw.error("not_member");
		// The friend's unread mail to the owner is gone too.
		await ownerRaw.close();
		assert.equal((await group.login(group.owner)).ok.pending, 0);
	});

	it("auth_ok returns only the records the client is missing, the whole log on mismatch", async (r) => {
		const { group, friend } = await withFriend(r);
		const login = async (seq: number, hash?: string) => {
			const { raw, nonce, connId } = await group.open();
			raw.send({ t: "auth", pub: friend.pub, sig: group.crypto.sign(friend, authPayload(group.groupId, friend.pub, nonce, connId)), seq, ...(hash ? { hash } : {}) });
			return (await raw.next("auth_ok")).records.length;
		};
		assert.equal(await login(1, await recordHash(group.log[1]!)), 0);
		assert.equal(await login(0, await recordHash(group.log[0]!)), 1);
		assert.equal(await login(0, "nope"), 2);
		assert.equal(await login(-1), 2);
	});

	it("a full mailbox rejects mail but still takes receipts", async (r) => {
		const { group, friend, ownerRaw } = await withFriend(r);
		// The relay allows 100 frames per 10 s per socket, so fill from several windows.
		const windows = [ownerRaw, (await group.login(group.owner)).raw, (await group.login(group.owner)).raw];
		for (let i = 0; i < LIMITS.senderPendingItems; i++) windows[i % 3]!.send(post(friend));
		for (let i = 0; i < LIMITS.senderPendingItems; i++) await windows[i % 3]!.next("stored", 20_000);
		windows[0]!.send(post(friend));
		await windows[0]!.error("mailbox_full");
		windows[0]!.send(post(friend, { rcpt: true }));
		await windows[0]!.next("stored");
		windows[0]!.send(post(friend, { rcpt: true, sealed: "a".repeat(LIMITS.receiptBytes + 1) }));
		await windows[0]!.error("too_large");
	});

	it("blobs: reserved quota, only the recipient reads, kept after the mail is acknowledged", async (r) => {
		const { group, friend, ownerRaw } = await withFriend(r);
		const blobId = randomId(16);
		const first = b64(new Uint8Array(LIMITS.chunkBytes + 16));
		ownerRaw.send({ t: "blob_init", blobId: randomId(16), to: friend.pub, size: 0, chunks: 40 });
		await ownerRaw.error("too_large");
		ownerRaw.send({ t: "blob_init", blobId, to: friend.pub, size: LIMITS.chunkBytes + 4, chunks: 2 });
		await ownerRaw.next("blob_ready");
		ownerRaw.send({ t: "blob_put", blobId, n: 1, data: b64(new Uint8Array(1000)) });
		await ownerRaw.error("too_large"); // more than the declared size allows
		ownerRaw.send({ t: "blob_put", blobId, n: 0, data: first });
		await ownerRaw.next("blob_ack");
		const frame = post(friend, { blobId });
		ownerRaw.send(frame);
		await ownerRaw.error("blob_unknown"); // not all chunks yet
		ownerRaw.send({ t: "blob_put", blobId, n: 1, data: "ZWZnaA" });
		await ownerRaw.next("blob_ack");
		ownerRaw.send(frame);
		await ownerRaw.next("stored");

		const { raw } = await group.login(friend);
		assert.equal((await raw.next("mail")).blobId, blobId);
		// Only the sender may abort and only the recipient may finish a blob.
		raw.send({ t: "blob_abort", blobId });
		ownerRaw.send({ t: "blob_done", blobId });
		await new Promise((resolve) => setTimeout(resolve, 100));
		raw.send({ t: "ack", from: group.owner.pub, mid: frame.mid });
		raw.send({ t: "blob_get", blobId, n: 1 });
		assert.equal((await raw.next("blob")).data, "ZWZnaA");
		ownerRaw.send({ t: "blob_get", blobId, n: 0 });
		await ownerRaw.error("blob_unknown");
		raw.send({ t: "blob_done", blobId });
		raw.send({ t: "blob_get", blobId, n: 0 });
		await raw.error("blob_unknown");

		const size = LIMITS.fileBytes;
		const chunks = Math.ceil(size / LIMITS.chunkBytes);
		for (let i = 0; i < LIMITS.blobUploadsPerSender; i++) {
			ownerRaw.send({ t: "blob_init", blobId: randomId(16), to: friend.pub, size, chunks });
			await ownerRaw.next("blob_ready");
		}
		ownerRaw.send({ t: "blob_init", blobId: randomId(16), to: friend.pub, size: 1, chunks: 1 });
		await ownerRaw.error("mailbox_full");
		ownerRaw.send({ t: "blob_init", blobId: randomId(16), to: friend.pub, size: size + 1, chunks });
		await ownerRaw.error("too_large");
	});

	it("ids that could act as paths are not accepted", async (r) => {
		const { friend, ownerRaw } = await withFriend(r);
		ownerRaw.send(post(friend, { mid: "..\\..\\..\\..\\evil-name" }));
		await ownerRaw.error("bad_frame");
	});

	it("a socket that floods is throttled", async (r) => {
		const group = await makeGroup(r);
		for (let i = 0; i <= LIMITS.framesPerWindow; i++) group.ownerRaw.send({ t: "focus" });
		await group.ownerRaw.error("rate_limited");
	});

	it("malformed frames are rejected and ping is answered", async (r) => {
		const group = await makeGroup(r);
		group.ownerRaw.socket.send("{nonsense");
		await group.ownerRaw.error("bad_frame");
		let pong = false;
		const socket = r.connect(`${r.url}/g/${group.groupId}`);
		socket.onmessage = (event) => {
			if (event.data === "pong") pong = true;
		};
		await new Promise((resolve) => setTimeout(resolve, 150));
		socket.send("ping");
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(pong, true);
		socket.close();
	});
}
