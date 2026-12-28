import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createRoom } from "../../src/ui/index.ts";
import { MESSAGES } from "../../src/i18n/index.ts";
import { entryLines, statusLineFor } from "../../src/ui/render.ts";
import { RoomStore } from "../../src/store/store.ts";
import { readRelay } from "../../src/ui/prefs.ts";
import type { RoomSnapshot } from "../../src/interfaces.ts";
import { FakeRelay } from "../support/fake-relay.ts";
import { itemsOf, joinViaInvite, makeMachine, pubOf, settle, tmpStoreDir, waitFor, type Machine } from "./helpers.ts";

// This test process itself runs as a sub-agent child; simulate a normal Pi start.
delete process.env.PI_SUBAGENT_TAB_CHILD;

const PROBLEM_TEXT: Record<string, string> = MESSAGES.vi.problem;

class FakeUi {
	notifyCalls: { text: string; level?: string }[] = [];
	status = new Map<string, string | undefined>();
	widgetFactory: any;
	widgetLines: string[] | undefined;
	selectResponses: (string | undefined)[] = [];
	inputResponses: (string | undefined)[] = [];
	editorResponses: (string | undefined)[] = [];
	confirmResponses: boolean[] = [];
	selectCalls: { title: string; options: string[] }[] = [];
	theme = {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};

	notify(text: string, level?: string) {
		this.notifyCalls.push({ text, level });
	}
	setStatus(key: string, text: string | undefined) {
		this.status.set(key, text);
	}
	setWidget(key: string, content: any) {
		if (typeof content === "function") {
			this.widgetFactory = content;
			const tui = { requestRender: () => undefined };
			this.widgetComponent = content(tui, this.theme);
		} else {
			this.widgetFactory = undefined;
			this.widgetComponent = undefined;
			this.widgetLines = content;
		}
	}
	widgetComponent: any;
	renderWidget(width: number): string[] {
		if (this.widgetComponent) return this.widgetComponent.render(width);
		return this.widgetLines ?? [];
	}
	inputTitles: string[] = [];
	async select(title: string, options: string[]) {
		this.selectCalls.push({ title, options });
		return this.selectResponses.shift();
	}
	async confirm() {
		return this.confirmResponses.shift() ?? false;
	}
	async input(title?: string) {
		this.inputTitles.push(title ?? "");
		return this.inputResponses.shift();
	}
	async editor() {
		return this.editorResponses.shift();
	}
	setEditorText() {}
	getEditorText() {
		return "";
	}
	pasteToEditor() {}
}

class FakePi {
	commands = new Map<string, any>();
	handlers = new Map<string, ((event: any, ctx: any) => any)[]>();
	entryRenderers = new Map<string, any>();
	entries: { customType: string; data: any }[] = [];
	sentMessages: any[] = [];

	on(event: string, handler: (e: any, ctx: any) => any) {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);
		return () => undefined;
	}
	registerCommand(name: string, options: any) {
		this.commands.set(name, options);
	}
	registerEntryRenderer(name: string, renderer: any) {
		this.entryRenderers.set(name, renderer);
	}
	registerShortcut() {}
	registerFlag() {}
	registerTool() {}
	appendEntry(customType: string, data?: any) {
		this.entries.push({ customType, data });
	}
	sendMessage(message: any) {
		this.sentMessages.push(message);
	}
	async fire(event: string, ctx: any) {
		for (const handler of this.handlers.get(event) ?? []) await handler({}, ctx);
	}
	async command(name: string, args: string, ctx: any) {
		const cmd = this.commands.get(name);
		assert.ok(cmd, `command ${name} registered`);
		await cmd.handler(args, ctx);
	}
}

const fakeCtx = (ui: FakeUi, mode = "tui"): any => ({
	mode,
	hasUI: true,
	cwd: ".",
	ui,
	sessionManager: { getEntries: () => [] },
});

