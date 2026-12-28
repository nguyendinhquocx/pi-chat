import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { splitPaths } from "../../src/files/index.ts";

test("one path, or several as dropped on a terminal", () => {
	const spaced = join(mkdtempSync(join(tmpdir(), "pi room ")), "my file.txt");
	writeFileSync(spaced, "x");
	assert.deepEqual(splitPaths(spaced), [spaced]);
	assert.deepEqual(splitPaths(`"${spaced}"`), [spaced]);
	assert.deepEqual(splitPaths(`"D:\\a b\\1.txt" 'D:\\2.txt' D:\\3.txt;D:\\4.txt`), ["D:\\a b\\1.txt", "D:\\2.txt", "D:\\3.txt", "D:\\4.txt"]);
	assert.deepEqual(splitPaths("notes.txt"), ["notes.txt"]);
});
