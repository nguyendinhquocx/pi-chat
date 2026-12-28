import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createTasksFeature } from "../../src/agent/tasks.ts";
import type { TaskRun } from "../../src/agent/task-types.ts";
import { createRoom } from "../../src/ui/index.ts";
import { RoomStore } from "../../src/store/store.ts";
import { FakeRelay } from "../support/fake-relay.ts";
import { itemsOf, joinViaInvite, makeMachine, pubOf, settle, waitFor, type Machine } from "./helpers.ts";

delete process.env.PI_SUBAGENT_TAB_CHILD;

const machines: Machine[] = [];
after(() => {
	for (const m of machines) m.client.stop();
});

class FakeUi {
	notifyCalls: { text: string; level?: string }[] = [];
	status = new Map<string, string | undefined>();
	widgetComponent: any;
	selectResponses: (string | undefined)[] = [];
	inputResponses: (string | undefined)[] = [];
	editorResponses: (string | undefined)[] = [];
	confirmResponses: boolean[] = [];
	selectCalls: { title: string; options: string[] }[] = [];
	theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t };
	notify(text: string, level?: string) { this.notifyCalls.push({ text, level }); }
	setStatus(k: string, v: string | undefined) { this.status.set(k, v); }
	setWidget(_k: string, content: any) {
		if (typeof content === "function") this.widgetComponent = content({ requestRender: () => undefined }, this.theme);
		else this.widgetComponent = undefined;
	}
	renderWidget(width: number): string[] { return this.widgetComponent?.render(width) ?? []; }
	async select(title: string, options: string[]) { this.selectCalls.push({ title, options }); return this.selectResponses.shift(); }
	async confirm() { return this.confirmResponses.shift() ?? false; }
	async input() { return this.inputResponses.shift(); }
	async editor() { return this.editorResponses.shift(); }
	setEditorText() {}
	getEditorText() { return ""; }
	pasteToEditor() {}
}

class FakePi {
	commands = new Map<string, any>();
	handlers = new Map<string, ((e: any, ctx: any) => any)[]>();
	entries: { customType: string; data: any }[] = [];
	on(event: string, handler: (e: any, ctx: any) => any) {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);
		return () => undefined;
	}
	registerCommand(name: string, options: any) { this.commands.set(name, options); }
	registerEntryRenderer() {}
	registerShortcut() {}
	registerFlag() {}
	registerTool() {}
	appendEntry(customType: string, data?: any) { this.entries.push({ customType, data }); }
	sendMessage() {}
	getThinkingLevel = () => "off";
	getActiveTools = () => ["read"];
	setActiveTools() {}
	async fire(event: string, ctx: any) { for (const h of this.handlers.get(event) ?? []) await h({}, ctx); }
	async command(name: string, args: string, ctx: any) {
		const cmd = this.commands.get(name);
		assert.ok(cmd, `command ${name} registered`);
		await cmd.handler(args, ctx);
	}
}

interface UiMachine { pi: FakePi; ui: FakeUi; ctx: any; store: RoomStore; runs: TaskRun[] }

async function setupUi(relay: FakeRelay, runnerText = "xong"): Promise<{ member: Machine; ui: UiMachine }> {
	const owner = makeMachine(relay);
	await owner.client.createGroup({ relayUrl: relay.url, token: relay.token, name: "an" });
	const member = makeMachine(relay);
	machines.push(member);
	await joinViaInvite(relay, owner, member, "binh");
	owner.client.stop();
	const pi = new FakePi();
	const fakeUi = new FakeUi();
	const store = new RoomStore(owner.dir);
	const runs: TaskRun[] = [];
	const factory = (host: any) =>
		createTasksFeature(host, {
			pollMs: 10,
			receiptWaitMs: 400,
			runner: async (run) => {
				runs.push(run);
				return { text: runnerText, complete: true, changed: [], files: [] };
			},
		});
	createRoom(pi as any, { store, connect: relay.connect, features: [factory] });
	const ctx: any = {
		mode: "tui",
		hasUI: true,
		cwd: mkdtempSync(join(tmpdir(), "pi-room-tui-cwd-")),
		model: { provider: "test", id: "model" },
		sessionManager: { getEntries: () => [], getBranch: () => [] },
		ui: fakeUi,
	};
	await pi.fire("session_start", ctx);
	await waitFor(() => fakeUi.status.get("pi-room")?.includes("online"), "online");
	return { member, ui: { pi, ui: fakeUi, ctx, store, runs } };
}

const lastNotify = (ui: FakeUi) => ui.notifyCalls.at(-1)?.text ?? "";

test("/t refuses while delegation is off; the menu switch turns it on", async () => {
	const relay = new FakeRelay();
	const { member, ui } = await setupUi(relay);
	assert.equal(ui.store.group()?.tasks, undefined, "missing = off");
	await ui.pi.command("t", "binh chạy test", ui.ctx);
	assert.match(lastNotify(ui.ui), /đang tắt/);
	await settle(relay);
	assert.equal(itemsOf(member, "task").length, 0);

	ui.ui.selectResponses = ["Giao việc: Tắt", undefined];
	await ui.pi.command("chat", "", ui.ctx);
	assert.equal(ui.store.group()?.tasks, true);
	assert.match(lastNotify(ui.ui), /đã bật/);
});

