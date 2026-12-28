import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomClient } from "../../src/client/index.ts";
import { RoomStore } from "../../src/store/store.ts";
import { loadCrypto } from "../../src/protocol/crypto.ts";
import { b64, randomId } from "../../src/protocol/encoding.ts";
import { joinPayload } from "../../src/protocol/verify.ts";
import { FakeRelay } from "../support/fake-relay.ts";
import { Raw } from "../support/relay-contract.ts";
import { droppingConnect, itemsOf, joinViaInvite, makeMachine, pubOf, relayMailTo, settle, setupPair, waitFor, type Machine } from "./helpers.ts";

test("create group needs the right token", async () => {
	const relay = new FakeRelay();
	const machine = makeMachine(relay);
	await assert.rejects(machine.client.createGroup({ relayUrl: relay.url, token: "sai", name: "an" }), /bad_token/);
	assert.equal(machine.store.group(), undefined);
});

test("create, invite, approve, chat 1-1 with receipt", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	assert.equal(owner.client.snapshot().isOwner, true);
	assert.deepEqual(
		member.client.snapshot().peers.map((p) => p.name).sort(),
		["an", "binh"],
	);

	const memberPub = pubOf(owner, "binh");
	const { mid, status } = await owner.client.send(memberPub, { type: "chat", body: { text: "chào binh", room: false } }, { preview: "chào binh" });
	assert.equal(status.state, "stored");
	const item = await waitFor(() => itemsOf(member, "chat")[0], "chat at member");
	assert.equal(item.data.text, "chào binh");
	await waitFor(() => owner.store.outStatus(mid).state === "delivered", "receipt back at owner");
});

test("bad MAC join request is dropped silently and the invite stays usable", async () => {
	const relay = new FakeRelay();
	const owner = makeMachine(relay);
	await owner.client.createGroup({ relayUrl: relay.url, token: relay.token, name: "an" });
	const group = owner.store.group()!;
	const invite = await owner.client.createInvite();

	const crypto = await loadCrypto();
	const stranger = crypto.generateIdentity();
	const raw = new Raw(relay.connect(`${relay.url}/g/${group.groupId}`));
	const challenge = await raw.next("challenge");
	const requestId = randomId(16);
	const sig = crypto.sign(stranger, joinPayload(group.groupId, challenge.nonce, challenge.connId, requestId, stranger.pub));
	raw.send({ t: "join", requestId, inviteId: randomId(16), pub: stranger.pub, name: "binh", mac: b64(new Uint8Array(32)), sig });
	await raw.error("invite_invalid");

	// Right invite, wrong MAC: dropped without a card, invite not consumed.
	const raw2 = new Raw(relay.connect(`${relay.url}/g/${group.groupId}`));
	const challenge2 = await raw2.next("challenge");
	const requestId2 = randomId(16);
	raw2.send({
		t: "join",
		requestId: requestId2,
		inviteId: JSON.parse(Buffer.from(invite.code.slice(5), "base64url").toString()).inviteId,
		pub: stranger.pub,
		name: "binh",
		mac: b64(new Uint8Array(32)),
		sig: crypto.sign(stranger, joinPayload(group.groupId, challenge2.nonce, challenge2.connId, requestId2, stranger.pub)),
	});
	await raw2.error("invite_invalid");
	await settle(relay);
	assert.equal(itemsOf(owner, "join").length, 0);

	// The same invite still works for a real join.
	const member = makeMachine(relay);
	const joined = member.client.join({ code: invite.code, name: "binh" }, () => undefined);
	const item = await waitFor(() => itemsOf(owner, "join")[0], "real join item");
	await owner.client.approveJoin(item);
	await joined;
});

test("group chat reaches every member", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const third = makeMachine(relay);
	await joinViaInvite(relay, owner, third, "lan");

	const batch = randomId(16);
	for (const name of ["binh", "lan"]) {
		await owner.client.send(pubOf(owner, name), { type: "chat", body: { text: "cả nhà ơi", room: true } }, { preview: "cả nhà ơi", batch });
	}
	for (const machine of [member, third]) {
		const item = await waitFor(() => itemsOf(machine, "chat")[0], "group chat received");
		assert.equal(item.data.text, "cả nhà ơi");
		assert.equal(item.data.room, true);
	}
});