interface UiMachine {
	pi: FakePi;
	ui: FakeUi;
	ctx: any;
	store: RoomStore;
	dir: string;
}

/** A UI window for `owner` (already grouped by a throwaway client that is then stopped). */
async function uiFor(relay: FakeRelay, owner: Machine): Promise<UiMachine> {
	const pi = new FakePi();
	const ui = new FakeUi();
	const store = new RoomStore(owner.dir);
	createRoom(pi as any, { store, connect: relay.connect });
	const ctx = fakeCtx(ui);
	return { pi, ui, ctx, store, dir: owner.dir };
}

async function setupUiPair(relay: FakeRelay) {
	const owner = makeMachine(relay);
	await owner.client.createGroup({ relayUrl: relay.url, token: relay.token, name: "an" });
	const member = makeMachine(relay);
	await joinViaInvite(relay, owner, member, "binh");
	owner.client.stop();
	const uiMachine = await uiFor(relay, owner);
	await uiMachine.pi.fire("session_start", uiMachine.ctx);
	await waitFor(() => uiMachine.ui.status.get("pi-room")?.includes("online"), "ui status online");
	return { owner, member, uiMachine };
}

const baseSnapshot = (over: Partial<RoomSnapshot>): RoomSnapshot =>
	({
		connection: "online",
		active: true,
		name: "an",
		isOwner: true,
		peers: [],
		approvals: { ask: "auto", answer: "auto", file: "auto" },
		elsewhere: 0,
		...over,
	}) as RoomSnapshot;

test("status lines: every row of the spec table fits 60 columns", () => {
	const peer = (name: string, online: boolean, self = false) => ({
		pub: name.padEnd(43, "x"),
		name,
		online,
		owner: false,
		self,
		fingerprint: "0123abcd",
	});
	const cases: [string, string][] = [
		[statusLineFor(baseSnapshot({ connection: "connecting" }), 0)!, "đang nối lại"],
		[statusLineFor(baseSnapshot({ connection: "off" }), 0)!, "chat · tắt"],
		[statusLineFor(baseSnapshot({ connection: "blocked", blockedReason: "removed" }), 0)!, "không còn trong nhóm"],
		[statusLineFor(baseSnapshot({ connection: "blocked", blockedReason: "log_mismatch" }), 0)!, "không khớp"],
		[statusLineFor(baseSnapshot({ peers: [peer("binh", true), peer("lan", false)] }), 2)!, "1 online · 2 chờ · auto"],
		[statusLineFor(baseSnapshot({ active: false, elsewhere: 3 }), 0)!, "3 mới"],
		[statusLineFor(baseSnapshot({ approvals: { ask: "confirm", answer: "confirm", file: "confirm" } }), 0)!, "duyệt"],
		[statusLineFor(baseSnapshot({ approvals: { ask: "auto", answer: "confirm", file: "auto" } }), 0)!, "riêng"],
		[statusLineFor(baseSnapshot({}), 0, { star: true })!, "chat*"],
	];
	for (const [line, needle] of cases) {
		assert.ok(line.includes(needle), `${line} should include ${needle}`);
		assert.ok(visibleWidth(statusLineFor(baseSnapshot({ connection: "blocked", blockedReason: "log_mismatch" }), 9, { width: 60 })!) <= 60);
	}
	assert.equal(statusLineFor(baseSnapshot({ connection: "none" }), 0), undefined);
});

