import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { createTasksFeature } from "../../src/agent/tasks.ts";
import { isPrivateForAttach } from "../../src/agent/shared-read.ts";
import type { TaskOutcome, TaskRun } from "../../src/agent/task-types.ts";
import type { Feature, RoomEntry, RoomHost } from "../../src/interfaces.ts";
import { loadCrypto } from "../../src/protocol/crypto.ts";
import { itemsOf, type Machine, setupPair, settle, waitFor } from "../client/helpers.ts";
import { FakeRelay } from "../support/fake-relay.ts";

const CANARY = "CANARY-TASK-SECRET-42";
const temps: string[] = [];
const temp = () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-room-tasks-"));
	temps.push(dir);
	return dir;
};
const machines: Machine[] = [];
afterEach(() => {
	for (const machine of machines.splice(0)) machine.client.stop();
});

type RunnerFn = (run: TaskRun) => Promise<TaskOutcome>;
const done = (text = `báo cáo ${CANARY}`): TaskOutcome => ({ text, complete: true, changed: ["a.txt"], files: [] });

interface TaskAgent {
	feature: Feature;
	machine: Machine;
	entries: RoomEntry[];
	sent: { message: any; options: any }[];
	runs: TaskRun[];
	setRunner(fn: RunnerFn): void;
	card(kind: string): Promise<{ number: number; item: any }>;
	approve(number: number, text?: string, opts?: { cwd?: string }): Promise<string | undefined>;
	deny(number: number): Promise<string | undefined>;
	describe(number: number): string[];
	detail(number: number): string;
	revise(number: number, feedback: string): Promise<string | undefined>;
	setTasks(on: boolean): void;
}

function taskAgent(machine: Machine, sweepMs = 1_000_000): TaskAgent {
	const cwd = temp();
	mkdirSync(join(cwd, "proj"), { recursive: true });
	let runnerFn: RunnerFn = async () => done();
	const entries: RoomEntry[] = [];
	const sent: TaskAgent["sent"] = [];
	const runs: TaskRun[] = [];
	const ctx: any = {
		cwd: join(cwd, "proj"),
		model: { provider: "test", id: "model" },
		modelRegistry: {},
		sessionManager: { getBranch: () => [] },
	};
	const host: RoomHost = {
		client: machine.client,
		store: machine.store,
		context: () => ctx,
		pi: {
			on: () => () => undefined,
			registerTool: () => undefined,
			sendMessage: (message: any, options: any) => sent.push({ message, options }),
			getThinkingLevel: () => "off",
			getActiveTools: () => ["read"],
			setActiveTools: () => undefined,
		} as any,
		ui: {
			notify: () => undefined,
			entry: (entry) => entries.push(entry),
			live: () => undefined,
			refresh: () => undefined,
			select: async () => undefined,
			input: async () => undefined,
			editor: async () => undefined,
			confirm: async () => false,
		},
	};
	const feature = createTasksFeature(host, {
		runner: async (run) => {
			runs.push(run);
			return runnerFn(run);
		},
		pollMs: 10,
		receiptWaitMs: 600,
		sweepMs,
	});
	machine.client.subscribe((event) => {
		if (event.type === "item") void feature.onItem?.(event.item);
	});
	const handler = (number: number) => {
		const item = machine.store.cardItem(number)!;
		return { item, handler: feature.cards!.find((c) => c.kinds.includes(item.kind))! };
	};
	return {
		feature,
		machine,
		entries,
		sent,
		runs,
		setRunner: (fn) => {
			runnerFn = fn;
		},
		card: async (kind) => waitFor(() => machine.store.pendingCards().find((c) => c.item.kind === kind), `${kind} card`).then((c) => ({ number: c.card, item: c.item })),
		approve: (number, text, opts) => handler(number).handler.approve({ number, item: handler(number).item }, text, opts),
		deny: (number) => handler(number).handler.deny({ number, item: handler(number).item }),
		describe: (number) => handler(number).handler.describe({ number, item: handler(number).item }),
		detail: (number) => handler(number).handler.detail!({ number, item: handler(number).item }).join("\n"),
		revise: (number, feedback) => handler(number).handler.revise!({ number, item: handler(number).item }, feedback),
		setTasks: (on) => {
			machine.store.updateGroup((s) => {
				s.tasks = on;
				return s;
			});
		},
	};
}