test("offline member receives the mailbox in order when back", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	member.client.stop();
	await settle(relay);
	const pub = pubOf(owner, "binh");
	for (const text of ["một", "hai", "ba"]) {
		await owner.client.send(pub, { type: "chat", body: { text, room: false } }, { preview: text });
	}
	member.client.stop();
	await member.client.start();
	await waitFor(() => itemsOf(member, "chat").length >= 3, "queued chat delivered");
	await settle(relay);
	assert.deepEqual(itemsOf(member, "chat").map((i) => i.data.text), ["một", "hai", "ba"]);
	assert.deepEqual(itemsOf(member, "chat").map((i) => i.seq), [1, 2, 3]);
});

test("send while the network is down goes out after reconnect", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const ownerPub = owner.client.snapshot().peers.find((p) => p.self)!.pub;
	relay.drop(ownerPub);
	await waitFor(() => owner.client.snapshot().connection === "reconnecting", "owner reconnecting");
	const { mid, status } = await owner.client.send(pubOf(owner, "binh"), { type: "chat", body: { text: "lúc mất mạng", room: false } }, { preview: "lúc mất mạng" });
	assert.equal(status.state, "waiting");
	const item = await waitFor(() => itemsOf(member, "chat")[0], "chat delivered after reconnect", 12_000);
	assert.equal(item.data.text, "lúc mất mạng");
	await waitFor(() => owner.store.outStatus(mid).state === "delivered", "delivered after reconnect");
});

test("lost ack: redelivered duplicate is stored once, receipted and acked again", async () => {
	const relay = new FakeRelay();
	const owner = makeMachine(relay);
	await owner.client.createGroup({ relayUrl: relay.url, token: relay.token, name: "an" });
	const dropper = droppingConnect(relay, (f) => f.t === "ack");
	const memberDir = (await import("./helpers.ts")).tmpStoreDir();
	const memberStore = new RoomStore(memberDir);
	const member = { client: createRoomClient({ store: memberStore, connect: dropper.connect }), store: memberStore, dir: memberDir } as Machine;
	await joinViaInvite(relay, owner, member, "binh");

	const pub = pubOf(owner, "binh");
	await owner.client.send(pub, { type: "chat", body: { text: "ack ơi", room: false } }, { preview: "ack ơi" });
	await waitFor(() => itemsOf(member, "chat").length >= 1, "first delivery");
	await waitFor(() => dropper.dropped() === 1, "ack dropped"); // sent after the item is stored
	await waitFor(() => relayMailTo(relay, pub) === 1, "mail stays on relay after lost ack");

	member.client.stop();
	await member.client.start();
	await waitFor(() => relayMailTo(relay, pub) === 0, "mail cleared after re-ack", 12_000);
	await settle(relay);
	assert.equal(itemsOf(member, "chat").length, 1);
});

test("lost receipt: outbox keeps the sealed bytes and resends them", async () => {
	const relay = new FakeRelay();
	const owner = makeMachine(relay);
	await owner.client.createGroup({ relayUrl: relay.url, token: relay.token, name: "an" });
	const dropper = droppingConnect(relay, (f) => f.t === "post" && f.rcpt === true);
	const memberDir = (await import("./helpers.ts")).tmpStoreDir();
	const memberStore = new RoomStore(memberDir);
	const member = { client: createRoomClient({ store: memberStore, connect: dropper.connect }), store: memberStore, dir: memberDir } as Machine;
	await joinViaInvite(relay, owner, member, "binh");

	const { mid } = await owner.client.send(pubOf(owner, "binh"), { type: "chat", body: { text: "biên nhận đâu", room: false } }, { preview: "biên nhận đâu" });
	await waitFor(() => itemsOf(member, "chat").length >= 1, "chat delivered");
	await settle(relay);
	assert.equal(dropper.dropped() >= 1, true);
	assert.notEqual(owner.store.outStatus(mid).state, "delivered");

	member.client.stop();
	await member.client.start();
	await waitFor(() => owner.store.outStatus(mid).state === "delivered", "receipt eventually delivered", 12_000);
});

