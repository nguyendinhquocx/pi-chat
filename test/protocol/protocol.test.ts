import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCrypto } from "../../src/protocol/crypto.ts";
import { canonical, randomId, utf8 } from "../../src/protocol/encoding.ts";
import { encodeFrame, parseClientFrame, parseRelayFrame } from "../../src/protocol/frames.ts";
import { checkJoinMac, decodeInvite, encodeInvite, type Invite, type InviteError, joinMac } from "../../src/protocol/invite.ts";
import { applyRecord, groupIdOf, MembershipError, type MembershipRecord, recordHash, type SignedRecord, verifyLog } from "../../src/protocol/membership.ts";
import { cleanMessage, type Mail, openMail, sealMail } from "../../src/protocol/messages.ts";
import { isName, sanitize, suggestName } from "../../src/protocol/sanitize.ts";
import { recordPayload, webCryptoVerifier } from "../../src/protocol/verify.ts";

const crypto = await loadCrypto();
const owner = crypto.generateIdentity();
const friend = crypto.generateIdentity();
const salt = randomId(16);
const groupId = await groupIdOf(owner.pub, salt);

const signed = (identity: typeof owner, record: MembershipRecord): SignedRecord => ({
	record,
	sig: crypto.sign(identity, recordPayload(record as never)),
});
const genesis = signed(owner, { kind: "genesis", seq: 0, prev: "", groupId, pub: owner.pub, name: "quoc", salt, ts: 1 });
const add = async (by = owner, prevRecord = genesis, seq = 1) =>
	signed(by, { kind: "member_add", seq, prev: await recordHash(prevRecord), pub: friend.pub, name: "binh", ts: 2 });

test("canonical JSON is key order independent and rejects floats", () => {
	assert.equal(canonical({ b: 1, a: [true, "x"], c: undefined }), '{"a":[true,"x"],"b":1}');
	assert.throws(() => canonical(1.5));
});

test("libsodium signatures verify with WebCrypto and libsodium alike", async () => {
	const message = utf8("same vector");
	const sig = crypto.sign(owner, message);
	assert.equal(await webCryptoVerifier.verify(owner.pub, message, sig), true);
	assert.equal(await crypto.verifier.verify(owner.pub, message, sig), true);
	assert.equal(await webCryptoVerifier.verify(friend.pub, message, sig), false);
	assert.equal(await crypto.verifier.verify(owner.pub, utf8("other"), sig), false);
});

for (const [label, verifier] of [["webcrypto", webCryptoVerifier], ["libsodium", crypto.verifier]] as const) {
	test(`membership log: ${label}`, async () => {
		const addFriend = await add();
		const state = await verifyLog([genesis, addFriend], { groupId, owner: owner.pub }, verifier);
		assert.deepEqual(state.members, { [owner.pub]: "quoc", [friend.pub]: "binh" });

		const leave = signed(friend, { kind: "member_leave", seq: 2, prev: state.head.hash, pub: friend.pub, ts: 3 });
		assert.deepEqual((await applyRecord(state, leave, verifier)).members, { [owner.pub]: "quoc" });

		const reject = (log: SignedRecord[]) => assert.rejects(verifyLog(log, { groupId, owner: owner.pub }, verifier), MembershipError);
		await reject([genesis, await add(friend)]); // only the owner adds
		await reject([genesis, addFriend, addFriend]); // replay
		await reject([genesis, await add(owner, addFriend, 1)]); // wrong prev = fork
		await reject([addFriend]); // no genesis
		await reject([{ ...genesis, sig: addFriend.sig }]);
		await assert.rejects(verifyLog([genesis], { groupId, owner: friend.pub }, verifier), MembershipError);
	});
}

const mail = (over: Record<string, unknown> = {}): Mail =>
	({ v: 1, groupId, from: owner.pub, to: friend.pub, mid: randomId(16), ts: Date.now(), type: "chat", body: { text: "hi", room: false }, ...over }) as Mail;
const open = (sealed: string, sent: Mail, over: Record<string, unknown> = {}, reader = friend) =>
	openMail(crypto, reader, sealed, { groupId, from: sent.from, mid: sent.mid, isMember: () => true, ...over });

