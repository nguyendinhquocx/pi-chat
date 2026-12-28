/**
 * File transfer (T5): send one file 1-1 (<=10 MB) as sealed 256 KiB chunks,
 * receive into the sender's inbox folder with a `.part` temp file, a size +
 * sha256 check and a no-overwrite link to the final name.
 *
 * A file receipt is only sent after the file is safely stored, so a full
 * inbox, a not-yet-approved card or a failed download can always be retried
 * from the blob that stays on the relay.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync,
	closeSync,
	copyFileSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
	constants,
} from "node:fs";
import { homedir } from "node:os";
import { open, realpath, stat, lstat } from "node:fs/promises";
import { join } from "node:path";
import { t } from "../i18n/index.ts";
import type { Peer, Card, CardHandler, FeatureFactory, RoomHost } from "../interfaces.ts";
import { loadCrypto } from "../protocol/crypto.ts";
import { randomId } from "../protocol/encoding.ts";
import { chunkCount, LIMITS, sealedChunkMax } from "../protocol/limits.ts";
import { sanitize } from "../protocol/sanitize.ts";
import { itemKey, type Item } from "../store/store.ts";
import { isAlive } from "../store/fs.ts";
import { fmtSize, fmtTime } from "../ui/render.ts";
import { isSensitive } from "../agent/shared-read.ts";

export class SensitiveFileError extends Error {
	constructor(message = t().files.sensitive) {
		super(message);
		this.name = "SensitiveFileError";
	}
}

export class InboxFullError extends Error {
	constructor(message = t().files.inboxFull) {
		super(message);
		this.name = "InboxFullError";
	}
}

const abortError = (): Error => {
	const error = new Error(t().error.aborted);
	error.name = "AbortError";
	return error;
};

/** Another window holds the download: reported to the owner, not an error. */
class BusyElsewhereError extends Error {}

const isAbort = (error: unknown): boolean =>
	error instanceof Error && error.name === "AbortError";

const checkAbort = (signal: AbortSignal): void => {
	if (signal.aborted) throw abortError();
};

// ---------------------------------------------------------------------------
// File names
// ---------------------------------------------------------------------------

