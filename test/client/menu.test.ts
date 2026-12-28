import assert from "node:assert/strict";
import { test } from "node:test";
import { createMenu, cursorIndex } from "../../src/ui/menu.ts";

process.env.PI_ROOM_LANG = "vi";

const theme = { fg: (_: string, text: string) => text };
const keys = { matches: (data: string, id: string) => data === id.split(".").pop() };
const open = (options: string[], start = 0) => {
	const result: (number | undefined)[] = [];
	const menu = createMenu("Nhóm", options, start, theme, keys, (picked) => void result.push(picked), () => undefined);
	const at = () => menu.render(60).find((line) => line.includes("→"))!.split("→ ")[1];
	return { menu, result, at };
};

test("up and down wrap, Enter picks, Esc goes back", () => {
	const { menu, result, at } = open(["a", "b", "c"]);
	menu.handleInput("up");
	assert.equal(at(), "c");
	menu.handleInput("down");
	assert.equal(at(), "a");
	menu.handleInput("confirm");
	menu.handleInput("cancel");
	assert.deepEqual(result, [0, undefined]);
});

test("Tab flips a switch row and nothing else", () => {
	const { menu, result } = open(["Nhắn tin", "Nhận tin: Bật"]);
	menu.handleInput("\t");
	assert.deepEqual(result, []);
	menu.handleInput("down");
	menu.handleInput("\t");
	assert.deepEqual(result, [1]);
});

test("the cursor stays on what was chosen, also when rows change", () => {
	const off = ["Tin gần đây", "Nhận tin: Tắt"];
	assert.equal(cursorIndex(off, { label: "Nhận tin: Bật", index: 7 }), 1);
	assert.equal(cursorIndex(["Nhắn tin", "Gửi file", "Yêu cầu đang chờ"], { label: "Yêu cầu đang chờ", index: 2 }), 2);
	assert.equal(cursorIndex(["x", "y"], { label: "đã mất", index: 5 }), 1);
	assert.equal(cursorIndex(["x"], undefined), 0);
});

test("a long list scrolls and keeps the cursor visible within the width", () => {
	const { menu, at } = open(Array.from({ length: 30 }, (_, i) => `dòng ${i}`), 25);
	assert.equal(at(), "dòng 25");
	assert.ok(menu.render(40).every((line) => line.length <= 40));
});