test("/t sends at once, /t <name> opens the editor, one peer needs no name, /chat task stays chat", async () => {
	const relay = new FakeRelay();
	const { member, ui } = await setupUi(relay);
	ui.store.updateGroup((s) => {
		s.tasks = true;
		return s;
	});

	await ui.pi.command("t", "binh chạy pnpm test", ui.ctx);
	const first = await waitFor(() => itemsOf(member, "task")[0], "task via /t");
	assert.equal(first.data.text, "chạy pnpm test");

	ui.ui.editorResponses = ["việc qua editor"];
	await ui.pi.command("t", "binh", ui.ctx);
	const second = await waitFor(() => itemsOf(member, "task")[1], "task via editor");
	assert.equal(second.data.text, "việc qua editor");

	// With one other machine the name may be left out.
	await ui.pi.command("t", "chạy lại toàn bộ test", ui.ctx);
	const third = await waitFor(() => itemsOf(member, "task")[2], "task without a name");
	assert.equal(third.data.text, "chạy lại toàn bộ test");

	await ui.pi.command("chat", "binh task này xong rồi", ui.ctx);
	const chat = await waitFor(() => itemsOf(member, "chat")[0], "chat");
	assert.equal(chat.data.text, "task này xong rồi");
});

test("task/result cards: /ok needs the number and no extra text; commands survive 60 columns", async () => {
	const relay = new FakeRelay();
	const longReport = "báo cáo đã chạy xong mọi thứ và đây là một dòng rất dài để kiểm tra việc xuống dòng không cắt cụt lệnh ở cuối thẻ";
	const { member, ui } = await setupUi(relay, longReport);
	ui.store.updateGroup((s) => {
		s.tasks = true;
		return s;
	});
	const memberPub = pubOf(member, "an");
	await member.client.send(memberPub, { type: "task", body: { text: "việc từ binh để chạy thử xem sao cho nó dài một chút nữa đi" } }, { preview: "x" });
	const taskItem = await waitFor(() => ui.store.items().find((i) => i.kind === "task"), "task card");
	const n = await waitFor(() => ui.store.cardNumber(taskItem.key), "card number");
	assert.ok(n);

	// Bare /ok must not run a task card.
	await ui.pi.command("ok", "", ui.ctx);
	assert.match(lastNotify(ui.ui), new RegExp(`/ok ${n}`));
	assert.equal(ui.runs.length, 0);

	// /ok with extra text does nothing.
	await ui.pi.command("ok", `${n} làm luôn đi`, ui.ctx);
	assert.match(lastNotify(ui.ui), /không kèm chữ/);
	assert.equal(ui.runs.length, 0);

	// Widget wraps task card lines at 60 columns without losing the commands.
	for (const width of [60, 120]) {
		const lines = ui.ui.renderWidget(width);
		for (const line of lines) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
		assert.ok(lines.join("\n").includes(`/ok ${n} làm`), lines.join("\n"));
	}

	await ui.pi.command("ok", String(n), ui.ctx);
	await waitFor(() => ui.runs.length === 1, "runner called");
	const resultItem = await waitFor(() => ui.store.items().find((i) => i.kind === "out_result"), "result card");
	const rn = ui.store.cardNumber(resultItem.key)!;
	for (const width of [60, 120]) {
		const lines = ui.ui.renderWidget(width);
		for (const line of lines) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
		assert.ok(lines.join("\n").includes(`/ok ${rn} gửi`), lines.join("\n"));
	}

	await ui.pi.command("ok", `${rn} gửi luôn`, ui.ctx);
	assert.match(lastNotify(ui.ui), /không kèm chữ/);
	assert.equal(itemsOf(member, "task_result").length, 0);

	await ui.pi.command("ok", String(rn), ui.ctx);
	const got = await waitFor(() => itemsOf(member, "task_result")[0], "result at binh");
	assert.match(got.data.text, /báo cáo đã chạy xong/);

	// The old card number now points at the result card.
	ui.ui.notifyCalls = [];
	await ui.pi.command("ok", String(n), ui.ctx);
	assert.match(lastNotify(ui.ui), new RegExp(`xem thẻ ${rn}`));
});

test("the footer line is on by default and the menu switches it off and on", async () => {
	const relay = new FakeRelay();
	const { ui } = await setupUi(relay);
	await ui.pi.command("chat", "", ui.ctx);
	assert.ok(ui.ui.status.get("pi-room"), "shown by default");
	ui.ui.selectResponses = ["Chân trang: Bật", undefined];
	await ui.pi.command("chat", "", ui.ctx);
	assert.equal(ui.ui.status.get("pi-room"), undefined);
	ui.ui.selectResponses = ["Chân trang: Tắt", undefined];
	await ui.pi.command("chat", "", ui.ctx);
	assert.ok(ui.ui.status.get("pi-room"));
});