test("three windows: focus decides who receives and acts; card numbers agree everywhere", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	member.client.stop();
	await settle(relay);

	const windows: Machine[] = [0, 1, 2].map(() => {
		const store = new RoomStore(member.dir);
		return { client: createRoomClient({ store, connect: relay.connect }), store, dir: member.dir };
	});
	const seen: string[][] = windows.map(() => []);
	windows.forEach((w, i) => {
		w.client.subscribe((event) => {
			if (event.type === "item") seen[i]!.push(event.item.mid);
		});
	});
	for (const w of windows) await w.client.start();
	await waitFor(() => windows.filter((w) => w.client.snapshot().active).length === 1, "one active window");

	windows[2]!.client.focus();
	await waitFor(() => windows[2]!.client.snapshot().active, "window 3 active");
	await waitFor(() => windows[0]!.client.snapshot().active === false && windows[1]!.client.snapshot().active === false, "others inactive");

	const pub = pubOf(owner, "binh");
	const { mid } = await owner.client.send(pub, { type: "chat", body: { text: "cho cửa sổ ba", room: false } }, { preview: "cho cửa sổ ba" });
	await waitFor(() => seen[2]!.includes(mid), "window 3 handled it");
	await settle(relay);
	assert.deepEqual(seen[2], [mid]);
	assert.deepEqual(seen[0], []);
	assert.deepEqual(seen[1], []);

	// A card created while window 3 is active keeps its number in every window and after a restart.
	await owner.client.send(pub, { type: "ask", body: { question: "route login đổi chưa?" } }, { preview: "route login đổi chưa?" });
	const ask = await waitFor(() => windows[2]!.store.items().find((i) => i.kind === "ask" && windows[2]!.store.cardNumber(i.key) !== undefined), "ask item with its card");
	const n = windows[2]!.store.cardNumber(ask.key);
	assert.ok(n && n > 0);
	for (const w of windows) assert.equal(w.store.cardNumber(ask.key), n);
	const reloaded = makeMachine(relay, member.dir);
	await reloaded.client.start();
	await settle(relay);
	assert.equal(reloaded.store.cardNumber(ask.key), n);
	assert.deepEqual(reloaded.store.pendingCards().map((c) => c.card), [n]);

	// Focus moves to window 1; the next message is acted on there.
	windows[0]!.client.focus();
	await waitFor(() => windows[0]!.client.snapshot().active, "window 1 active again");
	const second = await owner.client.send(pub, { type: "chat", body: { text: "cho cửa sổ một", room: false } }, { preview: "cho cửa sổ một" });
	await waitFor(() => seen[0]!.includes(second.mid), "window 1 got the second chat");
	for (const w of windows) w.client.stop();
});

test("off then on: nothing is lost, the peer sees offline meanwhile", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	member.client.setEnabled(false);
	assert.equal(member.client.snapshot().connection, "off");
	await waitFor(() => owner.client.snapshot().peers.find((p) => p.name === "binh")?.online === false, "peer sees offline");

	await owner.client.send(pubOf(owner, "binh"), { type: "chat", body: { text: "gửi lúc tắt", room: false } }, { preview: "gửi lúc tắt" });
	member.client.setEnabled(true);
	const item = await waitFor(() => itemsOf(member, "chat")[0], "chat after re-enable");
	assert.equal(item.data.text, "gửi lúc tắt");
});

test("leave: the member signs out and disappears for the owner", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	await member.client.leave();
	assert.equal(member.client.snapshot().connection, "none");
	await settle(relay);
	await waitFor(() => owner.client.snapshot().peers.every((p) => p.name !== "binh"), "owner no longer lists binh");
});

test("owner removes a member: the removed machine is blocked", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	await owner.client.removeMember(pubOf(owner, "binh"));
	await waitFor(() => member.client.snapshot().connection === "blocked", "member blocked");
	assert.equal(member.client.snapshot().blockedReason, "removed");
	await settle(relay);
	await waitFor(() => owner.client.snapshot().peers.every((p) => p.name !== "binh"), "owner list updated");
});