const WINDOWS_RESERVED = new Set([
	"CON", "PRN", "AUX", "NUL",
	"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
	"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

/** Truncate to at most `max` chars, keeping the final extension when it is short. */
function fitName(name: string, max: number): string {
	if (name.length <= max) return name;
	const dot = name.lastIndexOf(".");
	if (dot > 0) {
		const ext = name.slice(dot);
		if (ext.length <= 11 && ext.length < max) return name.slice(0, max - ext.length) + ext;
	}
	return name.slice(0, max);
}

/**
 * Make a name sent by another machine safe to use inside the inbox:
 * basename on both `/` and `\`, forbidden chars (incl. `:`) and control/ANSI
 * sequences removed, trailing dots/spaces removed, Windows reserved device
 * names (judged on the segment before the FIRST dot) prefixed with `_`,
 * empty -> "file", at most 120 chars.
 */
export function sanitizeFileName(raw: unknown): string {
	let name = sanitize(typeof raw === "string" ? raw : "");
	name = name.split(/[\\/]/).pop() ?? "";
	name = name.replace(/[\u0000-\u001f\u007f<>"|?*:]/g, "");
	name = name.replace(/[. ]+$/, "");
	if (name.trim() === "") return "file";
	const firstStem = name.split(".")[0] ?? "";
	if (WINDOWS_RESERVED.has(firstStem.toUpperCase())) name = `_${name}`;
	name = name.replace(/[. ]+$/, "");
	if (name === "") return "file";
	return fitName(name, 120);
}

/** Candidate `n` for a destination name (0 = the name itself), always <= 120 chars. */
function destCandidate(base: string, n: number): string {
	if (n === 0) return base;
	const suffix = ` (${n})`;
	const dot = base.lastIndexOf(".");
	if (dot > 0) {
		const ext = base.slice(dot);
		const stemRoom = 120 - suffix.length - ext.length;
		if (stemRoom > 0) return fitName(base.slice(0, dot), stemRoom) + suffix + ext;
	}
	return fitName(base, 120 - suffix.length) + suffix;
}

export function stripPathQuotes(value: string): string {
	const trimmed = value.trim();
	if (trimmed.length >= 2) {
		const first = trimmed[0];
		const last = trimmed[trimmed.length - 1];
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
			return trimmed.slice(1, -1).trim();
		}
	}
	return trimmed;
}

/** The folder and name matter most when the owner decides. */
const tailOfPath = (path: string): string => {
	const clean = sanitize(path).replace(/\n/g, " ");
	return clean.length > 60 ? `…${clean.slice(-60)}` : clean;
};

const baseNameOf = (path: string): string => path.split(/[\\/]/).pop() ?? path;

// ---------------------------------------------------------------------------
// Sensitive files (judged on the real path, best effort)
// ---------------------------------------------------------------------------

/** True when the real path looks like it carries secrets. */
export function isSensitiveRealPath(real: string): boolean {
	// One list for both features: what the helper may not read is not sent without a second look either.
	if (isSensitive(real)) return true;
	const lower = real.replaceAll("\\", "/").toLowerCase();
	const home = homedir().replaceAll("\\", "/").toLowerCase();
	const base = lower.split("/").pop() ?? lower;
	if (base.startsWith(".env")) return true;
	if (base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".kdbx")) return true;
	if (base === "auth.json") return true;
	if (base.includes("credential")) return true;
	if (lower === `${home}/.ssh` || lower.startsWith(`${home}/.ssh/`)) return true;
	const piAgent = `${home}/.pi/agent`;
	if (lower === piAgent || lower.startsWith(`${piAgent}/`)) return true;
	return false;
}

// ---------------------------------------------------------------------------
// Inbox helpers
// ---------------------------------------------------------------------------

function assertNoSymlinkDir(dir: string): void {
	for (const candidate of [dir]) {
		try {
			if (lstatSync(candidate).isSymbolicLink()) {
				throw new Error(t().files.inboxLink(candidate));
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
	}
}

/** Total bytes of regular files under `root`; symlinks are never followed. */
function dirBytes(root: string): number {
	let total = 0;
	const stack = [root];
	while (stack.length > 0) {
		const dir = stack.pop()!;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const path = join(dir, entry.name);
			try {
				const st = lstatSync(path);
				if (st.isSymbolicLink()) continue;
				if (st.isDirectory()) stack.push(path);
				else if (st.isFile()) total += st.size;
			} catch {
				/* vanished mid-scan */
			}
		}
	}
	return total;
}

const PART_RE = /^\.part-(\d+)-/;

/** Delete `.part-<pid>-…` temp files whose pid is dead (called at startup). */
export function sweepPartFiles(storeRoot: string, alive: (pid: number) => boolean = isAlive): void {
	const inbox = join(storeRoot, "inbox");
	const scan = (dir: string): void => {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const match = PART_RE.exec(name);
			if (!match) continue;
			const pid = Number(match[1]);
			if (pid === process.pid) continue;
			try {
				if (!alive(pid)) rmSync(join(dir, name), { force: true });
			} catch {
				/* best effort */
			}
		}
	};
	scan(inbox);
	let subdirs: string[] = [];
	try {
		subdirs = readdirSync(inbox);
	} catch {
		return;
	}
	for (const name of subdirs) {
		const dir = join(inbox, name);
		try {
			const st = lstatSync(dir);
			if (st.isSymbolicLink() || !st.isDirectory()) continue;
		} catch {
			continue;
		}
		scan(dir);
	}
}

/** Place the temp file at a non-overwriting destination name; consumes the temp on success. */
function placeFile(temp: string, dir: string, base: string): string {
	for (let attempt = 0; attempt < 10_000; attempt++) {
		const dest = join(dir, destCandidate(base, attempt));
		try {
			linkSync(temp, dest);
			rmSync(temp, { force: true });
			return dest;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EEXIST") continue;
			if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EINVAL") {
				try {
					copyFileSync(temp, dest, constants.COPYFILE_EXCL);
					rmSync(temp, { force: true });
					return dest;
				} catch (copyError) {
					if ((copyError as NodeJS.ErrnoException).code === "EEXIST") continue;
					throw copyError;
				}
			}
			throw error;
		}
	}
	throw new Error(t().files.tooManyNames);
}

// ---------------------------------------------------------------------------
// Active transfers (so /no and shutdown() can cancel them)
// ---------------------------------------------------------------------------

interface ActiveTransfer<T> {
	controller: AbortController;
	promise: Promise<T>;
}

const activeSends = new Map<string, ActiveTransfer<SendFileResult>>();
const activeDownloads = new Map<string, ActiveTransfer<string>>();
const allControllers = new Set<AbortController>();

function linkSignal(controller: AbortController, signal?: AbortSignal): () => void {
	if (!signal) return () => undefined;
	if (signal.aborted) {
		controller.abort();
		return () => undefined;
	}
	const onAbort = () => controller.abort();
	signal.addEventListener("abort", onAbort, { once: true });
	return () => signal.removeEventListener("abort", onAbort);
}

const selfPub = (host: RoomHost): string | undefined => {
	try {
		return host.client.snapshot().peers.find((p) => p.self)?.pub;
	} catch {
		return undefined;
	}
};

const peerNameOf = (host: RoomHost, pub: string): string => {
	try {
		return host.client.snapshot().peers.find((p) => p.pub === pub)?.name ?? t().recent.otherMachine;
	} catch {
		return t().recent.otherMachine;
	}
};

const notify = (host: RoomHost, text: string, level?: "info" | "warning" | "error"): void => {
	try {
		host.ui.notify(text, level);
	} catch {
		/* UI gone */
	}
};

const live = (host: RoomHost, id: string, line: string | undefined): void => {
	try {
		host.ui.live(id, line);
	} catch {
		/* UI gone */
	}
};

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export interface SendFileOptions {
	/** "agent" files are always refused when sensitive; "human" needs `confirmSensitive`. */
	origin?: "human" | "agent";
	signal?: AbortSignal;
	/** Reuse this mid (the out_file card that approved this send). */
	mid?: string;
	/** Item of that card: no second card is made and `/no` on it cancels this send. */
	cardKey?: string;
	/** Set after the owner confirmed a sensitive file a second time (menu). */
	confirmSensitive?: boolean;
	/** The content the owner approved; anything else is not sent. */
	expectSha256?: string;
	onProgress?: (progress: { sent: number; total: number; pct: number }) => void;
}

export interface SendFileResult {
	mid: string;
	blobId: string;
	name: string;
	size: number;
	sha256: string;
	path: string;
}

const expectedChunkSize = (size: number, index: number): number =>
	size === 0 ? 0 : Math.min(LIMITS.chunkBytes, size - index * LIMITS.chunkBytes);

interface InspectedFile {
	realPath: string;
	size: number;
	name: string;
	sensitive: boolean;
}

async function inspectFile(input: string): Promise<InspectedFile> {
	const clean = stripPathQuotes(input);
	if (clean === "") throw new Error(t().files.noPath);
	let real: string;
	try {
		real = await realpath(clean);
	} catch {
		throw new Error(t().files.unreadable(clean));
	}
	const st = await stat(real).catch(() => {
		throw new Error(t().files.unreadable(clean));
	});
	if (!st.isFile()) throw new Error(t().files.notRegular(clean));
	if (st.size > LIMITS.fileBytes) {
		throw new Error(t().files.tooBig(fmtSize(st.size), fmtSize(LIMITS.fileBytes)));
	}
	return { realPath: real, size: st.size, name: sanitizeFileName(baseNameOf(real)), sensitive: isSensitiveRealPath(real) };
}

/** What the owner is shown when asked to approve: where the file really is and what is in it. */
export async function fileStamp(path: string): Promise<{ path: string; name: string; size: number; sha256: string }> {
	const info = await inspectFile(path);
	return { path: info.realPath, name: info.name, size: info.size, sha256: await sha256OfFile(info.realPath) };
}

async function sha256OfFile(path: string): Promise<string> {
	const hash = createHash("sha256");
	const handle = await open(path, "r");
	try {
		const buffer = Buffer.alloc(LIMITS.chunkBytes);
		let total = 0;
		for (;;) {
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > LIMITS.fileBytes) throw new Error(t().files.changed);
			hash.update(buffer.subarray(0, bytesRead));
		}
	} finally {
		await handle.close().catch(() => undefined);
	}
	return hash.digest("hex");
}

