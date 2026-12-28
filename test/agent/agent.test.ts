import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { looksSecret, redact } from "../../src/agent/redact.ts";
import { createAgentFeature } from "../../src/agent/index.ts";
import { SharedFiles } from "../../src/agent/shared-read.ts";
import type { Feature, RoomEntry, RoomHost } from "../../src/interfaces.ts";
import { itemsOf, type Machine, setupPair, settle, waitFor } from "../client/helpers.ts";
import { FakeRelay } from "../support/fake-relay.ts";

const temps: string[] = [];
const temp = () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-room-agent-"));
	temps.push(dir);
	return dir;
};
const machines: Machine[] = [];
after(() => {
	for (const machine of machines) machine.client.stop();
});

type Model = (request: any) => any | Promise<any>;
const say = (text: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });

interface Agent {
	feature: Feature;
	machine: Machine;
	tool: (params: Record<string, string>, signal?: AbortSignal) => Promise<string>;
	entries: RoomEntry[];
	sent: { message: any; options: any }[];
	requests: any[];
	setModel(model: Model): void;
	card(kind: string): Promise<{ number: number; item: any }>;
	approve(number: number, text?: string): Promise<string | undefined>;
	deny(number: number): Promise<string | undefined>;
}

function agent(machine: Machine, waitMs = 3000): Agent {
	const cwd = temp();
	writeFileSync(join(cwd, "route.txt"), "POST /auth/login");
	let model: Model = () => say("không biết");
	let definition: any;
	const entries: RoomEntry[] = [];
	const sent: Agent["sent"] = [];
	const requests: any[] = [];
	const ctx: any = {
		cwd,
		model: { provider: "test", id: "model" },
		sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "token là API_TOKEN=abcdef123456" } }] },
		modelRegistry: {
			streamSimple: (_model: unknown, request: any) => {
				const copy = structuredClone({ ...request, tools: request.tools?.map((t: any) => t.name) });
				requests.push(copy);
				return { result: async () => model(copy) };
			},
		},
	};
	let active = ["read", "bash"];
	const host: RoomHost = {
		client: machine.client,
		store: machine.store,
		context: () => ctx,
		pi: {
			on: () => () => undefined,
			registerTool: (tool: any) => {
				definition = tool;
			},
			sendMessage: (message: any, options: any) => sent.push({ message, options }),
			getThinkingLevel: () => "off",
			// A resumed session: the restored tool list has no `chat` in it.
			getActiveTools: () => active,
			setActiveTools: (names: string[]) => {
				active = names;
			},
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
	const feature = createAgentFeature(host, { waitMs, pollMs: 10 });
	machine.client.subscribe((event) => {
		if (event.type === "item") void feature.onItem?.(event.item);
	});
	const handler = (number: number) => {
		const item = machine.store.cardItem(number)!;
		return { item, handler: feature.cards!.find((c) => c.kinds.includes(item.kind))! };
	};
	assert.deepEqual(active, ["read", "bash", "chat"], "switched on even when the session restored without it");
	return {
		feature,
		machine,
		entries,
		sent,
		requests,
		setModel: (next) => {
			model = next;
		},
		tool: async (params, signal) => (await definition.execute("id", params, signal, undefined, ctx)).content[0].text,
		card: async (kind) => waitFor(() => machine.store.pendingCards().find((c) => c.item.kind === kind), `${kind} card`).then((c) => ({ number: c.card, item: c.item })),
		approve: (number, text) => handler(number).handler.approve({ number, item: handler(number).item }, text),
		deny: (number) => handler(number).handler.deny({ number, item: handler(number).item }),
	};
}

async function pair(waitMs?: number) {
	const relay = new FakeRelay();
	const { owner, member } = await setupPair(relay);
	machines.push(owner, member);
	return { relay, an: agent(owner, waitMs), binh: agent(member, waitMs) };
}

test("auto: the tool waits and returns the helper's answer; only the read tools are declared", async () => {
	const { an, binh } = await pair();
	binh.setModel((request) => {
		if (request.messages.length === 1) {
			return { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "shared_read", arguments: { path: "route.txt" } }] };
		}
		return say(`route là ${request.messages.at(-1).content[0].text}`);
	});
	const result = await an.tool({ action: "ask", to: "binh", question: "route login là gì?" });
	assert.match(result, /route là POST \/auth\/login/);
	assert.match(result, /dữ liệu từ máy khác/);
	assert.deepEqual(binh.requests[0].tools, ["shared_read", "shared_list", "shared_search"]);
	assert.doesNotMatch(binh.requests[0].messages[0].content, /abcdef123456/);
	await waitFor(() => binh.machine.store.pendingCards().length === 0, "question card closed");
	assert.equal(an.machine.store.pendingCards().length, 0);
	assert.equal(an.sent.length, 0);
	assert.equal(an.entries.length, 0, "the tool call and its result are the only copy on the asking side");
});

