import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanMessage } from "../../src/protocol/messages.ts";
import { RoomStore } from "../../src/store/store.ts";
import { tmpStoreDir } from "../client/helpers.ts";

const id = "a".repeat(22);

test("task messages are checked and carry no free text in a status", () => {
	assert.deepEqual(cleanMessage("task", { text: "run the tests", extra: 1 }), { type: "task", body: { text: "run the tests" } });
	assert.equal(cleanMessage("task", { text: "  " }), null);
	assert.equal(cleanMessage("task", { text: "x".repeat(17 * 1024) }), null);
	assert.deepEqual(cleanMessage("task_state", { of: id, state: "started", text: "leak" }), { type: "task_state", body: { of: id, state: "started" } });
	assert.equal(cleanMessage("task_state", { of: id, state: "whatever" }), null);
	const result = { of: id, complete: true, text: "ok", changed: ["a.ts"], files: ["log.txt"] };
	assert.deepEqual(cleanMessage("task_result", result), { type: "task_result", body: result });
	assert.equal(cleanMessage("task_result", { ...result, files: Array(6).fill("a") }), null);
	assert.equal(cleanMessage("task_result", { ...result, changed: [1] }), null);
});

test("a task moves once: of two windows only one wins, and it never runs again", () => {
	const dir = tmpStoreDir();
	const [a, b] = [new RoomStore(dir), new RoomStore(dir)];
	assert.equal(a.taskState("k.1").phase, "pending");
	assert.equal(a.moveTask("k.1", ["pending"], { phase: "running", pid: process.pid, announce: "started" }), true);
	assert.equal(b.moveTask("k.1", ["pending"], { phase: "running", pid: process.pid }), false);
	// A cancel that comes later still applies to the running task.
	assert.equal(b.moveTask("k.1", ["pending", "running", "review"], { phase: "closed", announce: "stopped" }), true);
	assert.equal(a.moveTask("k.1", ["running"], { phase: "review", announce: "done" }), false);
	assert.equal(a.moveTask("k.1", ["pending"], { phase: "running" }), false);
	assert.deepEqual(a.taskMoves("k.1").map((move) => move.announce), ["started", "stopped"]);
});

test("one task at a time; a dead holder frees the slot", () => {
	const store = new RoomStore(tmpStoreDir());
	const ticket = store.takeRunSlot("k.1");
	assert.ok(ticket > 0);
	assert.equal(store.takeRunSlot("k.2"), 0);
	assert.equal(store.runHolder(), "k.1");
	store.freeRunSlot(ticket);
	assert.equal(store.runHolder(), undefined);
	assert.ok(store.takeRunSlot("k.2", 2 ** 22 - 1) > 0);
	assert.equal(store.runHolder(), undefined);
	assert.ok(store.takeRunSlot("k.3") > 0);
});

test("news about a sent task only moves it forward and ends it once", () => {
	const store = new RoomStore(tmpStoreDir());
	assert.equal(store.advanceSent(id, 3), true);
	assert.equal(store.advanceSent(id, 2), false);
	assert.equal(store.cancelSent(id), true);
	assert.equal(store.advanceSent(id, 4, { text: "report" }), true);
	assert.equal(store.advanceSent(id, 4, { code: "stopped" }), false);
	assert.deepEqual(store.sentState(id), { rank: 4, data: { text: "report" }, cancelled: true });
});

test("a result is written once", () => {
	const store = new RoomStore(tmpStoreDir());
	const result = { text: "a", complete: true, changed: [], files: [] };
	assert.equal(store.saveResult("k.1", result), true);
	assert.equal(store.saveResult("k.1", { ...result, text: "b" }), false);
	assert.equal(store.result("k.1")?.text, "a");
	assert.equal(store.partSent("k.1", 0), false);
	store.markPart("k.1", 0);
	assert.equal(store.partSent("k.1", 0), true);
});
