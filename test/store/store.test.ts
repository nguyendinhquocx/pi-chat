import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { randomId } from "../../src/protocol/encoding.ts";
import { createRecord, readRecord } from "../../src/store/fs.ts";
import { type GroupState, type Item, itemKey, type OutRecord, RoomStore } from "../../src/store/store.ts";

const worker = fileURLToPath(new URL("../support/store-worker.ts", import.meta.url));
const NODE_ARGS = ["--experimental-strip-types", "--no-warnings", worker];
const roots: string[] = [];
const fresh = () => {
	const root = mkdtempSync(join(tmpdir(), "pi-room-store-"));
	roots.push(root);
	return { root, store: new RoomStore(root) };
};
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const run = async (root: string, job: string, tag = "a", startAt = 0) =>
	(await promisify(execFile)(process.execPath, [...NODE_ARGS, root, job, tag, String(startAt)])).stdout;
const together = (root: string, job: string, count = 4) => {
	const startAt = Date.now() + 600;
	return Promise.all(Array.from({ length: count }, (_, i) => run(root, job, `p${i}`, startAt)));
};

const item = (over: Partial<Item> = {}): Item => {
	const mid = randomId(16);
	return { key: itemKey("", mid), kind: "chat", from: "", name: "binh", mid, seq: 1, ts: 1, receivedAt: Date.now(), queued: false, expiresAt: Date.now() + 60_000, data: {}, ...over };
};
const group = (): GroupState => ({
	relayUrl: "wss://r", groupId: "g", ownerPub: "o", salt: "s", name: "quoc", enabled: true,
	approvals: { ask: "auto", answer: "auto", file: "auto" }, invites: [], log: [],
});
const out = (over: Partial<OutRecord> = {}): OutRecord => ({
	mid: randomId(16), to: "peer", toName: "binh", type: "chat", preview: "hi", sealed: "x", createdAt: Date.now(), ...over,
});

test("a record is created once and never partially", () => {
	const { root } = fresh();
	const path = join(root, "deep", "r.json");
	assert.equal(createRecord(path, { n: 1 }), true);
	assert.equal(createRecord(path, { n: 2 }), false);
	assert.deepEqual(readRecord(path), { n: 1 });
	assert.deepEqual(readdirSync(join(root, "deep")), ["r.json"]);
});

test("duplicates and replays are recognised", () => {
	const { store } = fresh();
	const first = item();
	assert.equal(store.addItem(first), true);
	assert.equal(store.addItem({ ...first, data: { other: true } }), false);
	assert.deepEqual(store.item(first.key)?.data, {});
});

test("claims: once-steps are never repeated, redo-steps only after the holder is gone", async () => {
	const { root, store } = fresh();
	assert.equal(store.claim("a", "send"), 1);
	assert.equal(store.claim("a", "send"), 0);
	assert.equal(store.claim("a", "inject"), 1);

	assert.equal(await run(root, "claim-run"), "1"); // that process has now exited
	assert.equal(store.claimOf("job", "run")?.live, false);
	const ticket = store.claim("job", "run");
	assert.equal(ticket, 2);
	assert.equal(store.claim("job", "run"), 0);
	store.release("job", "run", ticket);
	assert.equal(store.claim("job", "run"), 3);
	store.release("job", "run", ticket); // a late cleanup must not free the newer claim
	assert.equal(store.claim("job", "run"), 0);

	const dead = fresh();
	await run(dead.root, "claim");
	assert.equal(dead.store.claim("k0", "send"), 0, "a send claimed by a dead window stays claimed");
});

test("four processes: one identity, one winner per claim, unique card numbers, no lost group change", async () => {
	const { root, store } = fresh();
	const identities = await together(root, "identity");
	assert.equal(new Set(identities).size, 1);

	const wins = (await together(root, "claim")).flatMap((output) => JSON.parse(output) as number[]);
	assert.equal(wins.length, 30);
	assert.equal(new Set(wins).size, 30);

	store.addItem(item({ key: itemKey("", "shared"), mid: "shared" }));
	await together(root, "cards");
	const numbers = store.pendingCards().map((card) => card.card);
	assert.equal(numbers.length, 101);
	assert.equal(new Set(numbers).size, 101);
	assert.equal(readdirSync(join(root, "cards")).length, 101);
	assert.equal(store.cardItem(numbers[0]!)?.key, store.pendingCards()[0]!.item.key);

	assert.equal(store.createGroup(group()), true);
	assert.equal(store.createGroup(group()), false);
	await together(root, "group");
	assert.equal(store.group()?.invites.length, 40);
	store.leaveGroup();
	assert.equal(store.group(), undefined);
});