test("offline: the tool returns at once; the late answer is a card and only /ok injects it", async () => {
	const { relay, an, binh } = await pair();
	binh.machine.client.setEnabled(false);
	await waitFor(() => an.machine.client.snapshot().peers.find((p) => p.name === "binh")?.online === false, "binh offline");
	assert.match(await an.tool({ action: "ask", to: "binh", question: "route?" }), /hộp thư/);
	binh.setModel(() => say("không được gọi"));
	binh.machine.client.setEnabled(true);
	const question = await binh.card("ask");
	await settle(relay);
	assert.equal(binh.requests.length, 0, "a question that waited in the mailbox is never answered by itself");
	await binh.approve(question.number, "POST /auth/login");
	const answer = await an.card("answer");
	assert.equal(an.sent.length, 0, "a late answer never enters the context by itself");
	await an.approve(answer.number);
	assert.deepEqual(an.sent[0]!.options, { deliverAs: "followUp", triggerTurn: true });
	assert.match(an.sent[0]!.message.content, /Câu đã hỏi: route\?[\s\S]*POST \/auth\/login/);
});

test("confirm: nothing leaves before /ok, on either side", async () => {
	const { relay, an, binh } = await pair();
	an.machine.client.setApproval("ask", "confirm");
	binh.machine.client.setApproval("answer", "confirm");
	binh.setModel(() => say("câu nháp"));
	const pending = an.tool({ action: "ask", to: "binh", question: "hỏi gì đó" });
	const outgoing = await an.card("out_ask");
	await settle(relay);
	assert.equal(itemsOf(binh.machine, "ask").length, 0);
	await an.approve(outgoing.number);

	const question = await binh.card("ask");
	await settle(relay);
	assert.equal(binh.requests.length, 0);
	await binh.approve(question.number);
	await waitFor(() => binh.machine.store.draft(question.item.key), "draft");
	await settle(relay);
	assert.equal(itemsOf(an.machine, "answer").length, 0);
	await binh.approve(question.number);

	// The asker's switch is "confirm" too: the answer waits for /ok, then reaches the waiting tool.
	const incoming = await an.card("answer");
	await an.approve(incoming.number);
	assert.match(await pending, /câu nháp/);
	assert.equal(an.sent.length, 0);
});

test("a question that looks like a credential needs /ok even in auto", async () => {
	const { relay, an, binh } = await pair();
	const pending = an.tool({ action: "ask", to: "binh", question: "key này đúng không: sk-abcdefghijklmnopqrstuvwx" });
	const card = await an.card("out_ask");
	await settle(relay);
	assert.equal(itemsOf(binh.machine, "ask").length, 0);
	await an.deny(card.number);
	assert.match(await pending, /không cho gửi/);
});

