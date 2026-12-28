import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
	rmdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import type { RoomHost, RoomUi } from "../../src/interfaces.ts";
import { randomId } from "../../src/protocol/encoding.ts";
import { LIMITS } from "../../src/protocol/limits.ts";
import { itemKey, type Item } from "../../src/store/store.ts";
import {
	InboxFullError,
	SensitiveFileError,
	createFilesFeature,
	downloadFile,
	sanitizeFileName,
	sendFile,
	sweepPartFiles, fileStamp } from "../../src/files/index.ts";
import { FakeRelay } from "../support/fake-relay.ts";
import { itemsOf, pubOf, settle, setupPair, waitFor, type Machine } from "../client/helpers.ts";

// This test process itself runs as a sub-agent child in the harness.
delete process.env.PI_SUBAGENT_TAB_CHILD;

class FakeUi implements RoomUi {
	notifyCalls: { text: string; level?: string }[] = [];
	entries: { direction: string; title: string; body?: string; ts: number }[] = [];
	liveLines = new Map<string, string | undefined>();
	selectResponses: (string | undefined)[] = [];
	inputResponses: (string | undefined)[] = [];
	editorResponses: (string | undefined)[] = [];
	confirmResponses: boolean[] = [];
	notify(text: string, level?: string) {
		this.notifyCalls.push({ text, level });
	}
	entry(entry: { direction: "in" | "out" | "note"; title: string; body?: string; ts: number }) {
		this.entries.push(entry);
	}
	live(id: string, line: string | undefined) {
		this.liveLines.set(id, line);
	}
	refresh() {}
	async select() {
		return this.selectResponses.shift();
	}
	async input() {
		return this.inputResponses.shift();
	}
	async editor() {
		return this.editorResponses.shift();
	}
	async confirm() {
		return this.confirmResponses.shift() ?? false;
	}
}

function makeHost(machine: Machine) {
	const ui = new FakeUi();
	const host: RoomHost = {
		pi: {} as RoomHost["pi"],
		client: machine.client,
		store: machine.store,
		ui,
		context: () => undefined,
	};
	const feature = createFilesFeature(host);
	return { host, ui, feature };
}

const srcDir = (): string => mkdtempSync(join(tmpdir(), "pi-room-files-src-"));
const writeSrc = (name: string, content: string | Buffer): string => {
	const path = join(srcRoot, name);
	writeFileSync(path, content);
	return path;
};
const shaOfFile = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const waitFileItem = (machine: Machine, name?: string, from = 0): Promise<Item> =>
	waitFor(
		() => itemsOf(machine, "file").filter((i) => (name === undefined || i.data?.name === name))[from],
		`file item ${name ?? ""}`,
	);

let srcRoot = srcDir();

test("sanitizeFileName: traversal, reserved names, colons, ANSI, all dots, length", () => {
	const cases: [string, string][] = [
		["..\\..\\evil.txt", "evil.txt"],
		["../../etc/passwd", "passwd"],
		["a:b", "ab"],
		["a:b:c.txt", "abc.txt"],
		["\u001b[31mred\u001b[0m.txt", "red.txt"],
		["...", "file"],
		["   ", "file"],
		["", "file"],
		["name. ", "name"],
		["hợp lệ.txt", "hợp lệ.txt"],
	];
	for (const [raw, expected] of cases) assert.equal(sanitizeFileName(raw), expected, JSON.stringify(raw));
	for (const reserved of ["CON.txt", "COM1.tar.gz", "con", "LPT9.bin", "aux.txt"]) {
		const got = sanitizeFileName(reserved);
		const firstStem = got.split(".")[0]!.toUpperCase();
		assert.ok(!["CON", "PRN", "AUX", "NUL", "COM1", "LPT9"].includes(firstStem), `${reserved} -> ${got}`);
		assert.ok(got.length <= 120);
	}
	const long = sanitizeFileName(`${"a".repeat(200)}.txt`);
	assert.ok(long.length <= 120, long);
	assert.ok(long.endsWith(".txt"), long);
});