test("problem phrases match the spec table wording", () => {
	const expected: Record<string, string> = {
		clock: "Đồng hồ máy lệch, tin bị chặn. Chỉnh giờ rồi nhờ gửi lại.",
		off: "Chat đang tắt. Gõ /chat on để nhận và gửi.",
		waiting_network: "Chờ mạng. Sẽ tự gửi khi nối lại.",
		mailbox_full: "Hộp thư của người nhận đầy. Đợi họ mở Pi.",
		invite_format: "Mã thiếu hoặc thừa ký tự. Dán lại nguyên mã.",
		invite_expired: "Mã không còn dùng được. Nhờ chủ nhóm tạo mã mới.",
		owner_offline: "Máy mời đang không mở Pi. Nhờ họ mở rồi thử lại.",
		join_rejected: "Chủ nhóm chưa cho vào. Hỏi họ rồi xin mã mới.",
		removed: "Máy này không còn trong nhóm. Nhờ chủ nhóm mời lại.",
		log_mismatch: "Danh sách thành viên không khớp, đã dừng gửi nhận.",
		relay_quota: "Relay hết hạn mức hôm nay, thử lại sau.",
		card_done_elsewhere: "Đã xử ở cửa sổ khác.",
		possibly_undone: "Có thể chưa xong. Kiểm lại hoặc gửi lại.",
		inbox_full: "Inbox đầy, dọn bớt rồi mở lại.",
	};
	for (const [key, text] of Object.entries(expected)) assert.equal(PROBLEM_TEXT[key], text, key);
});

test("entry lines fit 60 and 80 columns, long bodies collapse unless expanded", () => {
	const long = "dòng này rất dài ".repeat(30) + "\n" + "thêm một dòng nữa ".repeat(20);
	const entry = { direction: "in" as const, title: `binh · 21:04`, body: long, ts: Date.now() };
	for (const width of [60, 80]) {
		for (const line of entryLines(entry, false, width)) assert.ok(visibleWidth(line) <= width, `collapsed ${width}: ${line}`);
		for (const line of entryLines(entry, true, width)) assert.ok(visibleWidth(line) <= width, `expanded ${width}: ${line}`);
	}
	const collapsed = entryLines(entry, false, 60).join("\n");
	assert.ok(collapsed.includes("Ctrl+O để xem hết"));
	assert.ok(entryLines(entry, true, 60).join("\n").length > collapsed.length);
});

test("silent outside TUI and in sub-agent children", async () => {
	const relay = new FakeRelay();
	const pi = new FakePi();
	const ui = new FakeUi();
	const store = new RoomStore(tmpStoreDir());
	createRoom(pi as any, { store, connect: relay.connect });
	const rpcCtx = fakeCtx(ui, "rpc");
	await pi.fire("session_start", rpcCtx);
	await pi.command("chat", "", rpcCtx);
	assert.equal(ui.notifyCalls.length, 0);
	assert.equal(ui.selectCalls.length, 0);

	const childPi = new FakePi();
	const previous = process.env.PI_SUBAGENT_TAB_CHILD;
	process.env.PI_SUBAGENT_TAB_CHILD = "1";
	try {
		createRoom(childPi as any, { store, connect: relay.connect });
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_TAB_CHILD;
		else process.env.PI_SUBAGENT_TAB_CHILD = previous;
	}
	assert.equal(childPi.commands.size, 0);
	assert.equal(childPi.handlers.size, 0);
});

test("not in a group: /chat reminder exactly once", async () => {
	const pi = new FakePi();
	const ui = new FakeUi();
	const store = new RoomStore(tmpStoreDir());
	createRoom(pi as any, { store, connect: (() => { throw new Error("no socket in this test"); }) as any });
	const ctx = fakeCtx(ui);
	await pi.fire("session_start", ctx);
	await pi.fire("session_start", ctx);
	const reminders = ui.notifyCalls.filter((c) => c.text.includes("/chat"));
	assert.equal(reminders.length, 1);
});

