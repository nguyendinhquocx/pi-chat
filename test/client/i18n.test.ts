import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { agentFeature } from "../../src/agent/index.ts";
import { createFilesFeature } from "../../src/files/index.ts";
import { MESSAGES, detectLang, lang, t, useLanguageDir } from "../../src/i18n/index.ts";
import type { RoomSnapshot } from "../../src/interfaces.ts";
import { RoomStore } from "../../src/store/store.ts";
import { createRoom } from "../../src/ui/index.ts";
import { createMenu, cursorIndex, isSwitch } from "../../src/ui/menu.ts";
import { statusLineFor } from "../../src/ui/render.ts";
import { FakeRelay } from "../support/fake-relay.ts";
import { makeMachine, tmpStoreDir, waitFor } from "./helpers.ts";

delete process.env.PI_SUBAGENT_TAB_CHILD;
// helpers.ts pins Vietnamese for the other files; here the language is what is under test.
delete process.env.PI_ROOM_LANG;

const VI_ROW = "Ngôn ngữ: Tiếng Việt";
const EN_ROW = "Language: English";

/** A window whose `select` answers from a script and records every screen. */
function window_(root: string, relay?: FakeRelay) {
	const commands = new Map<string, any>();
	const handlers = new Map<string, ((event: any, ctx: any) => any)[]>();
	const screens: { title: string; options: string[] }[] = [];
	const answers: (string | undefined)[] = [];
	const status = new Map<string, string | undefined>();
	let rebuilt = 0;
	const pi: any = {
		on: (event: string, handler: any) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerCommand: (name: string, options: any) => commands.set(name, { ...options }),
		registerEntryRenderer: () => undefined,
		registerTool: () => undefined,
		appendEntry: () => undefined,
		getThinkingLevel: () => "off",
	};
	const ctx: any = {
		mode: "tui",
		cwd: ".",
		ui: {
			notify: () => undefined,
			setStatus: (key: string, text: string | undefined) => status.set(key, text),
			setWidget: () => undefined,
			addAutocompleteProvider: () => rebuilt++,
			select: async (title: string, options: string[]) => {
				screens.push({ title, options });
				return answers.shift();
			},
		},
	};
	const store = new RoomStore(root);
	createRoom(pi, {
		store,
		connect: relay?.connect ?? ((() => assert.fail("no socket in this test")) as any),
		features: [createFilesFeature, agentFeature],
	});
	return {
		store,
		screens,
		answers,
		status,
		commands,
		rebuilt: () => rebuilt,
		chat: (args = "") => commands.get("chat").handler(args, ctx),
		start: async () => {
			for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
		},
		stop: () => {
			for (const handler of handlers.get("session_shutdown") ?? []) handler({}, ctx);
		},
	};
}

async function grouped(relay: FakeRelay): Promise<string> {
	const owner = makeMachine(relay);
	await owner.client.createGroup({ relayUrl: relay.url, token: relay.token, name: "an" });
	owner.client.stop();
	return owner.dir;
}

test("a Vietnamese locale gives Vietnamese, anything else English", () => {
	const os = (locale: string) => () => locale;
	assert.equal(detectLang({}, os("vi-VN")), "vi");
	assert.equal(detectLang({}, os("vi")), "vi");
	assert.equal(detectLang({}, os("en-US")), "en");
	assert.equal(detectLang({ LANG: "vi_VN.UTF-8" }, os("en-US")), "vi");
	assert.equal(detectLang({ LANG: "en_US.UTF-8" }, os("vi-VN")), "vi");
	assert.equal(detectLang({ LC_ALL: "fr_FR", LANG: "vi_VN" }, os("fr-FR")), "en");
	assert.equal(detectLang({ LC_MESSAGES: "vi_VN" }, os("de-DE")), "vi");
	assert.equal(detectLang({ LANG: "C" }, os("ja-JP")), "en");
});

test("PI_ROOM_LANG beats the saved choice, which beats the locale", () => {
	const root = tmpStoreDir();
	writeFileSync(join(root, "language"), "en");
	useLanguageDir(root);
	assert.equal(lang(), "en");
	process.env.PI_ROOM_LANG = "vi";
	useLanguageDir(root);
	assert.equal(lang(), "vi");
	delete process.env.PI_ROOM_LANG;
	writeFileSync(join(root, "language"), "nonsense");
	useLanguageDir(root);
	assert.equal(lang(), detectLang(process.env));
});

test("before joining: the language row switches, keeps the cursor and is remembered", async () => {
	const root = tmpStoreDir();
	writeFileSync(join(root, "language"), "vi");
	const first = window_(root);
	assert.ok(first.commands.get("ok").description.startsWith("Đồng ý"));
	first.answers.push(VI_ROW, undefined);
	await first.chat();
	assert.deepEqual(first.screens.map((s) => s.title), ["Chưa vào nhóm", "Not in a group"]);
	assert.deepEqual(first.screens[1]!.options, ["Enter an invite code", "Create a group", EN_ROW]);
	assert.equal(cursorIndex(first.screens[1]!.options, { label: VI_ROW, index: 2 }), 2);
	assert.ok(isSwitch(VI_ROW) && isSwitch(EN_ROW), "Tab flips it too");
	assert.ok(first.commands.get("ok").description.startsWith("Approve"));
	assert.ok(first.commands.get("c").description.startsWith("Chat with other machines"));
	assert.equal(first.rebuilt(), 1);

	const second = window_(root);
	second.answers.push(undefined);
	await second.chat();
	assert.equal(second.screens[0]!.title, "Not in a group");
});

