/**
 * Records shared by several Pi windows. A record is either complete or absent: it is written to a
 * temporary file and then linked to its final name, which fails when the name already exists.
 */
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const TEMP_MARK = ".tmp-";

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** Returns false when `path` already exists. */
export function createRecord(path: string, data: unknown): boolean {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}${TEMP_MARK}${process.pid}-${randomBytes(6).toString("hex")}`;
	const handle = openSync(temp, "wx", 0o600);
	try {
		writeFileSync(handle, JSON.stringify(data));
		fsyncSync(handle);
	} finally {
		closeSync(handle);
	}
	try {
		linkSync(temp, path);
		return true;
	} catch (error) {
		if (codeOf(error) === "EEXIST") return false;
		throw error;
	} finally {
		rmSync(temp, { force: true });
	}
}

/** Undefined when the record does not exist or is unreadable. */
export function readRecord<T>(path: string): T | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch (error) {
		if (codeOf(error) === "ENOENT" || error instanceof SyntaxError) return undefined;
		throw error;
	}
}

export function listNames(dir: string): string[] {
	try {
		return readdirSync(dir).filter((name) => !name.includes(TEMP_MARK));
	} catch (error) {
		if (codeOf(error) === "ENOENT") return [];
		throw error;
	}
}

export function removeRecord(path: string): void {
	rmSync(path, { force: true });
}

export function removeDir(path: string): void {
	rmSync(path, { recursive: true, force: true });
}

export function ageMs(path: string, now = Date.now()): number {
	try {
		return now - statSync(path).mtimeMs;
	} catch {
		return 0;
	}
}

/** Temporary files left behind by a killed process. */
export function sweepTemps(dir: string, olderThanMs: number): void {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		if (name.includes(TEMP_MARK) && ageMs(join(dir, name)) > olderThanMs) rmSync(join(dir, name), { force: true });
	}
}

export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return codeOf(error) === "EPERM";
	}
}