test("/chat autocomplete shows online/offline; /chat sends without touching the model context", async () => {
	const relay = new FakeRelay();
	const { member, uiMachine } = await setupUiPair(relay);
	const third = makeMachine(relay);
	// third joins via a throwaway owner client on the same store dir
	const ownerHelper = makeMachine(relay, uiMachine.dir);
	await ownerHelper.client.start();
	await joinViaInvite(relay, ownerHelper, third, "lan");
	ownerHelper.client.stop();
	third.client.stop();
	await settle(relay);

	const completions = uiMachine.pi.commands.get("chat").getArgumentCompletions("b");
	assert.ok(completions.some((c: any) => c.value === "binh" && c.description === "online"), JSON.stringify(completions));
	assert.ok(uiMachine.pi.commands.get("chat").getArgumentCompletions("").some((c: any) => c.value === "all"));
	assert.ok(uiMachine.pi.commands.get("chat").getArgumentCompletions("o").some((c: any) => c.value === "off"), "switch words complete");
	const words = uiMachine.pi.commands.get("chat").getArgumentCompletions("").map((c: any) => c.value);
	assert.ok(words.includes("all") && !words.includes("on") && !words.includes("auto") && words.includes("duyet"), words.join(","));
	assert.equal(uiMachine.pi.commands.get("c"), uiMachine.pi.commands.get("chat"), "/c is the same command");
	assert.equal(uiMachine.pi.commands.get("chat").getArgumentCompletions("Xin"), null, "a message is never completed");
	assert.ok(
		uiMachine.pi.commands.get("chat").getArgumentCompletions("l").some((c: any) => c.value === "lan" && c.description === "offline"),
	);

	await uiMachine.pi.command("chat", "binh chào qua lệnh tắt", uiMachine.ctx);
	const item = await waitFor(() => itemsOf(member, "chat")[0], "/chat at member");
	assert.equal(item.data.text, "chào qua lệnh tắt");
	assert.ok(uiMachine.pi.entries.some((e) => e.customType === "pi-room" && e.data.direction === "out" && String(e.data.title).includes("bạn → binh")));
	assert.equal(uiMachine.pi.sentMessages.length, 0, "chat never enters the model context");
});

test("/chat menu: Nhắn tin flow sends through select + editor", async () => {
	const relay = new FakeRelay();
	const { member, uiMachine } = await setupUiPair(relay);
	uiMachine.ui.selectResponses = ["Nhắn tin", "binh · online"];
	uiMachine.ui.editorResponses = ["nhắn qua menu kìa"];
	await uiMachine.pi.command("chat", "", uiMachine.ctx);
	const item = await waitFor(() => itemsOf(member, "chat")[0], "menu chat at member");
	assert.equal(item.data.text, "nhắn qua menu kìa");
});

test("incoming ask without an agent feature gets the unsupported answer and a card meanwhile", async () => {
	const relay = new FakeRelay();
	const { member, uiMachine } = await setupUiPair(relay);
	const ownerPub = pubOf(member, "an");
	await member.client.send(ownerPub, { type: "ask", body: { question: "route login đổi chưa?" } }, { preview: "route login đổi chưa?" });
	const answer = await waitFor(() => itemsOf(member, "answer")[0], "unsupported answer", 12_000);
	assert.equal(answer.data.ok, false);
	assert.equal(answer.data.text, "máy này chưa hỗ trợ agent");
	const askItem = uiMachine.store.items().find((i) => i.kind === "ask");
	assert.ok(askItem);
	assert.equal(uiMachine.store.outcome(askItem.key), "answered");
	for (const width of [60, 80]) {
		for (const line of uiMachine.ui.renderWidget(width)) assert.ok(visibleWidth(line) <= width, `widget ${width}`);
	}
});