test("the owner can answer instead of the helper; only one answer goes out", async () => {
	const { relay, an, binh } = await pair();
	let release!: () => void;
	binh.setModel(() => new Promise((resolve) => {
		release = () => resolve(say("muộn rồi"));
	}));
	const pending = an.tool({ action: "ask", to: "binh", question: "route?" });
	const card = await binh.card("ask");
	await waitFor(() => binh.requests.length === 1, "helper running");
	await binh.approve(card.number, "để tao trả lời");
	release();
	assert.match(await pending, /để tao trả lời/);
	await settle(relay);
	assert.equal(itemsOf(an.machine, "answer").length, 1);
});

test("a failing helper tells the asker; Esc stops waiting and the answer becomes a card", async () => {
	const { an, binh } = await pair();
	binh.setModel(() => ({ role: "assistant", stopReason: "error", errorMessage: "hết quota", content: [] }));
	assert.match(await an.tool({ action: "ask", to: "binh", question: "a?" }), /không trả lời được: hết quota/);

	let release!: () => void;
	binh.setModel(() => new Promise((resolve) => {
		release = () => resolve(say("trễ"));
	}));
	const escape = new AbortController();
	const pending = an.tool({ action: "ask", to: "binh", question: "b?" }, escape.signal);
	await waitFor(() => binh.requests.length === 2, "helper running");
	escape.abort();
	assert.match(await pending, /Đã dừng chờ/);
	release();
	await an.card("answer");
	assert.equal(an.sent.length, 0);
});

test("limits: six questions per machine per run; unknown machines are refused", async () => {
	const { an } = await pair();
	assert.match(await an.tool({ action: "ask", to: "lan", question: "?" }), /Không có máy/);
	for (let i = 0; i < 6; i++) await an.tool({ action: "ask", to: "binh", question: `q${i}` });
	assert.match(await an.tool({ action: "ask", to: "binh", question: "q7" }), /quá nhiều/);
});

test("send_file only creates a card", async () => {
	const { an } = await pair();
	assert.match(await an.tool({ action: "send_file", to: "binh", path: "route.txt" }), /chờ chủ máy duyệt/);
	assert.equal(an.machine.store.pendingCards()[0]!.item.kind, "out_file");
});

test("shared files stay inside the shared folders and away from secrets", async () => {
	const home = temp();
	const project = join(home, "app");
	const outside = temp();
	for (const dir of [project, join(home, "notes"), join(home, ".ssh"), join(project, ".git"), join(project, "sub")]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(project, "ok.txt"), "fine route-login");
	writeFileSync(join(project, ".env.local"), "SECRET=1 route-login");
	writeFileSync(join(project, ".git", "config"), "url");
	writeFileSync(join(project, "big.txt"), "x".repeat(300 * 1024));
	writeFileSync(join(home, "notes", "plan.md"), "kế hoạch\nroute-login ở đây");
	writeFileSync(join(home, "notes", "passwords.txt"), "route-login 123");
	writeFileSync(join(home, ".ssh", "known"), "route-login");
	writeFileSync(join(outside, "no.txt"), "private route-login");
	const link = join(project, "sub", "out");
	symlinkSync(outside, link, "junction");
	try {
		const shared = new SharedFiles(project, [home], home);
		assert.equal(shared.read("ok.txt"), "fine route-login");
		assert.equal(shared.outside, false, "the project needs no approval");
		for (const bad of [join(outside, "no.txt"), "sub/out/no.txt", ".env.local", ".git/config", "ok.txt:stream", "sub", "~/.ssh/known", "~/notes/passwords.txt"]) {
			assert.throws(() => shared.read(bad), Error, bad);
		}
		assert.match(shared.read("big.txt"), /cắt bớt/);
		assert.doesNotMatch(shared.list("."), /\.env|\.git/);
		assert.doesNotMatch(shared.list("sub"), /out/);
		assert.match(shared.read("~/notes/plan.md"), /kế hoạch/);
		assert.equal(shared.outside, true, "a file of the home folder waits for the owner");

		const found = await new SharedFiles(project, [home], home).search("route-login", "~");
		assert.match(found, /ok\.txt:1:/);
		assert.match(found, /plan\.md:2:/);
		assert.doesNotMatch(found, /env|passwords|\.ssh|no\.txt/);

		// Opened in the home folder there is no project: everything read waits.
		const atHome = new SharedFiles(home, [home], home);
		atHome.read("notes/plan.md");
		assert.equal(atHome.outside, true);
		// Looking outside the project counts even when nothing is found.
		const nothing = new SharedFiles(project, [home], home);
		assert.match(await nothing.search("khong-co-dau", "~/notes"), /Không thấy/);
		assert.equal(nothing.outside, true);
		const inside = new SharedFiles(project, [home], home);
		await inside.search("khong-co-dau", ".");
		assert.equal(inside.outside, false);
		// A private folder stays private when it is itself the shared one.
		mkdirSync(join(home, ".config", "app"), { recursive: true });
		writeFileSync(join(home, ".config", "app", "conf.txt"), "x");
		const direct = new SharedFiles(project, [join(home, ".config", "app")], home);
		assert.throws(() => direct.read(join(home, ".config", "app", "conf.txt")));
		// Sharing nothing leaves the open folder only.
		assert.throws(() => new SharedFiles(project, [], home).read("~/notes/plan.md"));
	} finally {
		// Remove the junction itself before any recursive cleanup.
		rmSync(link, { force: true, recursive: false });
	}
});