test("a process killed while writing leaves no broken record", async () => {
	const { root, store } = fresh();
	for (let round = 0; round < 3; round++) {
		const child = spawn(process.execPath, [...NODE_ARGS, root, "spam", `r${round}`, "0"]);
		await new Promise((resolve) => child.stdout.once("data", resolve));
		await new Promise((resolve) => setTimeout(resolve, 20 + round * 13));
		const exited = new Promise((resolve) => child.once("exit", resolve));
		child.kill("SIGKILL");
		await exited;
	}
	const names = readdirSync(join(root, "mail")).filter((name) => name.endsWith(".json"));
	assert.ok(names.length > 3);
	for (const name of names) JSON.parse(readFileSync(join(root, "mail", name), "utf8"));
	assert.equal(store.items().length, names.length);
});

test("names from other machines cannot leave their directory", () => {
	const { store } = fresh();
	for (const bad of ["..\\..\\x", "../x", "a/b", "a..b", "C:x", ""]) {
		assert.throws(() => store.addItem(item({ key: bad })), /unsafe/, bad);
		assert.throws(() => store.outStatus(bad), /unsafe/, bad);
	}
	assert.throws(() => store.inboxDir(".."), /unsafe/);
});

test("leaving is not undone by a window that read the group earlier", () => {
	const { root, store } = fresh();
	store.createGroup(group());
	const other = new RoomStore(root);
	let leftDuringUpdate = false;
	const result = store.updateGroup((state) => {
		if (!leftDuringUpdate) {
			leftDuringUpdate = true;
			other.leaveGroup();
		}
		return { ...state, name: "back" };
	});
	assert.equal(result, undefined);
	assert.equal(store.group(), undefined);
	assert.equal(store.createGroup(group()), true);
	assert.equal(store.group()?.name, "quoc");
});

test("outbox status and one-time answers", () => {
	const { store } = fresh();
	const record = out({ type: "ask" });
	store.addOut(record);
	assert.equal(store.outStatus(record.mid).state, "waiting");
	assert.equal(store.unsent().length, 1);
	store.markStored(record.mid, 1, Date.now() + 1000);
	assert.equal(store.outStatus(record.mid).state, "stored");
	assert.equal(store.outStatus(record.mid, Date.now() + 2000).state, "unconfirmed");
	assert.equal(store.unsent().length, 0);
	assert.equal(store.claimAnswer(record.mid, "someone-else"), false);
	assert.equal(store.claimAnswer(record.mid, "peer"), true);
	assert.equal(store.claimAnswer(record.mid, "peer"), false);
	assert.equal(store.claimAnswer("unknown", "peer"), false);
	assert.equal(store.markDelivered(record.mid), true);
	assert.equal(store.markDelivered(record.mid), false);
	assert.equal(store.outStatus(record.mid).state, "delivered");
});

test("prune keeps everything still waiting and never reuses card numbers", () => {
	const { store } = fresh();
	const old = Date.now() - 9 * 86_400_000;
	const done = item({ receivedAt: old });
	const waiting = item({ receivedAt: old });
	const expired = item({ receivedAt: old, expiresAt: Date.now() - 1 });
	const recent = item();
	const unfinished = item({ receivedAt: old });
	for (const entry of [done, waiting, expired, recent, unfinished]) store.addItem(entry);
	const doneCard = store.ensureCard(done.key);
	const waitingCard = store.ensureCard(waiting.key);
	const expiredCard = store.ensureCard(expired.key);
	store.claim(done.key, "send");
	store.close(done.key, "approved");
	const sent = out({ createdAt: old });
	const pending = out({ createdAt: old });
	store.addOut(sent);
	store.addOut(pending);
	store.markStored(sent.mid, 1, Date.now() - 1);
	store.prune();
	assert.equal(store.item(done.key), undefined);
	assert.ok(store.item(unfinished.key), "no card and not closed: kept until it expires");
	assert.ok(store.item(waiting.key));
	assert.equal(store.outcome(expired.key), "expired");
	assert.ok(store.item(recent.key));
	assert.deepEqual(store.pendingCards().map((card) => card.card), [waitingCard]);
	assert.equal(store.cardItem(doneCard), undefined);
	assert.ok(store.cardItem(expiredCard), "the highest card stays so its number is not handed out again");
	assert.equal(store.ensureCard(recent.key), expiredCard + 1);
	assert.equal(store.outRecord(sent.mid), undefined);
	assert.ok(store.outRecord(pending.mid));
});