test("10MB file: correct sha256 even when the receiver is offline while sending", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const sender = makeHost(owner);
	const receiver = makeHost(member);
	const buf = Buffer.alloc(10 * 1024 * 1024);
	for (let i = 0; i < buf.length; i++) buf[i] = i % 251;
	const path = writeSrc("big.bin", buf);

	member.client.stop();
	await settle(relay);
	const res = await sendFile(sender.host, pubOf(owner, "binh"), path);
	assert.equal(res.size, buf.length);

	member.client.start();
	await waitFor(() => member.client.snapshot().connection === "online", "member back online");
	const item = await waitFileItem(member, "big.bin");
	await receiver.feature.onItem?.(item);
	const inbox = member.store.inboxDir("an");
	const dest = join(inbox, "big.bin");
	assert.ok(existsSync(dest), "file in inbox");
	assert.equal(shaOfFile(dest), res.sha256);
	assert.equal(shaOfFile(dest), shaOfFile(path));
	await waitFor(() => (owner.store.outStatus(res.mid).state === "delivered" ? true : undefined), "sender delivered receipt");
	owner.client.stop();
	member.client.stop();
});

test("hostile names in the file mail never escape the inbox", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const sender = makeHost(owner);
	const receiver = makeHost(member);
	const senderPub = pubOf(member, "an");
	const memberPub = pubOf(owner, "binh");
	const names = [
		"..\\..\\evil.txt",
		"CON.txt",
		"COM1.tar.gz",
		"a:b",
		"\u001b[31m\u001b[41mX.txt",
		"...",
		"....//....//y.txt",
	];
	for (const [index, rawName] of names.entries()) {
		const path = writeSrc(`payload-${index}.txt`, `noi dung ${index}`);
		const res = await sendFile(sender.host, memberPub, path);
		const outItem = owner.store.items().find((i) => i.mid === res.mid)!;
		assert.ok(outItem, "out_file item");
		const mid = randomId(16);
		const item: Item = {
			key: itemKey(senderPub, mid),
			kind: "file",
			from: senderPub,
			name: "an",
			mid,
			seq: 1000 + index,
			ts: Date.now(),
			receivedAt: Date.now(),
			queued: false,
			expiresAt: Date.now() + LIMITS.mailTtlMs,
			data: { ...outItem.data, name: rawName },
		};
		member.store.addItem(item);
		const dest = await downloadFile(receiver.host, item);
		const inboxReal = realpathSync(member.store.inboxDir("an"));
		assert.ok(realpathSync(dest).startsWith(`${inboxReal}${sep}`), `${rawName} -> ${dest} escapes ${inboxReal}`);
		assert.equal(sanitizeFileName(rawName).length <= 120, true);
		assert.equal(readFileSync(dest, "utf8"), `noi dung ${index}`);
		// Traversal targets must not exist outside the inbox.
		assert.ok(!existsSync(join(member.dir, "evil.txt")));
		assert.ok(!existsSync(join(member.store.root, "evil.txt")));
	}
	owner.client.stop();
	member.client.stop();
});

test("same name twice: second download does not overwrite the first", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const sender = makeHost(owner);
	const receiver = makeHost(member);
	const memberPub = pubOf(owner, "binh");
	const path = writeSrc("dup.txt", "ban mot");
	await sendFile(sender.host, memberPub, path);
	const item1 = await waitFileItem(member, "dup.txt", 0);
	await receiver.feature.onItem?.(item1);
	writeSrc("dup.txt", "ban hai dai hon");
	await sendFile(sender.host, memberPub, path);
	const item2 = await waitFileItem(member, "dup.txt", 1);
	await receiver.feature.onItem?.(item2);
	const inbox = member.store.inboxDir("an");
	assert.equal(readFileSync(join(inbox, "dup.txt"), "utf8"), "ban mot");
	const names = readdirSync(inbox).sort();
	assert.equal(names.length, 2, names.join(","));
	assert.ok(names.some((n) => n !== "dup.txt" && n.includes("dup") && n.endsWith(".txt")), names.join(","));
	const second = names.find((n) => n !== "dup.txt")!;
	assert.equal(readFileSync(join(inbox, second), "utf8"), "ban hai dai hon");
	for (const n of names) assert.ok(n.length <= 120);
	owner.client.stop();
	member.client.stop();
});