async function pair(tasksOn = true, sweepMs?: number) {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	machines.push(owner, member);
	const an = taskAgent(owner, sweepMs);
	const binh = taskAgent(member, sweepMs);
	if (tasksOn) {
		an.setTasks(true);
		binh.setTasks(true);
	}
	return { relay, an, binh };
}

const outTaskOf = (a: TaskAgent) => a.machine.store.items().find((i) => i.kind === "out_task")!;

test("happy path: /t-style send, answer card, result withheld until the second /ok, canary never leaks early", async () => {
	const { relay, an, binh } = await pair();
	const sent = await an.feature.tasks!.sendHuman("binh", "chạy test và báo cáo");
	assert.match(sent.text, /Đã gửi/);
	const task = await binh.card("task");
	assert.match(binh.describe(task.number).join("\n"), /VIỆC từ an/);
	assert.match(binh.describe(task.number).join("\n"), /chạy lệnh và sửa file/);

	// /ok with extra text does nothing on a task card.
	assert.match((await binh.approve(task.number, "làm đi"))!, /không kèm chữ/);
	assert.equal(binh.runs.length, 0);

	await binh.approve(task.number);
	const result = await binh.card("out_result");
	assert.equal(binh.runs.length, 1);
	await settle(relay);
	// The asker heard started/done, but no report text or file names yet.
	assert.equal(itemsOf(an.machine, "task_result").length, 0);
	assert.ok(!an.entries.some((e) => String(e.body ?? "").includes(CANARY)), "canary must not reach the asker before approval");
	assert.equal(an.machine.store.sentState(outTaskOf(an).mid).rank, 3);

	// Approving twice more does not run the job again.
	await binh.approve(task.number).catch(() => undefined);
	assert.equal(binh.runs.length, 1);

	const desc = binh.detail(result.number);
	assert.match(desc, /KẾT QUẢ/);
	assert.match(desc, /a\.txt/);
	await settle(relay);
	assert.equal(itemsOf(an.machine, "task_result").length, 0, "extra text on the result card sends nothing");

	await binh.approve(result.number);
	const incoming = await an.card("task_result");
	assert.equal(incoming.item.data.text.includes(CANARY), true);
	await an.approve(incoming.number);
	assert.match(an.sent[0]!.message.content, new RegExp(CANARY));
	assert.equal(an.machine.store.sentState(outTaskOf(an).mid).rank, 4);
});

test("an agent-created task always needs /ok on the sending machine; tool returns at once", async () => {
	const { relay, an, binh } = await pair();
	const msg = await an.feature.tasks!.createFromAgent("binh", "giao việc từ agent");
	assert.match(msg, /chờ chủ máy duyệt/);
	const card = await an.card("out_task");
	await settle(relay);
	assert.equal(itemsOf(binh.machine, "task").length, 0, "nothing sent before /ok");
	await an.deny(card.number);
	await settle(relay);
	assert.equal(itemsOf(binh.machine, "task").length, 0);

	await an.feature.tasks!.createFromAgent("binh", "việc thứ hai");
	const card2 = await an.card("out_task");
	await an.approve(card2.number);
	await binh.card("task");
	assert.equal(itemsOf(binh.machine, "task").length, 1);
});

test("refused reaches the asker as a fixed code", async () => {
	const { an, binh } = await pair();
	await an.feature.tasks!.sendHuman("binh", "việc bị từ chối");
	const task = await binh.card("task");
	await binh.deny(task.number);
	await waitFor(() => an.machine.store.sentState(outTaskOf(an).mid).rank === 4, "refused rank");
	assert.equal(an.machine.store.sentState(outTaskOf(an).mid).data.code, "refused");
});

test("busy: a fourth unfinished task from one machine gets no card and code busy", async () => {
	const { relay, an, binh } = await pair();
	for (const text of ["v1", "v2", "v3", "v4"]) await an.feature.tasks!.sendHuman("binh", text);
	await settle(relay);
	await waitFor(() => binh.machine.store.items().filter((i) => i.kind === "task").length === 4, "four tasks");
	const tasks = binh.machine.store.items().filter((i) => i.kind === "task");
	assert.equal(tasks.filter((i) => binh.machine.store.cardNumber(i.key) !== undefined).length, 3);
	const fourth = tasks[3]!;
	assert.equal(binh.machine.store.taskState(fourth.key).phase, "closed");
	const sends = an.machine.store.items().filter((i) => i.kind === "out_task");
	await waitFor(() => sends.some((i) => an.machine.store.sentState(i.mid).data?.code === "busy"), "busy code");
});