test("rolled-back member log stops the client (log_mismatch)", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const groupId = owner.store.group()!.groupId;
	const group = (relay as any).groups.get(groupId);
	group.log = group.log.slice(0, 1); // relay loses the member_add record
	const memberPub = member.client.snapshot().peers.find((p) => p.self)!.pub;
	relay.drop(memberPub);
	await waitFor(() => member.client.snapshot().connection === "blocked", "blocked after rollback", 12_000);
	assert.equal(member.client.snapshot().blockedReason, "log_mismatch");
	await assert.rejects(
		member.client.send(pubOf(member, "an"), { type: "chat", body: { text: "x", room: false } }, { preview: "x" }),
		/not_member|log_mismatch/,
	);
});

test("client keeps its send rate at 500 frames per 10 seconds", async () => {
	const relay = new FakeRelay();
	let now = Date.now();
	const owner = makeMachine(relay, undefined, { now: () => now });
	await owner.client.createGroup({ relayUrl: relay.url, token: relay.token, name: "an" });
	const member = makeMachine(relay);
	await joinViaInvite(relay, owner, member, "binh");
	member.client.stop();

	// Count frames the owner socket sends from now on.
	let sent = 0;
	for (const conn of (relay as any).conns) {
		const original = conn.send.bind(conn);
		conn.send = (data: string) => {
			if (data.startsWith("{")) sent++;
			original(data);
		};
	}
	sent = 0;
	(owner.client as any).frameTimes = [];
	const pub = pubOf(owner, "binh");
	const pending: Promise<unknown>[] = [];
	for (let i = 0; i < 520; i++) {
		pending.push(owner.client.send(pub, { type: "chat", body: { text: `tin ${i}`, room: false } }, { preview: `tin ${i}` }));
	}
	await waitFor(() => sent >= 500, "500 frames sent", 20_000);
	await new Promise((r) => setTimeout(r, 250));
	assert.equal(sent, 500, "nothing more while the window is full");
	now += 10_001;
	await waitFor(() => sent > 500, "frames resume after the window slides", 10_000);
	owner.client.stop();
	await Promise.allSettled(pending);
});

test("off or left in one window reaches the other windows of the machine", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const second = createRoomClient({ store: member.store, connect: relay.connect, syncMs: 25 });
	await second.start();
	await waitFor(() => second.snapshot().connection === "online", "second window online");
	const pub = pubOf(owner, "binh");

	member.client.setEnabled(false);
	await waitFor(() => second.snapshot().connection === "off", "second window off");
	await waitFor(() => owner.client.snapshot().peers.find((p) => p.pub === pub)?.online === false, "machine offline");
	await owner.client.send(pub, { type: "chat", body: { text: "while-off", room: false } }, { preview: "while-off" });
	await settle(relay);
	assert.equal(itemsOf(member, "chat").length, 0);

	member.store.updateGroup((state) => ({ ...state, enabled: true }));
	await waitFor(() => itemsOf(member, "chat").length === 1, "delivered after turning on elsewhere");
	member.client.stop();
	second.stop();
});

test("aborting or stopping a join settles it", async () => {
	const relay = new FakeRelay();
	const owner = makeMachine(relay);
	await owner.client.createGroup({ relayUrl: relay.url, token: relay.token, name: "an" });
	const invite = await owner.client.createInvite();
	const first = makeMachine(relay);
	const controller = new AbortController();
	const aborted = first.client.join({ code: invite.code, name: "binh" }, () => undefined, controller.signal);
	await waitFor(() => owner.store.items().some((i) => i.kind === "join"), "request seen");
	controller.abort();
	await assert.rejects(aborted, { name: "AbortError" });
	const second = makeMachine(relay);
	const stopped = second.client.join({ code: invite.code, name: "lan" }, () => undefined);
	const settled = assert.rejects(stopped);
	await settle(relay);
	second.client.stop();
	await settled;
	owner.client.stop();
});