test("mail round trip, and every outer field is bound to the encrypted copy", () => {
	const sent = mail();
	const sealed = sealMail(crypto, owner, sent);
	const result = open(sealed, sent);
	assert.ok(result.ok && result.mail.type === "chat" && result.mail.body.text === "hi");
	assert.deepEqual(open(sealed, sent, { mid: randomId(16) }), { ok: false, reason: "mismatch" });
	assert.deepEqual(open(sealed, sent, { groupId: "other" }), { ok: false, reason: "mismatch" });
	assert.deepEqual(open(sealed, sent, { isMember: () => false }), { ok: false, reason: "not_member" });
	// Reflected back to the sender and claimed to come from the friend: decrypts, the direction check rejects.
	assert.deepEqual(open(sealed, sent, { from: friend.pub }, owner), { ok: false, reason: "mismatch" });
	const stranger = crypto.generateIdentity();
	assert.deepEqual(open(sealed, sent, {}, stranger), { ok: false, reason: "decrypt" });
});

test("mail timestamps outside the window are refused", () => {
	for (const [ts, reason] of [[Date.now() - 9 * 86_400_000, "stale"], [Date.now() + 11 * 60_000, "clock"]] as const) {
		const sent = mail({ ts });
		assert.deepEqual(open(sealMail(crypto, owner, sent), sent), { ok: false, reason });
	}
});

test("strings from another machine are stripped of control sequences and size limited", () => {
	assert.equal(sanitize("a\u001b[31mred\u001b[0m\u001b]0;title\u0007\u202Eevil\r\nb\tc\u0000\u009b"), "aredevil\nb\tc");
	const sent = mail({ type: "chat", body: { text: "x\u001b[2Jy", room: true } });
	const result = open(sealMail(crypto, owner, sent), sent);
	assert.ok(result.ok && result.mail.type === "chat" && result.mail.body.text === "xy");
	assert.equal(cleanMessage("chat", { text: "a".repeat(17_000), room: false }), null);
	const file = { blobId: randomId(16), name: "a", size: 11 * 1024 * 1024, sha256: "0".repeat(64), chunks: 44, key: "k".repeat(43) };
	assert.equal(cleanMessage("file", file), null);
	assert.ok(cleanMessage("file", { ...file, size: 1, chunks: 1 }));
	assert.equal(cleanMessage("nope", {}), null);
});

test("machine names", () => {
	assert.equal(isName("all"), false);
	assert.equal(isName("Quoc"), false);
	assert.equal(suggestName("DESKTOP_AB12.local"), "desktop-ab12-local");
	assert.equal(suggestName("quoc", ["quoc", "quoc-2"]), "quoc-3");
	assert.equal(suggestName("___"), "may");
});

test("invite code survives line wraps; the MAC binds machine and name", async () => {
	const invite: Invite = {
		relayUrl: "wss://relay.example", groupId, ownerPub: owner.pub, inviteId: randomId(16), secret: randomId(32), expiresAt: Date.now() + 60_000,
	};
	const code = encodeInvite(invite);
	assert.deepEqual(decodeInvite(` ${code.slice(0, 40)}\n${code.slice(40)} `), invite);
	const problem = (value: string, now?: number) => {
		try {
			decodeInvite(value, now);
		} catch (error) {
			return (error as InviteError).problem;
		}
		return undefined;
	};
	assert.equal(problem(code.slice(0, -5)), "format");
	assert.equal(problem(code, invite.expiresAt + 1), "expired");
	assert.equal(problem(encodeInvite({ ...invite, relayUrl: "ws://relay.example" })), "relay_url");

	const mac = await joinMac(invite, friend.pub, "binh");
	assert.equal(await checkJoinMac(invite, friend.pub, "binh", mac), true);
	assert.equal(await checkJoinMac(invite, owner.pub, "binh", mac), false);
	assert.equal(await checkJoinMac(invite, friend.pub, "lan", mac), false);
	assert.equal(await checkJoinMac({ ...invite, secret: randomId(32) }, friend.pub, "binh", mac), false);
});

test("frames: unknown types, missing fields and oversize input are rejected, extra fields dropped", () => {
	const ack = { t: "ack", from: owner.pub, mid: randomId(16) } as const;
	const ok = encodeFrame(ack);
	assert.deepEqual(parseClientFrame(ok), ack);
	assert.equal(parseClientFrame(encodeFrame({ ...ack, mid: "..\\..\\x" })), null);
	// Under the limit in characters, over it in bytes.
	assert.equal(parseClientFrame(`{"t":"focus","p":"${"\u20ac".repeat(150_000)}"}`), null);
	assert.deepEqual(parseClientFrame('{"t":"focus","admin":true}'), { t: "focus" });
	const bad = ["x", "null", '{"t":"toString"}', '{"t":"ack","from":1,"mid":"b"}', '{"t":"ack","from":"a"}', `{"t":"focus","p":"${"a".repeat(500_000)}"}`];
	for (const text of bad) assert.equal(parseClientFrame(text), null, text.slice(0, 40));
	assert.equal(parseRelayFrame(ok), null);
});
