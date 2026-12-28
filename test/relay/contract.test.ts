/**
 * Runs the shared relay contract against the real Worker + Durable Object in Miniflare,
 * plus DO-specific tests (HTTP gate, no storage before auth, alarm expiry, hibernation).
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { Miniflare } from "miniflare";
import type { SocketLike } from "../../src/interfaces.ts";
import { b64, randomId } from "../../src/protocol/encoding.ts";
import { LIMITS } from "../../src/protocol/limits.ts";
import { makeGroup, Raw, relayContract, type RelayUnderTest } from "../support/relay-contract.ts";

const TOKEN = "create-token";
let mf: Miniflare;
let tmp: string;
let relayInfo: RelayUnderTest;

const here = fileURLToPath(new URL(".", import.meta.url));
const scriptName = ""; // unnamed Miniflare worker; adjusted if Miniflare wants a name

function storage(groupId: string) {
	return mf.unsafeGetDurableObjectStorage(scriptName, "GroupRoom", { name: groupId });
}

before(async () => {
	// Bundle inside the repo tree: workerd refuses script paths outside its starting directory.
	tmp = await mkdtemp(join(here, ".bundle-"));
	const outfile = join(tmp, "worker.mjs");
	await esbuild.build({
		entryPoints: [join(here, "../../relay/src/index.ts")],
		bundle: true,
		format: "esm",
		platform: "neutral",
		target: "es2022",
		external: ["cloudflare:workers"],
		outfile,
		logLevel: "warning",
	});
	mf = new Miniflare({
		scriptPath: outfile,
		modules: true,
		compatibilityDate: "2026-01-01",
		host: "127.0.0.1",
		port: 0,
		durableObjects: { ROOM: { className: "GroupRoom", useSQLite: true } },
		unsafeInspectDurableObjects: true,
		bindings: { ROOM_CREATE_TOKEN: TOKEN },
	});
	const ready = await mf.ready;
	const wsOrigin = ready.origin.replace(/^http/, "ws");
	const connect = (url: string): SocketLike => new WebSocket(url) as unknown as SocketLike;
	relayInfo = { url: wsOrigin, token: TOKEN, connect };
});

after(async () => {
	await mf?.dispose();
	if (tmp) await rm(tmp, { recursive: true, force: true });
});

relayContract("worker", async () => relayInfo);

test("worker: only /g/<43-char groupId> websocket upgrades pass", { timeout: 30_000 }, async () => {
	const httpOrigin = relayInfo.url.replace(/^ws/, "http");
	const gid = randomId(32);
	assert.equal((await fetch(`${httpOrigin}/`)).status, 404);
	assert.equal((await fetch(`${httpOrigin}/g/not-a-group`)).status, 404);
	assert.equal((await fetch(`${httpOrigin}/g/${gid.slice(1)}`)).status, 404);
	assert.equal((await fetch(`${httpOrigin}/g/${gid}`)).status, 426);
	// A real upgrade succeeds (101) — covered by every other test connecting over WebSocket;
	// undici's fetch cannot represent a 101 response, so it is not asserted via fetch here.
});

test("no DO storage is written before a valid create/auth", { timeout: 30_000 }, async () => {
	const gid = randomId(32);
	const raw = new Raw(relayInfo.connect(`${relayInfo.url}/g/${gid}`));
	await raw.next("challenge");
	// Unauthenticated frames other than auth/create/join are refused before any group lookup.
	raw.send({ t: "focus" });
	await raw.error("bad_auth");
	// An oversized unauthenticated frame is refused by size.
	raw.socket.send("x".repeat(LIMITS.unauthFrameBytes + 1));
	await raw.error("too_large");
	// Auth against a group that was never created writes nothing either.
	const stranger = await makeCryptoIdentity();
	raw.send({ t: "auth", pub: stranger.pub, sig: "AAAA", seq: -1 });
	await raw.error("no_group");
	await raw.close();
	const rows = await (await storage(gid)).exec("SELECT name FROM sqlite_master WHERE type = 'table'");
	// Only runtime-internal tables may exist (sqlite_*, _cf_*, Miniflare's own bookkeeping):
	// none of the relay's tables (meta/members/mail/...) may have been created.
	assert.deepEqual(rows.filter((r) => !/^(sqlite_|_cf_|__)/.test(String(r.name))), []);
});

async function makeCryptoIdentity() {
	const { loadCrypto } = await import("../../src/protocol/crypto.ts");
	return (await loadCrypto()).generateIdentity();
}

test("alarm: expired mail, dedup marks and blobs (attached and orphan) are swept", { timeout: 30_000 }, async () => {
	const group = await makeGroup(relayInfo);
	const friend = group.crypto.generateIdentity();
	await group.append(group.ownerRaw, group.owner, { kind: "member_add", pub: friend.pub, name: "binh" });

	const mailFrame = { t: "post", mid: randomId(16), to: friend.pub, sealed: "c2VhbGVk" } as const;
	group.ownerRaw.send(mailFrame);
	await group.ownerRaw.next("stored");

	const blobId = randomId(16);
	group.ownerRaw.send({ t: "blob_init", blobId, to: friend.pub, size: 4, chunks: 1 });
	await group.ownerRaw.next("blob_ready");
	group.ownerRaw.send({ t: "blob_put", blobId, n: 0, data: "ZWZnaA" });
	await group.ownerRaw.next("blob_ack");
	group.ownerRaw.send({ ...mailFrame, mid: randomId(16), blobId });
	await group.ownerRaw.next("stored");

	const orphanId = randomId(16);
	group.ownerRaw.send({ t: "blob_init", blobId: orphanId, to: friend.pub, size: 4, chunks: 1 });
	await group.ownerRaw.next("blob_ready");

	const store = await storage(group.groupId);
	await store.exec("UPDATE mail SET expires_at = 0");
	await store.exec("UPDATE dedup SET keep_until = 0, expires_at = 0");
	await store.exec("UPDATE blobs SET expires_at = 0");
	// A fresh post makes the DO (re)schedule its alarm at the earliest (already-passed)
	// deadline; the runtime then fires alarm() for real and the sweep runs.
	const fresh = { t: "post", mid: randomId(16), to: friend.pub, sealed: "ZnJlc2g" } as const;
	group.ownerRaw.send(fresh);
	await group.ownerRaw.next("stored");
	const deadline = Date.now() + 5000;
	for (;;) {
		const old = await store.exec("SELECT COUNT(*) AS c FROM mail WHERE mid = ?", mailFrame.mid);
		const blobs = await store.exec("SELECT COUNT(*) AS c FROM blobs");
		if (old[0]?.c === 0 && blobs[0]?.c === 0) break;
		assert.ok(Date.now() < deadline, "alarm sweep did not run");
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.equal((await store.exec("SELECT COUNT(*) AS c FROM dedup WHERE mid = ?", mailFrame.mid))[0]?.c, 0);

	// Behavioural proof: swept mail is not delivered (only the fresh one is pending),
	// the orphan blob is gone, and reposting the swept mid is a fresh store (seq continues).
	const { ok } = await group.login(friend);
	assert.equal(ok.pending, 1);
	group.ownerRaw.send({ t: "blob_put", blobId: orphanId, n: 0, data: "ZWZnaA" });
	await group.ownerRaw.error("blob_unknown");
	group.ownerRaw.send(mailFrame);
	const restood = await group.ownerRaw.next("stored");
	assert.equal(restood.seq, 4);
});

test("alarm: a join held past the invite expiry is cancelled", { timeout: 30_000 }, async () => {
	const group = await makeGroup(relayInfo);
	const joiner = group.crypto.generateIdentity();
	const inviteId = randomId(16);
	group.ownerRaw.send({ t: "invite_open", inviteId, expiresAt: Date.now() + 800 });
	await group.ownerRaw.next("invite_ok");

	const { raw, nonce, connId } = await group.open();
	const requestId = randomId(16);
	const { joinPayload } = await import("../../src/protocol/verify.ts");
	raw.send({
		t: "join",
		requestId,
		inviteId,
		pub: joiner.pub,
		name: "b",
		mac: "bWFj",
		sig: group.crypto.sign(joiner, joinPayload(group.groupId, nonce, connId, requestId, joiner.pub)),
	});
	const request = await group.ownerRaw.next("join_request");
	group.ownerRaw.send({ t: "join_hold", requestId: request.requestId });
	assert.ok((await raw.next("join_hold")).expiresAt <= Date.now() + 800);

	await raw.error("invite_invalid");
	assert.equal((await group.ownerRaw.next("join_cancelled")).requestId, requestId);
});

test("hibernation: the active window (focus) survives DO eviction with websockets kept", { timeout: 30_000 }, async () => {
	const group = await makeGroup(relayInfo);
	const friend = group.crypto.generateIdentity();
	await group.append(group.ownerRaw, group.owner, { kind: "member_add", pub: friend.pub, name: "binh" });
	const one = await group.login(friend);
	const two = await group.login(friend);
	two.raw.send({ t: "focus" });
	assert.equal((await two.raw.next("active")).active, true);
	assert.equal((await one.raw.next("active")).active, false);

	await mf.unsafeEvictDurableObject(scriptName, "GroupRoom", { name: group.groupId, webSockets: "hibernate" });
	await new Promise((resolve) => setTimeout(resolve, 300));

	// New mail must still go to window two (the focused one), as a fresh push.
	const frame = { t: "post", mid: randomId(16), to: friend.pub, sealed: "c2VhbGVk" } as const;
	group.ownerRaw.send(frame);
	const mail = await two.raw.next("mail");
	assert.deepEqual([mail.mid, mail.queued], [frame.mid, false]);
	assert.equal((await one.raw.next("notify")).count, 1);

	// Closing the focused window promotes the other one (focus state came from attachments).
	await two.raw.close();
	assert.equal((await one.raw.next("active")).active, true);
	assert.equal((await one.raw.next("mail")).mid, frame.mid);
});

test("blob chunk data round-trips through SQLite (max-size first chunk)", { timeout: 30_000 }, async () => {
	const group = await makeGroup(relayInfo);
	const friend = group.crypto.generateIdentity();
	await group.append(group.ownerRaw, group.owner, { kind: "member_add", pub: friend.pub, name: "binh" });
	const blobId = randomId(16);
	const data = b64(new Uint8Array(LIMITS.chunkBytes + 16));
	group.ownerRaw.send({ t: "blob_init", blobId, to: friend.pub, size: LIMITS.chunkBytes /* 1 chunk */, chunks: 1 });
	await group.ownerRaw.next("blob_ready");
	group.ownerRaw.send({ t: "blob_put", blobId, n: 0, data });
	await group.ownerRaw.next("blob_ack");
	const { raw } = await group.login(friend);
	raw.send({ t: "blob_get", blobId, n: 0 });
	assert.equal((await raw.next("blob")).data, data);
});