test("in a group: switching applies to menu and status line, and survives leaving", async () => {
	const relay = new FakeRelay();
	const root = await grouped(relay);
	writeFileSync(join(root, "language"), "vi");
	const win = window_(root, relay);
	await win.start();
	await waitFor(() => win.status.get("pi-room")?.includes("online"), "online");
	win.answers.push("Cài đặt duyệt: auto", "Tất cả duyệt", undefined, VI_ROW, undefined);
	await win.chat();
	const menu = win.screens.at(-1)!;
	assert.equal(menu.title, "Group · 0 online · 0 pending");
	assert.ok(menu.options.includes(EN_ROW) && menu.options.includes("Approval settings: ask"), menu.options.join("|"));
	assert.equal(win.status.get("pi-room"), "chat · 0 online · ask");

	const words = () => win.commands.get("chat").getArgumentCompletions("").map((c: any) => c.value);
	assert.ok(words().includes("auto") && !words().includes("ask"), words().join(","));
	await win.chat("auto");
	assert.ok(words().includes("ask") && !words().includes("duyet"), words().join(","));
	for (const word of ["ask", "auto", "duyet"]) {
		await win.chat(word);
		const expected = word === "auto" ? "auto" : "confirm";
		assert.equal(win.store.group()?.approvals.ask, expected, word);
	}

	win.stop();
	win.store.leaveGroup();
	useLanguageDir(root);
	assert.equal(lang(), "en");
});

test("the whole root menu in English", async () => {
	const relay = new FakeRelay();
	const root = await grouped(relay);
	writeFileSync(join(root, "language"), "en");
	const win = window_(root, relay);
	await win.start();
	await waitFor(() => win.status.get("pi-room")?.includes("online"), "online");
	win.answers.push(undefined);
	await win.chat();
	const { title, options } = win.screens[0]!;
	assert.equal(title, "Group · 0 online · 0 pending");
	assert.deepEqual(options, [
		"Send a message",
		"Send a file",
		"Pending requests",
		"Recent messages",
		"Invite someone",
		"Members",
		"Approval settings: auto",
		`Folders the agent can read: 1`,
		"Receiving: On",
		"Footer line: On",
		EN_ROW,
		"Leave group",
	]);
	const screen = createMenu(title, options, options.indexOf("Receiving: On"), { fg: (_: string, s: string) => s }, { matches: () => false }, () => undefined, () => undefined).render(60);
	assert.ok(screen.at(-1)!.includes("↑↓ select · Enter open · Tab change · Esc back"), screen.join("\n"));
	for (const line of screen) assert.ok(visibleWidth(line) <= 60, line);
	win.stop();
});

test("English status lines and problem texts fit 60 columns", () => {
	const root = tmpStoreDir();
	writeFileSync(join(root, "language"), "en");
	useLanguageDir(root);
	const snapshot = (over: Partial<RoomSnapshot>): RoomSnapshot =>
		({ connection: "online", active: true, peers: [], approvals: { ask: "auto", answer: "confirm", file: "auto" }, elsewhere: 0, ...over }) as RoomSnapshot;
	const lines = [
		statusLineFor(snapshot({ connection: "off" }), 0),
		statusLineFor(snapshot({ connection: "blocked", blockedReason: "removed" }), 0),
		statusLineFor(snapshot({ connection: "blocked", blockedReason: "log_mismatch" }), 0),
		statusLineFor(snapshot({ connection: "reconnecting" }), 0, { star: true }),
		statusLineFor(snapshot({ active: false, elsewhere: 999 }), 0),
		statusLineFor(snapshot({}), 999, { star: true }),
	];
	assert.equal(lines.at(-1), "chat* · 0 online · 999 pending · mixed");
	for (const line of [...lines, ...Object.values(t().problem)]) {
		assert.ok(line && visibleWidth(line) <= 60, `${line} (${visibleWidth(line ?? "")})`);
	}
});

test("no Vietnamese letters are left in the English table", () => {
	const vietnamese = /[À-ỹ]/;
	const walk = (value: unknown, path: string): void => {
		if (typeof value === "string") assert.ok(!vietnamese.test(value), `${path}: ${value}`);
		// The source of a text function holds every branch of it.
		else if (typeof value === "function") assert.ok(!vietnamese.test(String(value)), `${path}: ${String(value)}`);
		else for (const [key, child] of Object.entries(value as object)) walk(child, `${path}.${key}`);
	};
	walk(MESSAGES.en, "en");
	assert.ok(vietnamese.test(MESSAGES.vi.language), "the check does see Vietnamese letters");
});