/** Abort a transfer when any window turns the room off or closes its item (`/no`). */
function watchCancel(host: RoomHost, key: string | undefined, controller: AbortController): () => void {
	const timer = setInterval(() => {
		if (cancelledElsewhere(host, key)) controller.abort();
	}, CANCEL_POLL_MS);
	timer.unref?.();
	return () => clearInterval(timer);
}

const CANCEL_POLL_MS = 250;

const cancelledElsewhere = (host: RoomHost, key: string | undefined): boolean =>
	host.store.group()?.enabled !== true || (key !== undefined && host.store.outcome(key) !== undefined);

/** A copy of exactly this file already saved by an earlier, interrupted download. */
/** The one point where a transfer and `/no` race: whoever creates the record first wins. */
function commit(host: RoomHost, key: string | undefined, controller: AbortController): number {
	if (cancelledElsewhere(host, key)) controller.abort();
	checkAbort(controller.signal);
	if (key === undefined) return 0;
	const ticket = host.store.claim(key, "commit");
	if (ticket === 0) {
		controller.abort();
		checkAbort(controller.signal);
	}
	return ticket;
}

/** An earlier download of these bytes may be under the name itself or a numbered variant of it. */
async function findSaved(dir: string, name: string, size: number, sha256: string): Promise<string | undefined> {
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot) : "";
	for (const entry of readdirSync(dir)) {
		const numbered = entry.startsWith(`${stem} (`) && entry.endsWith(ext) && /^ \(\d+\)$/.test(entry.slice(stem.length, entry.length - ext.length));
		if (entry !== name && !numbered) continue;
		const path = join(dir, entry);
		if (await alreadySaved(path, size, sha256)) return path;
	}
	return undefined;
}