test("disabled: switch off refuses /t, the tool path, and incoming tasks (no card, code disabled)", async () => {
	const { relay, an, binh } = await pair(false);
	assert.match((await an.feature.tasks!.sendHuman("binh", "chạy gì đó")).text, /đang tắt/);
	assert.match(await an.feature.tasks!.createFromAgent("binh", "chạy gì đó"), /đang tắt/);
	await settle(relay);
	assert.equal(itemsOf(binh.machine, "task").length, 0);

	// A raw task mail while off: no card on the receiving machine, `disabled` back.
	an.setTasks(true);
	const binhPub = binh.machine.client.snapshot().peers.find((p) => p.name === "binh")!.pub;
	await an.machine.client.send(binhPub, { type: "task", body: { text: "việc đến lúc tắt" } }, { preview: "việc đến lúc tắt" });
	await waitFor(() => itemsOf(binh.machine, "task").length === 1, "task item while off");
	await settle(relay);
	const item = itemsOf(binh.machine, "task")[0]!;
	assert.equal(binh.machine.store.cardNumber(item.key), undefined, "no card while disabled");
	await waitFor(() => an.machine.store.sentState(item.mid).data?.code === "disabled", "disabled code to asker");
});

test("turning delegation off closes a pending card and announces disabled", async () => {
	const { relay, an, binh } = await pair();
	await an.feature.tasks!.sendHuman("binh", "việc đang chờ");
	const task = await binh.card("task");
	binh.feature.tasks!.setEnabled(false);
	await settle(relay);
	assert.equal(binh.machine.store.taskState(task.item.key).phase, "closed");
	assert.equal(binh.machine.store.outcome(task.item.key), "disabled");
	await waitFor(() => an.machine.store.sentState(outTaskOf(an).mid).data?.code === "disabled", "disabled after toggle");
});

test("one running job at a time; /no stops it; cancel from the asker stops pending and running work", async () => {
	const { relay, an, binh } = await pair();
	let release: (o: TaskOutcome) => void = () => undefined;
	binh.setRunner((run) => new Promise<TaskOutcome>((resolvePromise) => {
		release = resolvePromise;
		run.signal.addEventListener("abort", () => resolvePromise({ text: "", complete: false, reason: "đã dừng", changed: [], files: [] }), { once: true });
	}));
	await an.feature.tasks!.sendHuman("binh", "việc dài một");
	const first = await binh.card("task");
	await binh.approve(first.number);
	await waitFor(() => binh.runs.length === 1, "first running");
	// The same card cannot start again, and a second approve reports the running number.
	assert.match((await binh.approve(first.number))!, /đang chạy/);
	assert.equal(binh.runs.length, 1);

	// /no while running.
	await binh.deny(first.number);
	await waitFor(() => an.machine.store.sentState(outTaskOf(an).mid).data?.code === "stopped", "stopped after /no");
	release(done("trễ"));

	// Cancel while pending.
	await an.feature.tasks!.sendHuman("binh", "việc chờ bị hủy");
	const pending = await binh.card("task");
	const sent2 = an.machine.store.items().filter((i) => i.kind === "out_task").at(-1)!;
	await an.feature.tasks!.cancelSent(sent2.mid);
	await settle(relay);
	assert.equal(binh.machine.store.taskState(pending.item.key).phase, "closed");
	assert.equal(binh.machine.store.outcome(pending.item.key), "cancelled");

	// Cancel while running.
	binh.setRunner((run) => new Promise<TaskOutcome>((resolvePromise) => {
		run.signal.addEventListener("abort", () => resolvePromise({ text: "", complete: false, reason: "đã dừng", changed: [], files: [] }), { once: true });
	}));
	await an.feature.tasks!.sendHuman("binh", "việc dài hai");
	const second = await binh.card("task");
	await binh.approve(second.number);
	await waitFor(() => binh.runs.length === 2, "second running");
	const sent3 = an.machine.store.items().filter((i) => i.kind === "out_task").at(-1)!;
	await an.feature.tasks!.cancelSent(sent3.mid);
	await settle(relay);
	assert.equal(binh.machine.store.taskState(second.item.key).phase, "closed");
	await waitFor(() => an.machine.store.sentState(sent3.mid).data?.code === "stopped", "stopped after cancel");
});