test("/ok approves a join card; approving again says it was handled elsewhere", async () => {
	const relay = new FakeRelay();
	const { uiMachine } = await setupUiPair(relay);
	const joiner = makeMachine(relay);
	const ownerHelperInvite = await (async () => {
		const helper = makeMachine(relay, uiMachine.dir);
		await helper.client.start();
		const invite = await helper.client.createInvite();
		helper.client.stop();
		return invite;
	})();
	const joined = joiner.client.join({ code: ownerHelperInvite.code, name: "cuong" }, () => undefined);
	const joinItem = await waitFor(() => uiMachine.store.items().find((i) => i.kind === "join" && i.data.name === "cuong"), "join card");
	const n = uiMachine.store.cardNumber(joinItem.key);
	assert.ok(n);
	// Widget shows the card, fitting narrow widths.
	for (const width of [60, 80]) {
		const lines = uiMachine.ui.renderWidget(width);
		assert.ok(lines.some((l) => l.includes(`[${n}]`) && l.includes("muốn vào nhóm")), lines.join("\n"));
		for (const line of lines) assert.ok(visibleWidth(line) <= width, `widget ${width}: ${line}`);
	}
	await uiMachine.pi.command("ok", String(n), uiMachine.ctx);
	await joined;
	await waitFor(() => joiner.client.snapshot().peers.some((p) => p.name === "an"), "joiner in group");

	uiMachine.ui.notifyCalls = [];
	await uiMachine.pi.command("ok", String(n), uiMachine.ctx);
	assert.ok(uiMachine.ui.notifyCalls.some((c) => c.text === PROBLEM_TEXT.card_done_elsewhere), JSON.stringify(uiMachine.ui.notifyCalls));
});

test("/no rejects a join; /ok with no number approves the single pending card", async () => {
	const relay = new FakeRelay();
	const { uiMachine } = await setupUiPair(relay);

	const makeInvite = async () => {
		const helper = makeMachine(relay, uiMachine.dir);
		await helper.client.start();
		const invite = await helper.client.createInvite();
		helper.client.stop();
		return invite;
	};

	// Reject "dung".
	const dung = makeMachine(relay);
	const dungInvite = await makeInvite();
	const dungJoined = dung.client.join({ code: dungInvite.code, name: "dung" }, () => undefined);
	const dungJoinedExpect = assert.rejects(dungJoined);
	const dungItem = await waitFor(() => uiMachine.store.items().find((i) => i.kind === "join" && i.data.name === "dung"), "dung join");
	const dungCard = uiMachine.store.cardNumber(dungItem.key)!;
	await uiMachine.pi.command("no", String(dungCard), uiMachine.ctx);
	await dungJoinedExpect;

	// Approve "em" with bare /ok.
	const em = makeMachine(relay);
	const emInvite = await makeInvite();
	const emJoined = em.client.join({ code: emInvite.code, name: "em" }, () => undefined);
	await waitFor(() => uiMachine.store.items().some((i) => i.kind === "join" && i.data.name === "em" && uiMachine.store.outcome(i.key) === undefined), "em join");
	await uiMachine.pi.command("ok", "", uiMachine.ctx);
	await emJoined;
});

test("/chat off stops the socket and says so; /chat on receives what waited", async () => {
	const relay = new FakeRelay();
	const { member, uiMachine } = await setupUiPair(relay);
	await uiMachine.pi.command("chat", "off", uiMachine.ctx);
	assert.equal(uiMachine.ui.status.get("pi-room"), "chat · tắt");
	assert.ok(uiMachine.ui.notifyCalls.some((c) => c.text === PROBLEM_TEXT.off));

	const memberPub = pubOf(member, "an");
	await member.client.send(memberPub, { type: "chat", body: { text: "lúc bạn tắt", room: false } }, { preview: "lúc bạn tắt" });
	assert.equal(itemsOf({ store: uiMachine.store } as any, "chat").length, 0);

	await uiMachine.pi.command("chat", "on", uiMachine.ctx);
	const item = await waitFor(() => uiMachine.store.items().find((i) => i.kind === "chat"), "chat after on");
	assert.equal(item.data.text, "lúc bạn tắt");
});

test("/chat duyet and /chat auto switch all three approvals and the status word", async () => {
	const relay = new FakeRelay();
	const { uiMachine } = await setupUiPair(relay);
	await uiMachine.pi.command("chat", "duyet", uiMachine.ctx);
	assert.deepEqual(uiMachine.store.group()?.approvals, { ask: "confirm", answer: "confirm", file: "confirm" });
	assert.ok(uiMachine.ui.status.get("pi-room")?.includes("duyệt"), uiMachine.ui.status.get("pi-room"));
	await uiMachine.pi.command("chat", "auto", uiMachine.ctx);
	assert.ok(uiMachine.ui.status.get("pi-room")?.includes("auto"));
});