test("sensitive files: agent hard-refused, human needs a second confirmation (symlink + junction)", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const sender = makeHost(owner);
	const memberPub = pubOf(owner, "binh");

	const secretReal = writeSrc("secret.pem", "khong duoc gui");
	await assert.rejects(sendFile(sender.host, memberPub, secretReal, { origin: "agent" }), /nhạy cảm/);
	await assert.rejects(sendFile(sender.host, memberPub, secretReal), SensitiveFileError);
	const okRes = await sendFile(sender.host, memberPub, secretReal, { confirmSensitive: true });
	assert.ok(okRes.mid);
	await settle(relay);
	assert.equal(itemsOf(member, "file").length, 1);

	// Through a symlink: realpath lands on the .pem file.
	let symlinked = false;
	const linkPath = join(srcRoot, "link.pem");
	try {
		symlinkSync(secretReal, linkPath);
		symlinked = true;
	} catch {
		/* Windows may refuse file symlinks without developer mode */
	}
	if (symlinked) {
		await assert.rejects(sendFile(sender.host, memberPub, linkPath, { origin: "agent" }), /nhạy cảm/);
		await assert.rejects(sendFile(sender.host, memberPub, linkPath), SensitiveFileError);
	}

	// Through a junction into a dir holding a credential-named file (test temp only).
	const realDir = mkdtempSync(join(tmpdir(), "pi-room-junction-real-"));
	writeFileSync(join(realDir, "my-credential-note.txt"), "bi mat");
	const junctionPath = join(srcRoot, "jdir");
	symlinkSync(realDir, junctionPath, "junction");
	try {
		await assert.rejects(
			sendFile(sender.host, memberPub, join(junctionPath, "my-credential-note.txt"), { origin: "agent" }),
			/nhạy cảm/,
		);
	} finally {
		rmdirSync(junctionPath);
		rmSync(realDir, { recursive: true, force: true });
	}
	owner.client.stop();
	member.client.stop();
});

test("dying mid-download: temp cleaned, claim released, retry downloads correctly; dead-pid sweep", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const sender = makeHost(owner);
	const receiver = makeHost(member);
	const memberPub = pubOf(owner, "binh");
	const content = Buffer.alloc(700_000, 7);
	const path = writeSrc("resume.bin", content);
	await sendFile(sender.host, memberPub, path);
	const item = await waitFileItem(member, "resume.bin");

	const originalGet = member.client.blobs.get.bind(member.client.blobs);
	let tripped = false;
	(member.client.blobs as any).get = async (blobId: string, n: number) => {
		if (n === 1 && !tripped) {
			tripped = true;
			throw new Error("mạng đứt");
		}
		return originalGet(blobId, n);
	};
	await assert.rejects(downloadFile(receiver.host, item), /mạng đứt/);
	(member.client.blobs as any).get = originalGet;

	const inbox = member.store.inboxDir("an");
	assert.ok(!readdirSync(inbox).some((n) => n.startsWith(".part-")), "no temp left");
	assert.equal(member.store.claimOf(item.key, "download")?.live, false, "claim released");
	assert.equal(member.store.outcome(item.key), undefined, "card still pending");

	// Startup sweep removes only dead-pid part files.
	writeFileSync(join(inbox, ".part-999999999-dead"), "x");
	writeFileSync(join(inbox, `.part-${process.pid}-keep`), "x");
	sweepPartFiles(member.store.root);
	assert.ok(!existsSync(join(inbox, ".part-999999999-dead")));
	assert.ok(existsSync(join(inbox, `.part-${process.pid}-keep`)));
	rmSync(join(inbox, `.part-${process.pid}-keep`), { force: true });

	const dest = await downloadFile(receiver.host, item);
	assert.equal(shaOfFile(dest), shaOfFile(path));
	owner.client.stop();
	member.client.stop();
});