test("a runner failure is incomplete on the card, and its reason only travels after /ok", async () => {
	const { relay, an, binh } = await pair();
	binh.setRunner(async () => ({ text: `làm được nửa ${CANARY}`, complete: false, reason: `model nổ ${CANARY}`, changed: [], files: [] }));
	await an.feature.tasks!.sendHuman("binh", "việc lỗi");
	const task = await binh.card("task");
	await binh.approve(task.number);
	const result = await binh.card("out_result");
	assert.match(binh.describe(result.number).join("\n"), /DỞ DANG/);
	assert.match(binh.detail(result.number), /DỞ DANG: model nổ/);
	await settle(relay);
	assert.equal(itemsOf(an.machine, "task_result").length, 0);
	await binh.approve(result.number);
	const incoming = await an.card("task_result");
	assert.equal(incoming.item.data.complete, false);
	assert.match(incoming.item.data.text, /DỞ DANG/);
});

test("withholding the result sends code withheld, never the report", async () => {
	const { relay, an, binh } = await pair();
	await an.feature.tasks!.sendHuman("binh", "làm rồi giấu");
	const task = await binh.card("task");
	await binh.approve(task.number);
	const result = await binh.card("out_result");
	await binh.deny(result.number);
	await settle(relay);
	assert.equal(itemsOf(an.machine, "task_result").length, 0);
	await waitFor(() => an.machine.store.sentState(outTaskOf(an).mid).data?.code === "withheld", "withheld code");
	assert.ok(!an.entries.some((e) => String(e.body ?? "").includes(CANARY)));
});

test("shutdown while running announces interrupted and never reruns", async () => {
	const { relay, an, binh } = await pair();
	binh.setRunner((run) => new Promise<TaskOutcome>((resolvePromise) => {
		run.signal.addEventListener("abort", () => resolvePromise({ text: "", complete: false, reason: "đã dừng", changed: [], files: [] }), { once: true });
	}));
	await an.feature.tasks!.sendHuman("binh", "việc bị ngắt");
	const task = await binh.card("task");
	await binh.approve(task.number);
	await waitFor(() => binh.runs.length === 1, "running");
	binh.feature.shutdown?.();
	await settle(relay);
	assert.equal(binh.machine.store.taskState(task.item.key).phase, "closed");
	await waitFor(() => an.machine.store.sentState(outTaskOf(an).mid).data?.code === "interrupted", "interrupted code");
	assert.equal(binh.runs.length, 1);
});

test("attached files are sent from the snapshot taken at attach time", async () => {
	const { relay, an, binh } = await pair();
	const src = join(temp(), "log.txt");
	writeFileSync(src, "v1");
	binh.setRunner(async (run) => {
		mkdirSync(join(run.outgoingDir, "0"), { recursive: true });
		const copy = join(run.outgoingDir, "0", "log.txt");
		writeFileSync(copy, readFileSync(src, "utf8"));
		return { text: "xong", complete: true, changed: [], files: [{ name: "log.txt", path: copy, size: 2 }] };
	});
	await an.feature.tasks!.sendHuman("binh", "lấy log");
	const task = await binh.card("task");
	await binh.approve(task.number);
	const result = await binh.card("out_result");
	writeFileSync(src, "v2-đã-đổi");
	const copyPath = binh.machine.store.result(task.item.key)!.files[0]!.path;
	writeFileSync(copyPath, "v1"); // the snapshot itself is what /ok sends
	await binh.approve(result.number);
	const fileItem = await waitFor(() => itemsOf(an.machine, "file")[0], "file at asker");
	const crypto = await loadCrypto();
	const sealed = await an.machine.client.blobs.get(fileItem.data.blobId, 0);
	const plain = await crypto.openChunk(fileItem.data.key, fileItem.data.blobId, 0, sealed);
	assert.equal(new TextDecoder().decode(plain), "v1");
	await settle(relay);
});

const hang = (run: TaskRun) =>
	new Promise<TaskOutcome>((resolvePromise) => {
		run.signal.addEventListener("abort", () => resolvePromise({ text: "", complete: false, reason: "stopped", changed: [], files: [] }), { once: true });
	});

test("a removal written by another window closes the gate at once and stops the work", async () => {
	const { an, binh } = await pair();
	binh.setRunner(hang);
	// The approver is the group owner here, so that it can remove the asker.
	await binh.feature.tasks!.sendHuman("an", "việc của chủ nhóm");
	const task = await an.card("task");
	an.setRunner(hang);
	await an.approve(task.number);
	await waitFor(() => an.runs.length === 1, "running");
	assert.equal(an.runs[0]!.gate(), true);
	await an.machine.client.removeMember(task.item.from);
	await waitFor(() => !an.runs[0]!.gate(), "gate closed");
	await waitFor(() => an.runs[0]!.signal.aborted, "aborted");
	assert.equal(an.machine.store.taskState(task.item.key).phase, "closed");
});

