/** Invite code and the proof that a joining machine holds it. The secret never reaches the relay. */
import { b64, canonicalBytes, fromUtf8, unb64 } from "./encoding.ts";

export interface Invite {
	relayUrl: string;
	groupId: string;
	ownerPub: string;
	inviteId: string;
	secret: string;
	expiresAt: number;
}

export type InviteProblem = "format" | "expired" | "relay_url";

export class InviteError extends Error {
	readonly problem: InviteProblem;
	constructor(problem: InviteProblem) {
		super(`invite ${problem}`);
		this.problem = problem;
	}
}

const PREFIX = "pir1:";

/** Only TLS relays, plus plain ws on this machine for tests. */
export function isRelayUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
		if (parsed.protocol === "wss:") return true;
		return parsed.protocol === "ws:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
	} catch {
		return false;
	}
}

export function encodeInvite(invite: Invite): string {
	return PREFIX + b64(canonicalBytes({ ...invite }));
}

export function decodeInvite(code: string, now = Date.now()): Invite {
	const compact = code.replace(/\s+/g, "");
	let data: Partial<Invite>;
	try {
		if (!compact.startsWith(PREFIX)) throw new Error("prefix");
		data = JSON.parse(fromUtf8(unb64(compact.slice(PREFIX.length))));
	} catch {
		throw new InviteError("format");
	}
	const { relayUrl, groupId, ownerPub, inviteId, secret, expiresAt } = data ?? {};
	const id = (value: unknown, length: number) => typeof value === "string" && value.length === length && /^[A-Za-z0-9_-]+$/.test(value);
	if (typeof relayUrl !== "string" || !id(groupId, 43) || !id(ownerPub, 43) || !id(inviteId, 22) || !id(secret, 43)) {
		throw new InviteError("format");
	}
	if (!Number.isSafeInteger(expiresAt)) throw new InviteError("format");
	if (!isRelayUrl(relayUrl)) throw new InviteError("relay_url");
	if ((expiresAt as number) <= now) throw new InviteError("expired");
	return { relayUrl, groupId, ownerPub, inviteId, secret, expiresAt } as Invite;
}

const macPayload = (invite: Omit<Invite, "secret" | "relayUrl">, pub: string, name: string) =>
	canonicalBytes(["pir-join-v1", invite.groupId, invite.inviteId, invite.ownerPub, pub, name, invite.expiresAt]);

const hmacKey = (secret: string) =>
	crypto.subtle.importKey("raw", unb64(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

export async function joinMac(invite: Invite, pub: string, name: string): Promise<string> {
	const mac = await crypto.subtle.sign("HMAC", await hmacKey(invite.secret), macPayload(invite, pub, name));
	return b64(new Uint8Array(mac));
}

export async function checkJoinMac(invite: Invite, pub: string, name: string, mac: string): Promise<boolean> {
	try {
		return await crypto.subtle.verify("HMAC", await hmacKey(invite.secret), unb64(mac), macPayload(invite, pub, name));
	} catch {
		return false;
	}
}
