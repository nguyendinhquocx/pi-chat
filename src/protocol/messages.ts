/** What travels inside the encrypted part of a mailbox item, and how it is checked on arrival. */
import type { ClientCrypto, Identity } from "./crypto.ts";
import { canonicalBytes, fromUtf8, type Json, utf8 } from "./encoding.ts";
import { chunkCount, LIMITS } from "./limits.ts";
import { sanitize, sanitizeLine } from "./sanitize.ts";

/** `cancel` travels from the asking machine, every other code from the working one. */
export const TASK_CODES = ["started", "done", "refused", "busy", "stopped", "interrupted", "withheld", "disabled", "cancel"] as const;
export type TaskCode = (typeof TASK_CODES)[number];

export type Message =
	| { type: "chat"; body: { text: string; room: boolean } }
	| { type: "receipt"; body: { of: string } }
	| { type: "ask"; body: { question: string } }
	| { type: "answer"; body: { of: string; ok: boolean; text: string; by: "agent" | "human" } }
	| { type: "file"; body: { blobId: string; name: string; size: number; sha256: string; chunks: number; key: string } }
	/** "Do this on your machine". Its `mid` is the id of the task. */
	| { type: "task"; body: { text: string } }
	/** Fixed codes only: nothing written by a model or a command leaves before the owner approves. */
	| { type: "task_state"; body: { of: string; state: TaskCode } }
	| { type: "task_result"; body: { of: string; complete: boolean; text: string; changed: string[]; files: string[] } };

export type MessageType = Message["type"];

export type Mail = Message & {
	v: 1;
	groupId: string;
	from: string;
	to: string;
	mid: string;
	ts: number;
};

export type OpenFailure = "decrypt" | "format" | "mismatch" | "not_member" | "stale" | "clock";

export type OpenResult = { ok: true; mail: Mail } | { ok: false; reason: OpenFailure };

export const ID = /^[A-Za-z0-9_-]{22}$/;

export function sealMail(crypto: ClientCrypto, identity: Identity, mail: Mail): string {
	return crypto.seal(identity, mail.to, canonicalBytes(mail as unknown as Json));
}

export interface OpenContext {
	groupId: string;
	/** Outer fields the relay reported; the encrypted copy must match them. */
	from: string;
	mid: string;
	isMember(pub: string): boolean;
	now?: number;
}

export function openMail(crypto: ClientCrypto, identity: Identity, sealed: string, context: OpenContext): OpenResult {
	let raw: any;
	let plain: Uint8Array;
	try {
		plain = crypto.open(identity, context.from, sealed);
	} catch {
		return { ok: false, reason: "decrypt" };
	}
	try {
		raw = JSON.parse(fromUtf8(plain));
	} catch {
		return { ok: false, reason: "format" };
	}
	if (raw?.v !== 1) return { ok: false, reason: "format" };
	// The id becomes a file name on this machine.
	if (!ID.test(context.mid)) return { ok: false, reason: "format" };
	// A box between two keys opens in both directions, so direction is checked explicitly.
	if (raw.groupId !== context.groupId || raw.from !== context.from || raw.to !== identity.pub || raw.mid !== context.mid) {
		return { ok: false, reason: "mismatch" };
	}
	if (!context.isMember(context.from)) return { ok: false, reason: "not_member" };
	const now = context.now ?? Date.now();
	if (!Number.isSafeInteger(raw.ts)) return { ok: false, reason: "format" };
	if (raw.ts < now - LIMITS.messageMaxAgeMs) return { ok: false, reason: "stale" };
	if (raw.ts > now + LIMITS.messageFutureMs) return { ok: false, reason: "clock" };
	const message = cleanMessage(raw.type, raw.body);
	if (!message) return { ok: false, reason: "format" };
	return {
		ok: true,
		mail: { v: 1, groupId: raw.groupId, from: raw.from, to: raw.to, mid: raw.mid, ts: raw.ts, ...message },
	};
}

/** Validate shape and size, and strip control characters from every string another machine wrote. */
export function cleanMessage(type: unknown, body: any): Message | null {
	if (!body || typeof body !== "object") return null;
	const text = (value: unknown): value is string => typeof value === "string" && utf8(value).length <= LIMITS.textBytes;
	const id = (value: unknown): value is string => typeof value === "string" && ID.test(value);
	switch (type) {
		case "chat":
			if (!text(body.text) || typeof body.room !== "boolean") return null;
			return { type, body: { text: sanitize(body.text), room: body.room } };
		case "receipt":
			return id(body.of) ? { type, body: { of: body.of } } : null;
		case "ask":
			return text(body.question) ? { type, body: { question: sanitize(body.question) } } : null;
		case "answer":
			if (!id(body.of) || typeof body.ok !== "boolean" || !text(body.text)) return null;
			if (body.by !== "agent" && body.by !== "human") return null;
			return { type, body: { of: body.of, ok: body.ok, text: sanitize(body.text), by: body.by } };
		case "file": {
			const { blobId, name, size, sha256, chunks, key } = body;
			if (!id(blobId) || typeof name !== "string" || name.length > 1024) return null;
			if (!Number.isSafeInteger(size) || size < 0 || size > LIMITS.fileBytes) return null;
			if (chunks !== chunkCount(size)) return null;
			if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return null;
			if (typeof key !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(key)) return null;
			return { type, body: { blobId, name: sanitizeLine(name, 512), size, sha256, chunks, key } };
		}
		case "task":
			return text(body.text) && body.text.trim() !== "" ? { type, body: { text: sanitize(body.text) } } : null;
		case "task_state":
			return id(body.of) && TASK_CODES.includes(body.state) ? { type, body: { of: body.of, state: body.state } } : null;
		case "task_result": {
			const names = (value: unknown, count: number): value is string[] =>
				Array.isArray(value) && value.length <= count && value.every((entry) => typeof entry === "string" && entry.length <= 1024);
			if (!id(body.of) || typeof body.complete !== "boolean" || !text(body.text)) return null;
			if (!names(body.changed, LIMITS.taskChanged) || !names(body.files, LIMITS.taskFiles)) return null;
			const clean = (list: string[]) => list.map((entry) => sanitizeLine(entry, 512));
			return { type, body: { of: body.of, complete: body.complete, text: sanitize(body.text), changed: clean(body.changed), files: clean(body.files) } };
		}
		default:
			return null;
	}
}