test("a result whose card was lost gets it back, and a window closing leaves other windows' work alone", async () => {
	const { an, binh } = await pair(true, 100);
	await an.feature.tasks!.sendHuman("binh", "việc");
	const task = await binh.card("task");
	// Another window of binh: same store, no run of its own.
	const other = taskAgent(binh.machine, 1_000_000);
	binh.setRunner(hang);
	await binh.approve(task.number);
	other.feature.shutdown?.();
	assert.equal(binh.machine.store.taskState(task.item.key).phase, "running");

	// A report was saved and the task moved to review, then the window died before making the card.
	binh.machine.store.saveResult(task.item.key, { text: "báo cáo", complete: true, changed: [], files: [] });
	assert.equal(binh.machine.store.moveTask(task.item.key, ["running"], { phase: "review", announce: "done" }), true);
	const result = await binh.card("out_result");
	assert.equal(result.item.data.taskKey, task.item.key);
	await waitFor(() => an.machine.store.sentState(outTaskOf(an).mid).rank === 3, "done code resent by the sweep");
});

test("a vanished file copy keeps the result waiting instead of claiming it was sent", async () => {
	const { an, binh } = await pair();
	binh.setRunner(async () => ({ text: "xong", complete: true, changed: [], files: [{ name: "x.log", path: join(temp(), "gone.log"), size: 1 }] }));
	await an.feature.tasks!.sendHuman("binh", "lấy log");
	const task = await binh.card("task");
	await binh.approve(task.number);
	const result = await binh.card("out_result");
	assert.match((await binh.approve(result.number))!, /x\.log/);
	assert.equal(binh.machine.store.taskState(task.item.key).phase, "review");
	assert.equal(binh.machine.store.outcome(result.item.key), undefined);
});

test("attach: files of the approved folder pass, keys never, private folders only outside it", () => {
	const project = join(temp(), "AppData", "proj");
	mkdirSync(project, { recursive: true });
	const make = (path: string) => (writeFileSync(path, "x"), realpathSync(path));
	assert.equal(isPrivateForAttach(make(join(project, "notes.txt")), realpathSync(project)), false);
	assert.equal(isPrivateForAttach(make(join(project, ".env")), realpathSync(project)), true);
	const outside = join(temp(), "AppData");
	mkdirSync(outside, { recursive: true });
	assert.equal(isPrivateForAttach(make(join(outside, "notes.txt")), realpathSync(project)), true);
});

test("password-like names are never attached, also inside the approved folder", () => {
	const project = temp();
	for (const name of ["passwords.txt", "secret-token.json"]) {
		writeFileSync(join(project, name), "x");
		assert.equal(isPrivateForAttach(realpathSync(join(project, name)), realpathSync(project)), true, name);
	}
});

test("a half-made result card is finished; a cancelled task gets none", async () => {
	const { an, binh } = await pair(true, 100);
	binh.setRunner(hang);
	await an.feature.tasks!.sendHuman("binh", "việc");
	const task = await binh.card("task");
	await binh.approve(task.number);
	const store = binh.machine.store;
	store.saveResult(task.item.key, { text: "báo cáo", complete: true, changed: [], files: [] });
	store.moveTask(task.item.key, ["running"], { phase: "review", announce: "done" });
	const first = await binh.card("out_result");
	// The window died between the item and its card.
	rmSync(join(store.root, "mail", `${first.item.key}.card`));
	const again = await binh.card("out_result");
	assert.equal(again.item.key, first.item.key);

	await binh.deny(again.number);
	await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
	assert.equal(store.pendingCards().filter((c) => c.item.kind === "out_result").length, 0);
});

