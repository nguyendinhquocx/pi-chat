/**
 * Wire frames. JSON text over one WebSocket per window at `<relayUrl>/g/<groupId>`.
 * The relay validates everything a client sends with `parseClientFrame`; the client does the same
 * with `parseRelayFrame` because the relay is not trusted either.
 *
 * Liveness: the client sends the text "ping", the relay auto-responds "pong".
 *
 * Sequences (C = client, R = relay):
 *   connect      R challenge
 *   new group    C create -> R created, then C auth on the same connection
 *   member       C auth -> R auth_ok, then R pushes mail when this window is the active one
 *   new machine  C join -> R join_hold | join_reject | error, later R welcome; then reconnect and auth
 */
import { utf8 } from "./encoding.ts";
import { LIMITS } from "./limits.ts";
import type { SignedRecord } from "./membership.ts";

export type ErrorCode =
	| "bad_frame"
	| "bad_auth"
	| "bad_token"
	| "not_member"
	| "not_owner"
	| "no_group"
	| "group_exists"
	| "stale_head"
	| "bad_record"
	| "mailbox_full"
	| "mid_conflict"
	| "storage"
	| "rate_limited"
	| "too_large"
	| "invite_invalid"
	| "invite_expired"
	| "invite_busy"
	| "owner_offline"
	| "blob_unknown";

export type ClientFrame =
	| { t: "create"; token: string; ownerPub: string; salt: string; genesis: SignedRecord }
	| { t: "auth"; pub: string; sig: string; seq: number; hash?: string }
	| { t: "join"; requestId: string; inviteId: string; pub: string; name: string; mac: string; sig: string }
	| { t: "invite_open"; inviteId: string; expiresAt: number }
	| { t: "invite_cancel"; inviteId: string }
	| { t: "join_hold"; requestId: string }
	| { t: "join_drop"; requestId: string }
	| { t: "join_reject"; requestId: string }
	| { t: "welcome"; requestId: string }
	| { t: "member_append"; record: SignedRecord }
	| { t: "focus" }
	| { t: "post"; mid: string; to: string; sealed: string; rcpt?: boolean; blobId?: string }
	| { t: "ack"; from: string; mid: string }
	| { t: "blob_init"; blobId: string; to: string; size: number; chunks: number }
	| { t: "blob_put"; blobId: string; n: number; data: string }
	| { t: "blob_get"; blobId: string; n: number }
	| { t: "blob_abort"; blobId: string }
	| { t: "blob_done"; blobId: string };

export type RelayFrame =
	| { t: "challenge"; nonce: string; connId: string }
	| { t: "created" }
	| {
			t: "auth_ok";
			/** Records after the client's `seq`; the whole log when `hash` did not match. */
			records: SignedRecord[];
			headSeq: number;
			headHash: string;
			online: string[];
			active: boolean;
			pending: number;
	  }
	| { t: "active"; active: boolean }
	| { t: "presence"; pub: string; online: boolean }
	| {
			t: "mail";
			mid: string;
			from: string;
			seq: number;
			sealed: string;
			queued: boolean;
			rcpt?: boolean;
			blobId?: string;
	  }
	| { t: "notify"; count: number }
	| { t: "stored"; mid: string; seq: number; expiresAt: number }
	| { t: "member"; record: SignedRecord }
	| { t: "invite_ok"; inviteId: string }
	| {
			t: "join_request";
			requestId: string;
			inviteId: string;
			pub: string;
			name: string;
			mac: string;
			sig: string;
			nonce: string;
			connId: string;
	  }
	| { t: "join_cancelled"; requestId: string }
	| { t: "join_hold"; expiresAt: number }
	| { t: "join_reject" }
	| { t: "welcome"; records: SignedRecord[] }
	| { t: "blob_ready"; blobId: string }
	| { t: "blob_ack"; blobId: string; n: number }
	| { t: "blob"; blobId: string; n: number; data: string }
	/** `ref` is the mid, blobId, requestId or inviteId the failed frame was about. */
	| { t: "error"; code: ErrorCode; ref?: string };