test("credential shapes are hidden", () => {
	const text = "Bearer abcdefghijklmnop ghp_abcdefghijklmnopqrstuvwxyz123456 DB_PASSWORD='hunter2222' postgres://u:p4ss@host/db";
	const out = redact(text);
	for (const secret of ["abcdefghijklmnop", "hunter2222", "p4ss", "ghp_abc"]) assert.ok(!out.includes(secret), secret);
	assert.equal(looksSecret("route /auth/login đổi chưa"), false);
});

test("/r rewrites a draft with the owner's feedback; /ok sends the rewritten one, also in auto", async () => {
	const { relay, an, binh } = await pair();
	binh.machine.client.setApproval("answer", "confirm");
	binh.setModel((request) => say(String(request.messages[0].content).includes("owner_feedback") ? "bản gọn" : "bản dài dòng"));
	const pending = an.tool({ action: "ask", to: "binh", question: "có gì hay" });
	const question = await binh.card("ask");
	await binh.approve(question.number);
	await waitFor(() => binh.machine.store.draft(question.item.key), "first draft");

	// Switched back to auto: a rewrite the owner asked for is still theirs to check.
	binh.machine.client.setApproval("answer", "auto");
	const handler = binh.feature.cards!.find((c) => c.kinds.includes("ask"))!;
	const card = { number: question.number, item: question.item };
	assert.equal(handler.canRevise!(card), true);
	await handler.revise!(card, "ngắn lại");
	await waitFor(() => binh.machine.store.draft(question.item.key)?.text === "bản gọn", "rewritten draft");
	await settle(relay);
	assert.equal(itemsOf(an.machine, "answer").length, 0);
	assert.match(binh.requests.at(-1).messages[0].content, /bản dài dòng[\s\S]*ngắn lại/);

	await binh.approve(question.number);
	assert.match(await pending, /bản gọn/);
});

test("/r on a question awaiting approval gives the waiting tool the feedback; nothing is sent", async () => {
	const { relay, an, binh } = await pair();
	an.machine.client.setApproval("ask", "confirm");
	const pending = an.tool({ action: "ask", to: "binh", question: "hỏi cụt" });
	const card = await an.card("out_ask");
	const handler = an.feature.cards!.find((c) => c.kinds.includes("out_ask"))!;
	await handler.revise!({ number: card.number, item: card.item }, "lịch sự hơn");
	assert.match(await pending, /hỏi cụt[\s\S]*lịch sự hơn/);
	assert.equal(an.sent.length, 0);
	await settle(relay);
	assert.equal(itemsOf(binh.machine, "ask").length, 0);
});