async function alreadySaved(path: string, size: number, sha256: string): Promise<boolean> {
	const st = await lstat(path).catch(() => undefined);
	return !!st && st.isFile() && st.size === size && (await sha256OfFile(path)) === sha256;
}

/**
 * Upload one file to a peer and post the `file` mail. Every call uses a fresh
 * file key and blob id. When no mid is given, an `out_file` item (+ card, so
 * `/no` can cancel) is created before the upload and closed on success;
 * the agent flow passes the approved card's mid instead.
 */
export function sendFile(host: RoomHost, peerPub: string, path: string, opts: SendFileOptions = {}): Promise<SendFileResult> {
	const mid = opts.mid ?? randomId(16);
	const ownPub = selfPub(host);
	const key = opts.cardKey ?? (ownPub ? itemKey(ownPub, mid) : undefined);
	if (key) {
		const existing = activeSends.get(key);
		if (existing) return existing.promise;
	}
	const controller = new AbortController();
	allControllers.add(controller);
	let entry: ActiveTransfer<SendFileResult> | undefined;
	const promise = executeSend(host, peerPub, path, { ...opts, mid }, key, ownPub, controller).finally(() => {
		allControllers.delete(controller);
		if (key && entry && activeSends.get(key) === entry) activeSends.delete(key);
	});
	entry = { controller, promise };
	if (key) activeSends.set(key, entry);
	return promise;
}