test("while away: one summary entry instead of a burst of chat entries", async () => {
	const relay = new FakeRelay();
	const { member, uiMachine } = await setupUiPair(relay);
	await uiMachine.pi.fire("session_shutdown", uiMachine.ctx);
	const memberPub = pubOf(member, "an");
	for (const text of ["một", "hai", "ba"]) {
		await member.client.send(memberPub, { type: "chat", body: { text, room: false } }, { preview: text });
	}
	const entriesBefore = uiMachine.pi.entries.length;
	await uiMachine.pi.fire("session_start", uiMachine.ctx);
	const summary = await waitFor(
		() => uiMachine.pi.entries.find((e) => String(e.data?.title ?? "").startsWith("Lúc vắng")),
		"away summary entry",
		12_000,
	);
	assert.ok(String(summary.data.body).includes("3 tin từ binh"), JSON.stringify(summary.data));
	const newEntries = uiMachine.pi.entries.slice(entriesBefore);
	assert.equal(newEntries.filter((e) => e.data?.direction === "in").length, 0);
});

test("/chat menu: empty lists and Esc come back to the menu, only a sent message closes it", async () => {
	const relay = new FakeRelay();
	const { uiMachine } = await setupUiPair(relay);
	const { ui } = uiMachine;
	// empty list -> back with a note; recipient list Esc -> back; editor Esc -> recipients again.
	ui.selectResponses = ["Yêu cầu đang chờ", "Nhắn tin", "binh · online", undefined, undefined];
	ui.editorResponses = [undefined];
	await uiMachine.pi.command("chat", "", uiMachine.ctx);
	const titles = ui.selectCalls.map((c) => c.title);
	assert.equal(ui.selectResponses.length, 0);
	assert.ok(titles[1]!.includes("Không có yêu cầu đang chờ"), titles[1]);
	assert.equal(titles.filter((t) => t === "Nhắn tin cho ai?").length, 2);
	assert.ok(titles.at(-1)!.startsWith("Nhóm ·"), "ends on the root menu");

	ui.selectCalls.length = 0;
	ui.selectResponses = ["Nhắn tin", "binh · online", "Thành viên"];
	ui.editorResponses = ["xong là đóng"];
	await uiMachine.pi.command("chat", "", uiMachine.ctx);
	assert.deepEqual(ui.selectResponses, ["Thành viên"], "nothing asked after sending");
});

test("Mời người copies the code and stays", async () => {
	const relay = new FakeRelay();
	const owner = makeMachine(relay);
	await owner.client.createGroup({ relayUrl: relay.url, token: relay.token, name: "an" });
	owner.client.stop();
	const pi = new FakePi();
	const ui = new FakeUi();
	const store = new RoomStore(owner.dir);
	const copied: string[] = [];
	createRoom(pi as any, { store, connect: relay.connect, copy: async (text) => void copied.push(text) });
	const ctx = fakeCtx(ui);
	await pi.fire("session_start", ctx);
	await waitFor(() => ui.status.get("pi-room")?.includes("online"), "online");
	ui.selectResponses = ["Mời người", "Copy mã", "Quay lại"];
	await pi.command("chat", "", ctx);
	assert.equal(copied.length, 1);
	assert.ok(copied[0]!.startsWith("pir1:"), copied[0]);
	assert.ok(ui.selectCalls.some((c) => c.title.includes("đã copy")));
	await pi.fire("session_shutdown", ctx);
});

