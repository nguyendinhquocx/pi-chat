/**
 * Append-only, hash-chained membership log. The relay stores it, every client re-verifies it.
 */
import { b64, canonicalBytes, type Json, sha256 } from "./encoding.ts";
import { LIMITS } from "./limits.ts";
import { isName } from "./sanitize.ts";
import { recordPayload, type SignatureVerifier } from "./verify.ts";

export type MembershipRecord =
	| { kind: "genesis"; seq: 0; prev: ""; groupId: string; pub: string; name: string; salt: string; ts: number }
	| { kind: "member_add"; seq: number; prev: string; pub: string; name: string; ts: number }
	| { kind: "member_remove"; seq: number; prev: string; pub: string; ts: number }
	| { kind: "member_leave"; seq: number; prev: string; pub: string; ts: number };

export interface SignedRecord {
	record: MembershipRecord;
	sig: string;
}

export interface Membership {
	groupId: string;
	owner: string;
	/** pub -> name, current members only */
	members: Record<string, string>;
	head: { seq: number; hash: string };
}

export class MembershipError extends Error {}

const PUB = /^[A-Za-z0-9_-]{43}$/;

export async function groupIdOf(ownerPub: string, salt: string): Promise<string> {
	return b64(await sha256(canonicalBytes(["pir-group-v1", ownerPub, salt])));
}

export async function recordHash(signed: SignedRecord): Promise<string> {
	return b64(await sha256(canonicalBytes({ record: signed.record as unknown as Json, sig: signed.sig })));
}

function fail(reason: string): never {
	throw new MembershipError(reason);
}

/** Apply one record on top of `state` (null for genesis). Returns the new state. */
export async function applyRecord(
	state: Membership | null,
	signed: SignedRecord,
	verifier: SignatureVerifier,
): Promise<Membership> {
	const record = signed?.record;
	if (!record || typeof signed.sig !== "string") fail("malformed record");
	if (!PUB.test(record.pub) || !Number.isSafeInteger(record.ts)) fail("malformed record");
	const signedBy = async (pub: string) =>
		(await verifier.verify(pub, recordPayload(record as unknown as Json), signed.sig)) || fail("bad signature");

	if (state === null) {
		if (record.kind !== "genesis" || record.seq !== 0 || record.prev !== "") fail("log must start with genesis");
		if (!isName(record.name)) fail("bad name");
		if (record.groupId !== (await groupIdOf(record.pub, record.salt))) fail("group id mismatch");
		await signedBy(record.pub);
		return {
			groupId: record.groupId,
			owner: record.pub,
			members: { [record.pub]: record.name },
			head: { seq: 0, hash: await recordHash(signed) },
		};
	}

	if (record.kind === "genesis") fail("second genesis");
	if (record.seq !== state.head.seq + 1 || record.prev !== state.head.hash) fail("chain broken");
	const members = { ...state.members };
	switch (record.kind) {
		case "member_add":
			if (members[record.pub] !== undefined) fail("already a member");
			if (!isName(record.name) || Object.values(members).includes(record.name)) fail("bad or duplicate name");
			if (Object.keys(members).length >= LIMITS.members) fail("group full");
			await signedBy(state.owner);
			members[record.pub] = record.name;
			break;
		case "member_remove":
			if (members[record.pub] === undefined || record.pub === state.owner) fail("cannot remove");
			await signedBy(state.owner);
			delete members[record.pub];
			break;
		case "member_leave":
			if (members[record.pub] === undefined || record.pub === state.owner) fail("cannot leave");
			await signedBy(record.pub);
			delete members[record.pub];
			break;
		default:
			fail("unknown record kind");
	}
	return { ...state, members, head: { seq: record.seq, hash: await recordHash(signed) } };
}

/** Verify a whole log and check it belongs to the expected group and owner. */
export async function verifyLog(
	log: SignedRecord[],
	expected: { groupId: string; owner: string },
	verifier: SignatureVerifier,
): Promise<Membership> {
	let state: Membership | null = null;
	for (const signed of log) state = await applyRecord(state, signed, verifier);
	if (!state) fail("empty log");
	if (state.groupId !== expected.groupId || state.owner !== expected.owner) fail("wrong group or owner");
	return state;
}