test("swapped or missing chunks are detected and no receipt is sent", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const sender = makeHost(owner);
	const receiver = makeHost(member);
	const memberPub = pubOf(owner, "binh");
	const path = writeSrc("order.bin", Buffer.alloc(700_000, 3));
	const res = await sendFile(sender.host, memberPub, path);
	const item = await waitFileItem(member, "order.bin");

	const originalGet = member.client.blobs.get.bind(member.client.blobs);
	(member.client.blobs as any).get = async (blobId: string, n: number) =>
		n === 0 ? originalGet(blobId, 1) : originalGet(blobId, n);
	await assert.rejects(downloadFile(receiver.host, item));
	(member.client.blobs as any).get = async (blobId: string, n: number) => {
		if (n === 1) throw new Error("blob_unknown");
		return originalGet(blobId, n);
	};
	await assert.rejects(downloadFile(receiver.host, item), /blob_unknown/);
	(member.client.blobs as any).get = originalGet;

	const inbox = member.store.inboxDir("an");
	assert.ok(!existsSync(join(inbox, "order.bin")), "no dest file from bad chunks");
	assert.notEqual(owner.store.outStatus(res.mid).state, "delivered", "no receipt yet");
	assert.equal(member.store.outcome(item.key), undefined);

	const dest = await downloadFile(receiver.host, item);
	assert.equal(shaOfFile(dest), shaOfFile(path));
	owner.client.stop();
	member.client.stop();
});

test("inbox full: download refused, card and mail kept, retry works after cleanup", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const sender = makeHost(owner);
	const receiver = makeHost(member);
	const memberPub = pubOf(owner, "binh");
	const inbox = member.store.inboxDir("an");
	mkdirSync(inbox, { recursive: true });
	const filler = join(inbox, "day-100mb.bin");
	writeFileSync(filler, "");
	truncateSync(filler, LIMITS.inboxSenderBytes + 1);

	const path = writeSrc("small.txt", "vua");
	const res = await sendFile(sender.host, memberPub, path);
	const item = await waitFileItem(member, "small.txt");
	await assert.rejects(downloadFile(receiver.host, item), InboxFullError);
	assert.equal(member.store.outcome(item.key), undefined, "card remains");
	assert.notEqual(owner.store.outStatus(res.mid).state, "delivered");
	assert.ok(!existsSync(join(inbox, "small.txt")));

	rmSync(filler, { force: true });
	const dest = await downloadFile(receiver.host, item);
	assert.equal(readFileSync(dest, "utf8"), "vua");
	owner.client.stop();
	member.client.stop();
});

test("confirm mode: nothing downloads until /ok; /no closes without downloading", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const sender = makeHost(owner);
	const receiver = makeHost(member);
	const memberPub = pubOf(owner, "binh");
	member.client.setApproval("file", "confirm");

	const path = writeSrc("ask-first.txt", "cho toi duyet");
	await sendFile(sender.host, memberPub, path);
	const item = await waitFileItem(member, "ask-first.txt");
	await receiver.feature.onItem?.(item);
	await new Promise((r) => setTimeout(r, 200));
	assert.ok(!existsSync(join(member.store.inboxDir("an"), "ask-first.txt")), "not downloaded before /ok");
	assert.ok(member.store.pendingCards().some((c) => c.item.key === item.key), "card pending");

	const handler = receiver.feature.cards!.find((c) => c.kinds.includes("file"))!;
	const number = member.store.cardNumber(item.key)!;
	const msg = await handler.approve({ number, item });
	assert.ok(msg?.includes("ask-first.txt"), msg);
	assert.equal(readFileSync(join(member.store.inboxDir("an"), "ask-first.txt"), "utf8"), "cho toi duyet");

	// Deny path.
	const path2 = writeSrc("deny-me.txt", "khong");
	await sendFile(sender.host, memberPub, path2);
	const item2 = await waitFileItem(member, "deny-me.txt");
	await receiver.feature.onItem?.(item2);
	const denyMsg = await handler.deny({ number: member.store.cardNumber(item2.key)!, item: item2 });
	assert.ok(denyMsg?.includes("hủy"));
	assert.equal(member.store.outcome(item2.key), "denied");
	assert.ok(!existsSync(join(member.store.inboxDir("an"), "deny-me.txt")));
	owner.client.stop();
	member.client.stop();
});

