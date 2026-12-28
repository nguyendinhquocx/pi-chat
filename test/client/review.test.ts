/** Regressions found by the independent reviews of 2026-12-28. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoomClient } from "../../src/client/index.ts";
import { RoomStore } from "../../src/store/store.ts";
import { FakeRelay } from "../support/fake-relay.ts";
import { joinViaInvite, type Machine, makeMachine, tmpStoreDir } from "./helpers.ts";

test("the owner holds a join request while deciding", async () => {
	const relay = new FakeRelay();
	const sent: string[] = [];
	const owner = makeMachine(relay, tmpStoreDir(), {
		connect: (url) => {
			const socket = relay.connect(url);
			const send = socket.send.bind(socket);
			socket.send = (data) => {
				sent.push(data);
				send(data);
			};
			return socket;
		},
	});
	await owner.client.createGroup({ relayUrl: relay.url, token: relay.token, name: "an" });
	const dir = tmpStoreDir();
	const store = new RoomStore(dir);
	const member = { client: createRoomClient({ store, connect: relay.connect }), store, dir } as Machine;
	await joinViaInvite(relay, owner, member, "binh");
	const types = sent.filter((data) => data.startsWith("{")).map((data) => JSON.parse(data).t);
	assert.ok(types.includes("join_hold"), "join_hold sent");
	assert.ok(types.indexOf("join_hold") < types.indexOf("member_append"));
	owner.client.stop();
	member.client.stop();
});

test("the same first answer can finish after a restart, a second one cannot", async () => {
	const store = new RoomStore(tmpStoreDir());
	const record = { mid: "q".repeat(22), to: "p".repeat(43), type: "ask" as const, createdAt: Date.now() };
	store.addOut(record as never);
	assert.equal(store.claimAnswer(record.mid, record.to, "first"), true);
	assert.equal(store.claimAnswer(record.mid, record.to, "first"), true);
	assert.equal(store.claimAnswer(record.mid, record.to, "second"), false);
	assert.equal(store.claimAnswer(record.mid, "x".repeat(43), "first"), false);
});

test("places are exclusive, expire with the window, and one invite adds one join", () => {
	const dir = tmpStoreDir();
	const a = new RoomStore(dir);
	const b = new RoomStore(dir);
	assert.equal(a.takeSlot("auto", 2, 1000, 5_000), true);
	assert.equal(b.takeSlot("auto", 2, 1000, 5_000), true);
	assert.equal(a.takeSlot("auto", 2, 1000, 5_000), false);
	assert.equal(b.takeSlot("auto", 2, 1000, 6_500), true);
	assert.equal(a.reserveInvite("invite1", "one"), true);
	assert.equal(b.reserveInvite("invite1", "one"), true);
	assert.equal(b.reserveInvite("invite1", "two"), false);
});

test("one exclusive record decides between cancel and commit", () => {
	const dir = tmpStoreDir();
	const a = new RoomStore(dir);
	const b = new RoomStore(dir);
	assert.ok(a.claim("item", "commit") > 0);
	assert.equal(b.claim("item", "commit"), 0);
});