test("create group: typed name is normalised, errors re-ask the same field, relay is remembered", async () => {
	const relay = new FakeRelay();
	const pi = new FakePi();
	const ui = new FakeUi();
	const store = new RoomStore(tmpStoreDir());
	createRoom(pi as any, { store, connect: relay.connect });
	const ctx = fakeCtx(ui);
	ui.selectResponses = ["Tạo nhóm"];
	ui.inputResponses = [relay.url, "token-sai", "???", "Quốc Nguyễn", relay.token, ""];
	await pi.command("chat", "", ctx);
	await waitFor(() => store.group(), "group created");
	assert.equal(ui.inputResponses.length, 0);
	assert.ok(ui.inputTitles.some((t) => t.includes("không dùng được") && t.includes("Tên máy")), ui.inputTitles.join(" | "));
	assert.ok(ui.inputTitles.some((t) => t.includes("Token tạo nhóm sai")), ui.inputTitles.join(" | "));
	assert.equal(ui.inputTitles.filter((t) => t.includes("Địa chỉ relay")).length, 1, "address asked once");
	assert.deepEqual(readRelay(store.root), { relayUrl: relay.url, token: relay.token });
	await pi.fire("session_shutdown", ctx);
});

test("/chat <tin> goes to the only other machine; a pasted image is sent as a file with the rest as message", async () => {
	const relay = new FakeRelay();
	const owner = makeMachine(relay);
	await owner.client.createGroup({ relayUrl: relay.url, token: relay.token, name: "an" });
	const member = makeMachine(relay);
	await joinViaInvite(relay, owner, member, "binh");
	owner.client.stop();
	const pi = new FakePi();
	const ui = new FakeUi();
	const store = new RoomStore(owner.dir);
	const shared: { to: string; path: string; note?: string }[] = [];
	const spy = () => ({
		share: async (peer: { name: string }, path: string, note?: string) => (shared.push({ to: peer.name, path, note }), true),
	});
	createRoom(pi as any, { store, connect: relay.connect, features: [spy] });
	const ctx = fakeCtx(ui);
	await pi.fire("session_start", ctx);
	await waitFor(() => ui.status.get("pi-room")?.includes("online"), "online");
	await pi.command("chat", "Xin chào bạn", ctx);
	const item = await waitFor(() => itemsOf(member, "chat")[0], "quick chat");
	assert.equal(item.data.text, "Xin chào bạn");
	assert.equal(ui.selectCalls.length, 0, "one member: nothing to ask");
	const notPasted = "xem https://x.test/pi-clipboard-0f8fad5b-d9cb-469f-a165-70867728950e.png";
	await pi.command("chat", notPasted, ctx);
	await waitFor(() => itemsOf(member, "chat").some((i) => i.data.text === notPasted), "a link stays text");
	assert.equal(shared.length, 0);
	const image = join(tmpdir(), "pi-clipboard-0f8fad5b-d9cb-469f-a165-70867728950e.png");
	writeFileSync(image, "png");
	await pi.command("chat", `xem cái này ${image}`, ctx);
	assert.deepEqual(shared, [{ to: "binh", path: image, note: "xem cái này" }]);
	rmSync(image, { force: true });
	await pi.fire("session_shutdown", ctx);
});

test("folders the agent may read: home by default, add and remove in the menu", async () => {
	const relay = new FakeRelay();
	const { uiMachine } = await setupUiPair(relay);
	const { ui, store } = uiMachine;
	const extra = tmpStoreDir();
	ui.selectResponses = ["Thư mục agent được đọc: 1", "+ Thêm thư mục"];
	ui.inputResponses = [extra];
	await uiMachine.pi.command("chat", "", uiMachine.ctx);
	assert.equal(store.group()!.readRoots!.length, 2);
	ui.selectResponses = ["Thư mục agent được đọc: 2", store.group()!.readRoots![1]];
	ui.confirmResponses = [true];
	await uiMachine.pi.command("chat", "", uiMachine.ctx);
	assert.equal(store.group()!.readRoots!.length, 1);
});