test("menu Gửi file: pick peer, quoted path, confirm, progress cleared, one result entry", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const sender = makeHost(owner);
	const memberPub = pubOf(owner, "binh");
	const menu = sender.feature.menu!.find((m) => m.label.startsWith("Gửi file"))!;
	assert.equal(menu.order, 20);
	assert.ok(menu.visible());

	const path = writeSrc("qua-menu.txt", "xin chao");
	sender.ui.selectResponses = ["binh · online"];
	sender.ui.inputResponses = [`"${path}"`, "xem giúp"];
	await menu.run();
	const item = await waitFileItem(member, "qua-menu.txt");
	assert.ok(item.data.blobId);
	assert.ok(sender.ui.entries.some((e) => e.direction === "out" && e.title.includes("đã gửi file qua-menu.txt") && e.body === `xem giúp\n${realpathSync(path)}`), JSON.stringify(sender.ui.entries));
	assert.equal(sender.ui.liveLines.get("file-send"), undefined, "progress line cleared");
	assert.ok(pubOf(owner, "binh") === memberPub);

	// Sensitive via menu: first warning confirm = No stops it.
	const sensitive = writeSrc("credential-menu.txt", "bi mat");
	const before = itemsOf(member, "file").length;
	sender.ui.selectResponses = ["binh · online"];
	sender.ui.inputResponses = [sensitive];
	sender.ui.confirmResponses = [false];
	await menu.run();
	await settle(relay);
	assert.equal(itemsOf(member, "file").length, before, "stopped at sensitive warning");

	// Sensitive via menu with both confirms = sent.
	sender.ui.selectResponses = ["binh · online"];
	sender.ui.inputResponses = [sensitive, ""];
	sender.ui.confirmResponses = [true];
	await menu.run();
	await waitFileItem(member, "credential-menu.txt");
	owner.client.stop();
	member.client.stop();
});

test("agent out_file card: approve claims send then sends; deny closes; sensitive refused", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const sender = makeHost(owner);
	const memberPub = pubOf(owner, "binh");
	const ownPub = owner.client.snapshot().peers.find((p) => p.self)!.pub;
	const handler = sender.feature.cards!.find((c) => c.kinds.includes("out_file"))!;

	const makeOutItem = async (path: string): Promise<{ item: Item; number: number }> => {
		const mid = randomId(16);
		const item: Item = {
			key: itemKey("", mid), // the key the agent tool uses
			kind: "out_file",
			from: ownPub,
			name: "an",
			mid,
			seq: 0,
			ts: Date.now(),
			receivedAt: Date.now(),
			queued: false,
			expiresAt: Date.now() + LIMITS.mailTtlMs,
			data: { to: memberPub, ...(await fileStamp(path)) },
		};
		owner.store.addItem(item);
		return { item, number: owner.store.ensureCard(item.key) };
	};

	const good = writeSrc("agent.txt", "agent gui");
	const a = await makeOutItem(good);
	const msg = await handler.approve({ number: a.number, item: a.item });
	assert.ok(msg?.includes("agent.txt"), msg);
	assert.equal(owner.store.outcome(a.item.key), "sent");
	assert.equal(owner.store.pendingCards().length, 0, "approving an agent's card must not leave a second card behind");
	assert.equal(itemsOf(owner, "out_file").filter((i) => owner.store.cardNumber(i.key) !== undefined).length, 1); // the other one is the send history
	await waitFileItem(member, "agent.txt");

	const changed = writeSrc("doi.txt", "ban da duyet");
	const stale = await makeOutItem(changed);
	writeFileSync(changed, "ban bi doi");
	await assert.rejects(async () => handler.approve({ number: stale.number, item: stale.item }), /đã đổi sau khi bạn duyệt/);
	assert.equal(owner.store.outcome(stale.item.key), "failed");

	const b = await makeOutItem(writeSrc("agent-deny.txt", "khong gui"));
	await handler.deny({ number: b.number, item: b.item });
	assert.equal(owner.store.outcome(b.item.key), "denied");
	await settle(relay);
	assert.equal(itemsOf(member, "file").filter((i) => i.data.name === "agent-deny.txt").length, 0);

	const secret = writeSrc("agent-secret.pem", "bi mat");
	const c = await makeOutItem(secret);
	await assert.rejects(handler.approve({ number: c.number, item: c.item }), /nhạy cảm/);
	assert.equal(owner.store.outcome(c.item.key), "failed");
	assert.equal(itemsOf(member, "file").filter((i) => i.data.name === "agent-secret.pem").length, 0);
	owner.client.stop();
	member.client.stop();
});