async function executeSend(
	host: RoomHost,
	peerPub: string,
	path: string,
	opts: SendFileOptions & { mid: string },
	key: string | undefined,
	ownPub: string | undefined,
	controller: AbortController,
): Promise<SendFileResult> {
	const unlink = linkSignal(controller, opts.signal);
	const unwatch = watchCancel(host, key, controller);
	const signal = controller.signal;
	let inited = false;
	let blobId: string | undefined;
	try {
		checkAbort(signal);
		const origin = opts.origin ?? "human";
		const info = await inspectFile(path);
		if (info.sensitive && origin === "agent") {
			throw new SensitiveFileError(t().files.sensitiveAgent);
		}
		if (info.sensitive && !opts.confirmSensitive) {
			throw new SensitiveFileError();
		}
		checkAbort(signal);
		const crypto = await loadCrypto();
		const fileKey = crypto.newFileKey();
		blobId = randomId(16);
		const chunks = chunkCount(info.size);

		// First pass: sha256, so the out_file item created below carries the full file body.
		const preHash = createHash("sha256");
		{
			const pre = await open(info.realPath, "r");
			try {
				const buf = Buffer.alloc(LIMITS.chunkBytes);
				let remaining = info.size;
				while (remaining > 0) {
					checkAbort(signal);
					const want = Math.min(buf.length, remaining);
					const { bytesRead } = await pre.read(buf, 0, want, null);
					if (bytesRead === 0) throw new Error(t().files.changed);
					preHash.update(buf.subarray(0, bytesRead));
					remaining -= bytesRead;
				}
			} finally {
				await pre.close().catch(() => undefined);
			}
		}
		const knownSha256 = preHash.digest("hex");
		if (opts.expectSha256 !== undefined && opts.expectSha256 !== knownSha256) {
			throw new Error(t().files.changedAfterApproval);
		}

		let createdItem = false;
		if (!opts.cardKey && key && ownPub && !host.store.item(key)) {
			const now = Date.now();
			createdItem = host.store.addItem({
				key,
				kind: "out_file",
				from: ownPub,
				name: host.store.group()?.name ?? "",
				mid: opts.mid,
				seq: 0,
				ts: now,
				receivedAt: now,
				queued: false,
				expiresAt: now + LIMITS.mailTtlMs,
				data: {
				to: peerPub,
				path: stripPathQuotes(path),
				blobId,
				name: info.name,
				size: info.size,
				sha256: knownSha256,
				chunks,
				key: fileKey,
			},
			});
			if (createdItem) {
				try {
					host.store.ensureCard(key);
				} catch {
					/* card is a nicety here; the send still works */
				}
			}
		}

		await host.client.blobs.init(blobId, peerPub, info.size, chunks);
		inited = true;
		checkAbort(signal);

		const hash = createHash("sha256");
		let sent = 0;
		const handle = await open(info.realPath, "r");
		try {
			for (let index = 0; index < chunks; index++) {
				checkAbort(signal);
				const expected = expectedChunkSize(info.size, index);
				const plain = Buffer.alloc(expected);
				let offset = 0;
				while (offset < expected) {
					const { bytesRead } = await handle.read(plain, offset, expected - offset, null);
					if (bytesRead === 0) throw new Error(t().files.changed);
					offset += bytesRead;
				}
				hash.update(plain);
				const sealed = await crypto.sealChunk(fileKey, blobId, index, new Uint8Array(plain));
				checkAbort(signal);
				await host.client.blobs.put(blobId, index, sealed);
				sent += expected;
				opts.onProgress?.({ sent, total: info.size, pct: info.size === 0 ? 100 : Math.floor((sent / info.size) * 100) });
			}
		} finally {
			await handle.close().catch(() => undefined);
		}
		const after = await stat(info.realPath).catch(() => undefined);
		if (!after || after.size !== info.size) throw new Error(t().files.changed);
		checkAbort(signal);

		const sha256 = hash.digest("hex");
		if (sha256 !== knownSha256) throw new Error(t().files.changed);
		commit(host, key, controller);
		const result = await host.client.send(
			peerPub,
			{ type: "file", body: { blobId, name: info.name, size: info.size, sha256, chunks, key: fileKey } },
			{ preview: `file ${info.name}`, mid: opts.mid, blobId },
			signal,
		);
		// "waiting" is in the outbox too: nothing is left for a card to do.
		if (createdItem && key) host.store.close(key, result.status.state === "failed" ? "failed" : "sent");
		return { mid: result.mid, blobId, name: info.name, size: info.size, sha256, path: info.realPath };
	} catch (error) {
		// A card left open here would offer to send again with other rules; the owner starts over instead.
		if (!opts.cardKey && key && host.store.item(key)) host.store.close(key, "failed");
		if (inited && blobId) {
			try {
				host.client.blobs.abort(blobId);
			} catch {
				/* already gone */
			}
		}
		throw error;
	} finally {
		unwatch();
		unlink();
	}
}

// ---------------------------------------------------------------------------
// Receiving
// ---------------------------------------------------------------------------

export interface DownloadFileOptions {
	signal?: AbortSignal;
	onProgress?: (progress: { received: number; total: number; pct: number }) => void;
}

/**
 * Download the blob of a `file` item into `inbox/<sender>/`, claim step
 * `download` first (redoable: failures release the exact ticket). On success
 * the file is linked into place, the blob is marked done and only then the
 * receipt goes out and the item is closed. Returns the destination path.
 */
export function downloadFile(host: RoomHost, item: Item, opts: DownloadFileOptions = {}): Promise<string> {
	const existing = activeDownloads.get(item.key);
	if (existing) return existing.promise;
	const controller = new AbortController();
	allControllers.add(controller);
	let entry: ActiveTransfer<string> | undefined;
	const promise = executeDownload(host, item, opts, controller).finally(() => {
		allControllers.delete(controller);
		if (entry && activeDownloads.get(item.key) === entry) activeDownloads.delete(item.key);
	});
	entry = { controller, promise };
	activeDownloads.set(item.key, entry);
	return promise;
}