test("/r rewrites a waiting report in the same folder; only the new one can be sent", async () => {
	const { relay, an, binh } = await pair();
	await an.feature.tasks!.sendHuman("binh", "đếm test");
	const task = await binh.card("task");
	await binh.approve(task.number);
	const first = await binh.card("out_result");

	binh.setRunner(async (run) => ({ text: `bản hai: ${run.task}`, complete: true, changed: ["b.txt"], files: [] }));
	assert.match((await binh.revise(first.number, "ngắn lại"))!, /soạn lại/i);
	const second = await waitFor(() => binh.machine.store.pendingCards().find((c) => c.item.kind === "out_result" && c.card !== first.number), "second card");
	assert.equal(binh.runs[1]!.cwd, binh.runs[0]!.cwd);
	assert.equal(binh.runs[1]!.revise!.original, "đếm test");
	assert.match(binh.runs[1]!.revise!.previous, /báo cáo/);
	assert.match(binh.detail(second.card), /bản hai: ngắn lại[\s\S]*a\.txt, b\.txt/);
	assert.notEqual(binh.machine.store.outcome(first.item.key), undefined, "the old card is closed");
	await settle(relay);
	assert.equal(itemsOf(an.machine, "task_result").length, 0);

	// A rewrite that fails keeps the report that was there.
	binh.setRunner(async () => ({ text: "", complete: false, reason: "model nổ", changed: [], files: [] }));
	await binh.revise(second.card, "thêm số liệu");
	await waitFor(() => binh.machine.store.taskState(task.item.key).phase === "review", "back to review");
	assert.equal(binh.machine.store.outcome(second.item.key), undefined);

	// /no while rewriting stops the rewrite only.
	binh.setRunner(hang);
	await binh.revise(second.card, "lần nữa");
	assert.match((await binh.approve(second.card))!, /soạn lại/i);
	await binh.deny(second.card);
	assert.equal(binh.machine.store.taskState(task.item.key).phase, "review");
	await binh.approve(second.card);
	const got = await waitFor(() => itemsOf(an.machine, "task_result")[0], "result at an");
	assert.match(got.data.text, /bản hai: ngắn lại/);
});

test("an old card never sends a newer report, and a stopped rewrite keeps the slot until its worker ends", async () => {
	const { an, binh } = await pair();
	await an.feature.tasks!.sendHuman("binh", "việc");
	const task = await binh.card("task");
	await binh.approve(task.number);
	const first = await binh.card("out_result");
	const store = binh.machine.store;
	const oldHandler = binh.feature.cards!.find((c) => c.kinds.includes("out_result"))!;

	// A newer report is saved but not published: the card still shows and would send the old one.
	store.saveResult(task.item.key, { text: "chưa ai xem", complete: true, changed: [], files: [] }, 2);
	assert.doesNotMatch(binh.detail(first.number), /chưa ai xem/);

	// A worker that is slow to stop.
	let finish!: () => void;
	binh.setRunner(() => new Promise<TaskOutcome>((resolvePromise) => {
		finish = () => resolvePromise(done("muộn"));
	}));
	await binh.revise(first.number, "làm lại");
	const gate = binh.runs.at(-1)!.gate;
	assert.equal(gate(), true);
	await binh.deny(first.number);
	assert.equal(gate(), false);
	assert.match((await binh.revise(first.number, "lần nữa"))!, /bấm lại/);
	finish();
	await waitFor(() => store.runHolder() === undefined, "slot freed");
	assert.equal(store.result(task.item.key, 1)!.text, done().text);

	binh.setRunner(async () => done("bản ba"));
	await binh.revise(first.number, "lần ba");
	const third = await waitFor(() => store.pendingCards().find((c) => c.item.kind === "out_result" && c.card !== first.number), "third card");
	assert.equal(gate(), false, "the gate of an old run stays closed");
	const stale = await oldHandler.approve({ number: first.number, item: first.item });
	assert.equal(itemsOf(an.machine, "task_result").length, 0, String(stale));
	await binh.approve(third.card);
	const got = await waitFor(() => itemsOf(an.machine, "task_result")[0], "result");
	assert.match(got.data.text, /bản ba/);
});

test("/r on a task the agent wrote hands the feedback back to that agent and sends nothing", async () => {
	const { relay, an, binh } = await pair();
	await an.feature.tasks!.createFromAgent("binh", "xem project tên gì");
	const card = await an.card("out_task");
	assert.match(an.describe(card.number).join("\n"), new RegExp(`/r ${card.number}`));
	await an.revise(card.number, "ghi ra file");
	assert.equal(an.sent.length, 1);
	assert.match(an.sent[0]!.message.content, /xem project tên gì[\s\S]*ghi ra file[\s\S]*action="task"/);
	assert.deepEqual(an.sent[0]!.options, { deliverAs: "followUp", triggerTurn: true });
	await settle(relay);
	assert.equal(itemsOf(binh.machine, "task").length, 0);
	assert.equal(an.machine.store.pendingCards().length, 0);
});