test("/no while running cancels both a send and a download", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const sender = makeHost(owner);
	const receiver = makeHost(member);
	const memberPub = pubOf(owner, "binh");
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const path = writeSrc("slow.bin", Buffer.alloc(700_000, 5));

	// Cancel a send in flight via the out_file card.
	const origPut = owner.client.blobs.put.bind(owner.client.blobs);
	let putting = false;
	(owner.client.blobs as any).put = async (...args: Parameters<typeof origPut>) => {
		putting = true;
		await sleep(90);
		return origPut(...args);
	};
	const sending = sendFile(sender.host, memberPub, path);
	const sendRejected = assert.rejects(sending, /Đã hủy/);
	await waitFor(() => (putting ? true : undefined), "upload started");
	const outItem = itemsOf(owner, "out_file").at(-1)!;
	const outHandler = sender.feature.cards!.find((c) => c.kinds.includes("out_file"))!;
	await outHandler.deny({ number: owner.store.cardNumber(outItem.key)!, item: outItem });
	await sendRejected;
	(owner.client.blobs as any).put = origPut;
	assert.equal(owner.store.outcome(outItem.key), "denied");
	assert.equal(itemsOf(member, "file").filter((i) => i.data.name === "slow.bin").length, 0);

	// Cancel a download in flight via the file card.
	await sendFile(sender.host, memberPub, path);
	const item = await waitFileItem(member, "slow.bin");
	const origGet = member.client.blobs.get.bind(member.client.blobs);
	let getting = false;
	(member.client.blobs as any).get = async (...args: Parameters<typeof origGet>) => {
		getting = true;
		await sleep(90);
		return origGet(...args);
	};
	const downloading = downloadFile(receiver.host, item);
	const downloadRejected = assert.rejects(downloading, /Đã hủy/);
	await waitFor(() => (getting ? true : undefined), "download started");
	const fileHandler = receiver.feature.cards!.find((c) => c.kinds.includes("file"))!;
	await fileHandler.deny({ number: member.store.cardNumber(item.key)!, item });
	await downloadRejected;
	(member.client.blobs as any).get = origGet;
	assert.equal(member.store.outcome(item.key), "denied");
	const inbox = member.store.inboxDir("an");
	assert.ok(!existsSync(join(inbox, "slow.bin")));
	assert.ok(!readdirSync(inbox).some((n) => n.startsWith(".part-")));
	owner.client.stop();
	member.client.stop();
});

test("every send uses a fresh blob id and file key, even for the same file", async () => {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	const sender = makeHost(owner);
	const memberPub = pubOf(owner, "binh");
	const path = writeSrc("again.txt", "gui lai");
	const r1 = await sendFile(sender.host, memberPub, path);
	const r2 = await sendFile(sender.host, memberPub, path);
	assert.notEqual(r1.blobId, r2.blobId);
	const d1 = owner.store.items().find((i) => i.mid === r1.mid)!.data;
	const d2 = owner.store.items().find((i) => i.mid === r2.mid)!.data;
	assert.notEqual(d1.blobId, d2.blobId);
	assert.notEqual(d1.key, d2.key);
	owner.client.stop();
	member.client.stop();
});