async function executeDownload(
	host: RoomHost,
	item: Item,
	opts: DownloadFileOptions,
	controller: AbortController,
): Promise<string> {
	const unlink = linkSignal(controller, opts.signal);
	const signal = controller.signal;
	const unwatch = watchCancel(host, item.key, controller);
	const liveId = `file-recv-${item.key}`;
	let temp: string | undefined;
	let claimedTicket = 0;
	let commitTicket = 0;
	try {
		const data = item.data ?? {};
		const { blobId, size, sha256, chunks, key } = data as {
			blobId?: unknown;
			name?: unknown;
			size?: unknown;
			sha256?: unknown;
			chunks?: unknown;
			key?: unknown;
		};
		if (
			typeof blobId !== "string" ||
			!/^[A-Za-z0-9_-]{22}$/.test(blobId) ||
			!Number.isSafeInteger(size) ||
			(size as number) < 0 ||
			(size as number) > LIMITS.fileBytes ||
			chunks !== chunkCount(size as number) ||
			typeof sha256 !== "string" ||
			!/^[0-9a-f]{64}$/.test(sha256) ||
			typeof key !== "string" ||
			!/^[A-Za-z0-9_-]{43}$/.test(key)
		) {
			throw new Error(t().files.badData);
		}
		const fileSize = size as number;
		const fileSha = sha256 as string;
		const fileChunks = chunks as number;
		const destName = sanitizeFileName(data.name);

		const inboxRoot = join(host.store.root, "inbox");
		const senderDir = host.store.inboxDir(item.name);
		assertNoSymlinkDir(inboxRoot);
		assertNoSymlinkDir(senderDir);
		mkdirSync(senderDir, { recursive: true });
		assertNoSymlinkDir(inboxRoot);
		assertNoSymlinkDir(senderDir);

		const finish = async (): Promise<void> => {
			// The receipt goes out only with the file safely stored; the blob is dropped last.
			try {
				await host.client.send(item.from, { type: "receipt", body: { of: item.mid } }, { preview: t().error.receipt(item.name) });
			} catch {
				/* the outbox record is what matters; it retries on reconnect */
			}
			host.store.close(item.key, "downloaded");
			try {
				host.client.blobs.done(blobId as string);
			} catch {
				/* blob expires on its own */
			}
		};
		const saved = await findSaved(senderDir, destName, fileSize, fileSha);
		if (saved !== undefined) {
			checkAbort(signal);
			await finish();
			return saved;
		}

		const senderBytes = dirBytes(senderDir);
		const totalBytes = dirBytes(inboxRoot);
		if (senderBytes + fileSize > LIMITS.inboxSenderBytes || totalBytes + fileSize > LIMITS.inboxBytes) {
			throw new InboxFullError();
		}

		checkAbort(signal);
		claimedTicket = host.store.claim(item.key, "download");
		if (claimedTicket === 0) throw new BusyElsewhereError(t().files.busyElsewhere);

		temp = join(senderDir, `.part-${process.pid}-${randomBytes(9).toString("hex")}`);
		const fd = openSync(temp, "wx");
		const hash = createHash("sha256");
		let received = 0;
		try {
			const crypto = await loadCrypto();
			for (let index = 0; index < fileChunks; index++) {
				checkAbort(signal);
				const sealed = await host.client.blobs.get(blobId as string, index);
				const expected = expectedChunkSize(fileSize, index);
				if (sealed.length > sealedChunkMax(fileSize, index)) {
					throw new Error(t().files.chunkTooBig(index));
				}
				// The chunk nonce binds blob id + index, so swapped/missing pieces fail here.
				const plain = await crypto.openChunk(key as string, blobId as string, index, sealed);
				if (plain.length !== expected) {
					throw new Error(t().files.chunkWrong(index));
				}
				if (expected > 0) writeFileSync(fd, plain);
				hash.update(plain);
				received += plain.length;
				const pct = fileSize === 0 ? 100 : Math.floor((received / fileSize) * 100);
				opts.onProgress?.({ received, total: fileSize, pct });
				live(host, liveId, t().files.receiving(destName, pct));
			}
			if (received !== fileSize) throw new Error(t().files.wrongSize);
			if (hash.digest("hex") !== fileSha) throw new Error(t().files.wrongHash);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		checkAbort(signal);
		commitTicket = commit(host, item.key, controller);

		const dest = placeFile(temp, senderDir, destName);
		temp = undefined;
		await finish();
		return dest;
	} catch (error) {
		if (temp) {
			try {
				unlinkSync(temp);
			} catch {
				/* already gone */
			}
		}
		if (commitTicket > 0) host.store.release(item.key, "commit", commitTicket);
		if (claimedTicket > 0) host.store.release(item.key, "download", claimedTicket);
		throw error;
	} finally {
		live(host, liveId, undefined);
		unwatch();
		unlink();
	}
}

// ---------------------------------------------------------------------------
// Menu: Gửi file
// ---------------------------------------------------------------------------

/** Send one file the owner chose, then the note as a message; one line in the transcript. */
async function shareFile(host: RoomHost, peer: Peer, path: string, note = "", confirmSensitive = false): Promise<boolean> {
	const liveId = `file-send-${randomId(6)}`;
	try {
		const result = await sendFile(host, peer.pub, path, {
			origin: "human",
			expectSha256: await sha256OfFile(path),
			confirmSensitive,
			onProgress: ({ pct }) => live(host, liveId, t().files.sending(baseNameOf(path), pct)),
		});
		if (note) await host.client.send(peer.pub, { type: "chat", body: { text: note, room: false } }, { preview: note });
		try {
			host.ui.entry({
				direction: "out",
				title: t().files.sentLine(peer.name, fmtTime(Date.now()), result.name),
				body: note ? `${note}\n${result.path}` : result.path,
				ts: Date.now(),
			});
		} catch {
			/* no session yet */
		}
		return true;
	} catch (error) {
		if (isAbort(error)) notify(host, t().files.sendCancelled, "warning");
		else notify(host, error instanceof Error ? error.message : String(error), "error");
		return false;
	} finally {
		live(host, liveId, undefined);
	}
}

const MAX_BATCH = 10;

/**
 * One path, or several as a terminal writes them when files are dropped on it: separated by
 * spaces, quoted when they contain one. A whole line naming an existing file is that one file.
 */
export function splitPaths(typed: string): string[] {
	const whole = stripPathQuotes(typed);
	if (existsSync(whole)) return [whole];
	const parts = [...typed.matchAll(/"([^"]+)"|'([^']+)'|([^\s;]+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
	return parts.length > 1 ? parts : [whole];
}

async function sendMenu(host: RoomHost): Promise<void | "close"> {
	// Recipient, then path: Esc goes back one step, a bad path asks again.
	for (;;) {
		const others = host.client.snapshot().peers.filter((p) => !p.self);
		if (others.length === 0) {
			notify(host, t().compose.noOthers, "warning");
			return;
		}
		const label = (p: (typeof others)[number]) => `${p.name} · ${p.online ? "online" : "offline"}`;
		const picked = await host.ui.select(t().files.recipient, others.map(label), "file-to");
		if (!picked) return;
		const peer = others.find((p) => label(p) === picked) ?? others.find((p) => p.name === picked.split(" · ")[0]);
		if (!peer) return;
		let problem = "";
		for (;;) {
			const rawPath = await host.ui.input(`${problem}${t().files.pathPrompt(peer.name)}`);
			if (rawPath === undefined) break;
			const cleanPath = stripPathQuotes(rawPath);
			if (cleanPath === "") continue;

			// Every file is checked before the first one leaves.
			const chosen: InspectedFile[] = [];
			try {
				const paths = splitPaths(rawPath);
				if (paths.length > MAX_BATCH) throw new Error(t().files.tooMany(MAX_BATCH));
				for (const path of paths) chosen.push(await inspectFile(path));
			} catch (error) {
				problem = `${error instanceof Error ? error.message : String(error)}\n`;
				notify(host, problem.trim(), "error");
				continue;
			}
			problem = "";

			let refused = false;
			for (const info of chosen) {
				if (!info.sensitive || refused) continue;
				notify(host, t().files.sensitiveWarning, "warning");
				refused = !(await host.ui.confirm(t().files.sensitiveTitle, t().files.sensitiveConfirm(info.realPath, peer.name)));
			}
			if (refused) {
				notify(host, t().files.sensitiveStopped);
				continue;
			}
			const label = chosen.length === 1 ? chosen[0]!.name : t().files.count(chosen.length);
			const total = chosen.reduce((sum, info) => sum + info.size, 0);
			const note = await host.ui.input(t().files.notePrompt(label, fmtSize(total), peer.name));
			if (note === undefined) continue;
			for (const [index, info] of chosen.entries()) {
				// The note goes with the first file; a failure stops the rest.
				if (!(await shareFile(host, peer, info.realPath, index === 0 ? note.trim() : "", info.sensitive))) return;
			}
			return "close";
		}
	}
}

// ---------------------------------------------------------------------------
// Feature: card handlers, onItem, menu, shutdown
// ---------------------------------------------------------------------------

export const createFilesFeature: FeatureFactory = (host) => {
	try {
		sweepPartFiles(host.store.root);
	} catch {
		/* startup cleanup must never block the feature */
	}

	const fileHandler: CardHandler = {
		kinds: ["file"],
		describe(card: Card): string[] {
			const data = card.item.data ?? {};
			const mode = host.store.group()?.approvals.file ?? "auto";
			const lines = [
				t().card.file(card.number, card.item.name, sanitizeFileName(data.name), fmtSize(Number(data.size ?? 0))),
			];
			lines.push(
				activeDownloads.has(card.item.key)
					? t().files.downloading(card.number)
					: t().files.receiveHint(card.number, mode === "confirm"),
			);
			return lines;
		},
		async approve(card: Card): Promise<string | undefined> {
			if (host.store.outcome(card.item.key) !== undefined) return t().files.doneElsewhere;
			try {
				const dest = await downloadFile(host, card.item);
				return t().files.received(sanitizeFileName(card.item.data?.name), dest);
			} catch (error) {
				if (isAbort(error)) throw error;
				if (error instanceof BusyElsewhereError) return error.message;
				throw error;
			}
		},
		async deny(card: Card): Promise<string | undefined> {
			if (host.store.claim(card.item.key, "commit") === 0) return t().files.tooLate;
			activeDownloads.get(card.item.key)?.controller.abort();
			const closed = host.store.close(card.item.key, "denied");
			return closed ? t().files.receiveCancelled(card.item.name) : t().files.doneElsewhere;
		},
	};

	const outFileHandler: CardHandler = {
		kinds: ["out_file"],
		describe(card: Card): string[] {
			const data = card.item.data ?? {};
			const toName = peerNameOf(host, String(data.to ?? ""));
			const name = sanitizeFileName(data.name ?? baseNameOf(String(data.path ?? "file")));
			if (activeSends.has(card.item.key)) {
				return [t().files.outSending(card.number, name, toName)];
			}
			return [
				t().files.outCard(card.number, name, toName, data.size ? fmtSize(Number(data.size)) : ""),
				t().files.outPath(tailOfPath(String(data.path ?? ""))),
				t().files.outHint(card.number),
			];
		},
		async approve(card: Card): Promise<string | undefined> {
			if (host.store.outcome(card.item.key) !== undefined) return t().files.doneElsewhere;
			const data = card.item.data ?? {};
			const toName = peerNameOf(host, String(data.to ?? ""));
			const running = activeSends.get(card.item.key);
			if (running) {
				const res = await running.promise;
				return t().files.sent(res.name, toName);
			}
			if (host.store.claim(card.item.key, "send") === 0) return t().files.doneElsewhere;
			try {
				const res = await sendFile(host, String(data.to ?? ""), String(data.path ?? ""), {
					origin: "agent",
					mid: card.item.mid,
					cardKey: card.item.key,
					expectSha256: String(data.sha256 ?? ""),
				});
				host.store.close(card.item.key, "sent");
				return t().files.sent(res.name, toName);
			} catch (error) {
				host.store.close(card.item.key, "failed");
				throw error;
			}
		},
		async deny(card: Card): Promise<string | undefined> {
			if (host.store.claim(card.item.key, "commit") === 0) return t().files.tooLate;
			activeSends.get(card.item.key)?.controller.abort();
			const closed = host.store.close(card.item.key, "denied");
			return closed ? t().files.sendCancelled : t().files.doneElsewhere;
		},
	};

	return {
		cards: [fileHandler, outFileHandler],
		share: (peer, path, note) => shareFile(host, peer, path, note),
		onItem: async (item: Item): Promise<void> => {
			if (item.kind !== "file") return;
			if (host.store.outcome(item.key) !== undefined) return;
			const mode = host.store.group()?.approvals.file ?? host.client.snapshot().approvals.file;
			if (mode === "confirm") {
				try {
					host.store.ensureCard(item.key);
				} catch {
					/* the client already ensures the card */
				}
				return;
			}
			try {
				const dest = await downloadFile(host, item);
				try {
					host.ui.entry({
						direction: "note",
						title: t().files.receivedFrom(sanitizeFileName(item.data?.name), item.name),
						body: dest,
						ts: Date.now(),
					});
				} catch {
					/* no session yet */
				}
			} catch (error) {
				if (isAbort(error)) return;
				const message = error instanceof Error ? error.message : String(error);
				notify(host, message, error instanceof InboxFullError ? "warning" : "error");
			}
		},
		menu: [
			{
				get label() {
					return t().menu.sendFile;
				},
				order: 20,
				visible: () => host.store.group()?.enabled === true,
				run: () => sendMenu(host),
			},
		],
		shutdown(): void {
			for (const controller of [...allControllers]) {
				try {
					controller.abort();
				} catch {
					/* already done */
				}
			}
		},
	};
};