/** `id` = 16 random bytes, `pub` = 32 bytes, both base64url. They end up in file names and storage keys. */
type Kind = "str" | "id" | "pub" | "int" | "bool" | "obj" | "arr";
type Shape = Record<string, Kind | `${Kind}?`>;

const CLIENT: Record<ClientFrame["t"], Shape> = {
	create: { token: "str", ownerPub: "pub", salt: "str", genesis: "obj" },
	auth: { pub: "pub", sig: "str", seq: "int", hash: "str?" },
	join: { requestId: "id", inviteId: "id", pub: "pub", name: "str", mac: "str", sig: "str" },
	invite_open: { inviteId: "id", expiresAt: "int" },
	invite_cancel: { inviteId: "id" },
	join_hold: { requestId: "id" },
	join_drop: { requestId: "id" },
	join_reject: { requestId: "id" },
	welcome: { requestId: "id" },
	member_append: { record: "obj" },
	focus: {},
	post: { mid: "id", to: "pub", sealed: "str", rcpt: "bool?", blobId: "id?" },
	ack: { from: "pub", mid: "id" },
	blob_init: { blobId: "id", to: "pub", size: "int", chunks: "int" },
	blob_put: { blobId: "id", n: "int", data: "str" },
	blob_get: { blobId: "id", n: "int" },
	blob_abort: { blobId: "id" },
	blob_done: { blobId: "id" },
};

const RELAY: Record<RelayFrame["t"], Shape> = {
	challenge: { nonce: "str", connId: "str" },
	created: {},
	auth_ok: { records: "arr", headSeq: "int", headHash: "str", online: "arr", active: "bool", pending: "int" },
	active: { active: "bool" },
	presence: { pub: "pub", online: "bool" },
	mail: { mid: "id", from: "pub", seq: "int", sealed: "str", queued: "bool", rcpt: "bool?", blobId: "id?" },
	notify: { count: "int" },
	stored: { mid: "id", seq: "int", expiresAt: "int" },
	member: { record: "obj" },
	invite_ok: { inviteId: "id" },
	join_request: { requestId: "id", inviteId: "id", pub: "pub", name: "str", mac: "str", sig: "str", nonce: "str", connId: "str" },
	join_cancelled: { requestId: "id" },
	join_hold: { expiresAt: "int" },
	join_reject: {},
	welcome: { records: "arr" },
	blob_ready: { blobId: "id" },
	blob_ack: { blobId: "id", n: "int" },
	blob: { blobId: "id", n: "int", data: "str" },
	error: { code: "str", ref: "str?" },
};

function matches(value: unknown, kind: Kind): boolean {
	switch (kind) {
		case "str":
			return typeof value === "string";
		case "id":
			return typeof value === "string" && /^[A-Za-z0-9_-]{22}$/.test(value);
		case "pub":
			return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
		case "int":
			return Number.isSafeInteger(value);
		case "bool":
			return typeof value === "boolean";
		case "obj":
			return typeof value === "object" && value !== null && !Array.isArray(value);
		case "arr":
			return Array.isArray(value);
	}
}

/** Returns a frame with only the declared fields, or null. */
function parse(shapes: Record<string, Shape>, text: string): any {
	// The limit is in bytes; a string is at most three bytes per UTF-16 unit.
	if (text.length > LIMITS.frameBytes || (text.length * 3 > LIMITS.frameBytes && utf8(text).length > LIMITS.frameBytes)) return null;
	let raw: any;
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	if (!raw || typeof raw.t !== "string" || !Object.hasOwn(shapes, raw.t)) return null;
	const frame: Record<string, unknown> = { t: raw.t };
	for (const [key, spec] of Object.entries(shapes[raw.t]!)) {
		const optional = spec.endsWith("?");
		const value = raw[key];
		if (value === undefined && optional) continue;
		if (!matches(value, spec.replace("?", "") as Kind)) return null;
		frame[key] = value;
	}
	return frame;
}

export const parseClientFrame = (text: string): ClientFrame | null => parse(CLIENT, text);
export const parseRelayFrame = (text: string): RelayFrame | null => parse(RELAY, text);
export const encodeFrame = (frame: ClientFrame | RelayFrame): string => JSON.stringify(frame);
