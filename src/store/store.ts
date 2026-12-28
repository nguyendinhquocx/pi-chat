/**
 * The machine's local state under one directory, shared by every Pi/Li window.
 * Nothing here is rewritten in place; see `fs.ts`.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { t } from "../i18n/index.ts";
import type { ClientCrypto, Identity } from "../protocol/crypto.ts";
import type { TaskCode } from "../protocol/messages.ts";
import { LIMITS } from "../protocol/limits.ts";
import { isName } from "../protocol/sanitize.ts";
import type { SignedRecord } from "../protocol/membership.ts";
import { ageMs, createRecord, isAlive, listNames, readRecord, removeDir, removeRecord, sweepTemps } from "./fs.ts";

export type ApprovalKey = "ask" | "answer" | "file";
export type Approval = "auto" | "confirm";

export interface GroupState {
	relayUrl: string;
	groupId: string;
	ownerPub: string;
	salt: string;
	/** This machine's name in the group. */
	name: string;
	/** false = `/chat off`: stay disconnected, mail waits on the relay. */
	enabled: boolean;
	approvals: Record<ApprovalKey, Approval>;
	/** Folders the helper may read besides the open one; the home folder when never set. */
	readRoots?: string[];
	/** Task delegation, both directions. Missing = off. */
	tasks?: boolean;
	/** Open invites; only the owner machine has any. */
	invites: { inviteId: string; secret: string; expiresAt: number }[];
	log: SignedRecord[];
}

export type ItemKind =
	| "chat" | "ask" | "answer" | "file" | "join" | "out_ask" | "out_file"
	/** From another machine: a task, a status code, a finished task. */
	| "task" | "task_state" | "task_result"
	/** Local cards: a task our agent wants to send, a result waiting to leave this machine. */
	| "out_task" | "out_result";

export interface Item {
	/** Unique per sender and message, safe as a file name. */
	key: string;
	kind: ItemKind;
	/** Public key of the other machine. */
	from: string;
	/** Their name at the time, already sanitized. */
	name: string;
	mid: string;
	/** Mailbox order; 0 for items created on this machine. */
	seq: number;
	ts: number;
	receivedAt: number;
	queued: boolean;
	expiresAt: number;
	data: any;
}

/** `once` steps have an outside effect and are never repeated; `redo` steps may be taken over from a dead window. */
export type Step = "send" | "join" | "inject" | "run" | "download" | "tell" | "commit";
const REDOABLE: ReadonlySet<Step> = new Set<Step>(["run", "download", "join", "commit"]);

export interface Claim {
	pid: number;
	at: number;
}

export interface OutRecord {
	mid: string;
	to: string;
	toName: string;
	type: "chat" | "receipt" | "ask" | "answer" | "file" | "task" | "task_state" | "task_result";
	/** Plain text for the history view. */
	preview: string;
	sealed: string;
	rcpt?: boolean;
	blobId?: string;
	createdAt: number;
	/** Shared by the copies of one group message. */
	batch?: string;
}

export type OutStatus =
	| { state: "waiting" }
	| { state: "stored"; seq: number; expiresAt: number }
	| { state: "delivered"; at: number }
	| { state: "unconfirmed" }
	| { state: "failed"; code: string };

/** Where a task received by this machine stands. `pending` has no record. */
export type TaskPhase = "pending" | "running" | "review" | "sending" | "closed";

export interface TaskState {
	phase: TaskPhase;
	at: number;
	/** The process doing the work, while `running`. */
	pid?: number;
	/** The folder the owner approved, so a redo runs in the same place. */
	cwd?: string;
	/** Running again to redo a report that was waiting for approval. */
	revising?: boolean;
	/** Which run holds the task while `running`: an older worker must not act for a newer one. */
	run?: string;
	/** The report this state is about; while running, the one to fall back to. */
	revision?: number;
	/** The status code the asking machine still has to hear. Stored with the move, so a crash cannot lose it. */
	announce?: TaskCode;
}

/** What a finished task wants to send. Written once; `/ok` sends exactly this. */
export interface TaskResult {
	text: string;
	/** False when the work stopped early. */
	complete: boolean;
	changed: string[];
	/** Copies taken when the file was attached. */
	files: { name: string; path: string; size: number }[];
	/** The session of the worker, for the owner to look into. */
	session?: string;
}

/** How far a task this machine sent has got: 2 started, 3 done and under review, 4 over. */
export type SentRank = 2 | 3 | 4;

/** `PI_ROOM_HOME` lets two machines be simulated on one computer. */
export const defaultRoot = (): string => process.env.PI_ROOM_HOME || join(homedir(), ".pi", "agent", "room");

export const itemKey = (from: string, mid: string): string => `${from.slice(0, 16) || "local"}.${mid}`;

/** Keys and ids can come from another machine; none of them may leave its directory. */
const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
const KEY = /^[A-Za-z0-9_-]{1,64}(\.[A-Za-z0-9_-]{1,64})?$/;

function checked(value: string, pattern: RegExp): string {
	if (!pattern.test(value)) throw new Error(`unsafe record name: ${JSON.stringify(value).slice(0, 80)}`);
	return value;
}

export class RoomStore {
	readonly root: string;
	constructor(root: string = defaultRoot()) {
		this.root = root;
	}

	private path(...parts: string[]): string {
		return join(this.root, ...parts);
	}

	// ---- identity ----

	identity(crypto: ClientCrypto): Identity {
		const path = this.path("identity.json");
		const existing = readRecord<Identity>(path);
		if (existing) return existing;
		createRecord(path, crypto.generateIdentity());
		const stored = readRecord<Identity>(path);
		if (!stored) throw new Error(t().error.cannotRead(path));
		return stored;
	}

	// ---- group state ----

	private groupVersions(): number[] {
		return listNames(this.root)
			.map((name) => /^group\.(\d+)\.json$/.exec(name)?.[1])
			.filter((n): n is string => n !== undefined)
			.map(Number)
			.sort((a, b) => b - a);
	}

	/** `state` is undefined after leaving: a tombstone keeps slow writers from bringing the group back. */
	private readGroup(): { version: number; state: GroupState | undefined } | undefined {
		for (let attempt = 0; attempt < 5; attempt++) {
			const version = this.groupVersions()[0];
			if (version === undefined) return undefined;
			const state = readRecord<GroupState | { left: true }>(this.path(`group.${version}.json`));
			if (state) return { version, state: "left" in state ? undefined : state };
		}
		throw new Error(t().error.groupState(this.root));
	}

	group(): GroupState | undefined {
		return this.readGroup()?.state;
	}

	/** False when this machine already belongs to a group. */
	createGroup(state: GroupState): boolean {
		const current = this.readGroup();
		if (current?.state) return false;
		return createRecord(this.path(`group.${(current?.version ?? 0) + 1}.json`), state);
	}

	/** Apply `change` to the latest state; retried when another window wrote first. Undefined keeps the state. */
	updateGroup(change: (state: GroupState) => GroupState | undefined): GroupState | undefined {
		for (;;) {
			const current = this.readGroup();
			if (!current?.state) return undefined;
			const next = change(structuredClone(current.state));
			if (!next) return current.state;
			if (createRecord(this.path(`group.${current.version + 1}.json`), next)) {
				// Old versions linger for a while so a slow writer cannot recreate one of them.
				for (const version of this.groupVersions().slice(3)) {
					const path = this.path(`group.${version}.json`);
					if (ageMs(path) > 5 * 60_000) removeRecord(path);
				}
				return next;
			}
		}
	}

	leaveGroup(): void {
		for (;;) {
			const current = this.readGroup();
			if (!current?.state) return;
			if (!createRecord(this.path(`group.${current.version + 1}.json`), { left: true })) continue;
			// Older versions hold invite secrets.
			for (const version of this.groupVersions()) {
				if (version <= current.version) removeRecord(this.path(`group.${version}.json`));
			}
			return;
		}
	}

	// ---- incoming and local items ----

	/** False when the item is already known (duplicate or replay). */
	addItem(item: Item): boolean {
		return createRecord(this.mail(item.key, "json"), item);
	}

	item(key: string): Item | undefined {
		return readRecord<Item>(this.mail(key, "json"));
	}

	items(): Item[] {
		return listNames(this.path("mail"))
			.filter((name) => name.endsWith(".json"))
			.map((name) => readRecord<Item>(this.path("mail", name)))
			.filter((item): item is Item => item !== undefined)
			.sort((a, b) => a.receivedAt - b.receivedAt || a.seq - b.seq);
	}

	// ---- claims ----

	private mail(key: string, suffix: string): string {
		return this.path("mail", `${checked(key, KEY)}.${suffix}`);
	}

	private generations(key: string, step: Step | "state" | "draft" | "result"): number[] {
		const prefix = `${key}.${step}.`;
		return listNames(this.path("mail"))
			.filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
			.map((name) => Number(name.slice(prefix.length)))
			.sort((a, b) => b - a);
	}

	private readClaim(key: string, step: Step, generation: number): (Claim & { live: boolean }) | undefined {
		const path = this.mail(key, `${step}.${generation}`);
		const claim = readRecord<Claim>(path);
		if (!claim) return undefined;
		const released = readRecord(`${path}.released`) !== undefined;
		return { ...claim, live: !released && isAlive(claim.pid) };
	}

	/** The latest claim of a step, if any. */
	claimOf(key: string, step: Step): (Claim & { live: boolean }) | undefined {
		const generation = this.generations(key, step)[0];
		return generation === undefined ? undefined : this.readClaim(key, step, generation);
	}

	/** A ticket (> 0) when this process now owns the step, 0 otherwise. */
	claim(key: string, step: Step, pid: number = process.pid): number {
		// One look at the directory: creating `latest + 1` then fails if anyone claimed since.
		const latest = this.generations(key, step)[0] ?? 0;
		if (latest > 0) {
			if (!REDOABLE.has(step) || this.readClaim(key, step, latest)?.live !== false) return 0;
		}
		return createRecord(this.mail(key, `${step}.${latest + 1}`), { pid, at: Date.now() } satisfies Claim) ? latest + 1 : 0;
	}

	/** Give up a redoable step after a failure. Only the claim named by `ticket` is affected. */
	release(key: string, step: Step, ticket: number): void {
		if (ticket > 0 && REDOABLE.has(step)) createRecord(this.mail(key, `${step}.${ticket}.released`), { at: Date.now() });
	}

	close(key: string, outcome: string): boolean {
		return createRecord(this.mail(key, "done"), { outcome, at: Date.now() });
	}

	outcome(key: string): string | undefined {
		return readRecord<{ outcome: string }>(this.mail(key, "done"))?.outcome;
	}

	saveDraft(key: string, draft: { text: string; by: "agent" | "human"; files?: string[] }): boolean {
		return createRecord(this.mail(key, "draft"), draft);
	}

	/** A rewritten draft replaces the one shown; the newest is what `/ok` sends. */
	redoDraft(key: string, draft: { text: string; by: "agent" | "human"; files?: string[] }): boolean {
		const latest = Math.max(1, this.generations(key, "draft")[0] ?? 1);
		return createRecord(this.mail(key, `draft.${latest + 1}`), draft);
	}

	draft(key: string): { text: string; by: "agent" | "human"; files?: string[] } | undefined {
		const latest = this.generations(key, "draft")[0];
		return readRecord(this.mail(key, latest === undefined ? "draft" : `draft.${latest}`));
	}

	/** Marks that this window finished showing and dispatching an item. */
	markHandled(key: string): void {
		createRecord(this.mail(key, "handled"), { at: Date.now() });
	}

	handled(key: string): boolean {
		return readRecord(this.mail(key, "handled")) !== undefined;
	}

	/**
	 * Take one of `limit` places in a sliding window, shared by every window of this machine.
	 * Creating the next generation of a place is exclusive, so two windows cannot get the same one.
	 */
	takeSlot(bucket: string, limit: number, windowMs: number, now = Date.now()): boolean {
		const names = listNames(this.path("slots"));
		for (let index = 0; index < limit; index++) {
			const prefix = `${checked(bucket, SEGMENT)}.${index}.`;
			const latest = Math.max(0, ...names.filter((name) => name.startsWith(prefix)).map((name) => Number(name.slice(prefix.length))).filter(Number.isInteger));
			const taken = latest > 0 ? readRecord<{ at: number }>(this.path("slots", `${prefix}${latest}`)) : undefined;
			if (taken && now - taken.at < windowMs) continue;
			if (createRecord(this.path("slots", `${prefix}${latest + 1}`), { at: now })) return true;
		}
		return false;
	}

	/** An invite adds one machine: the first join approved with it keeps it, also across retries. */
	reserveInvite(inviteId: string, key: string): boolean {
		const path = this.path("slots", `invite-${checked(inviteId, SEGMENT)}`);
		return createRecord(path, { key }) || readRecord<{ key: string }>(path)?.key === key;
	}

	/** How many times a step was started for items matching `match` since `since`. */
	countClaims(step: Step, since: number, match: (item: Item) => boolean): number {
		return this.items().filter((item) => match(item) && (this.claimOf(item.key, step)?.at ?? 0) >= since).length;
	}

	// ---- tasks received ----

	/** Every move of a task, oldest first. */
	taskMoves(key: string): TaskState[] {
		return this.generations(key, "state")
			.reverse()
			.map((generation) => readRecord<TaskState>(this.mail(key, `state.${generation}`)))
			.filter((state): state is TaskState => state !== undefined);
	}

	taskState(key: string): TaskState {
		return this.taskMoves(key).at(-1) ?? { phase: "pending", at: 0 };
	}

	/**
	 * Move a task on, only from one of `from`. Each move is the next numbered record, so of two
	 * windows (approve against cancel, say) exactly one wins and the other sees the new phase.
	 */
	moveTask(key: string, from: TaskPhase[], next: Omit<TaskState, "at">, when?: (current: TaskState | undefined) => boolean): boolean {
		for (;;) {
			const latest = this.generations(key, "state")[0] ?? 0;
			const current = latest ? readRecord<TaskState>(this.mail(key, `state.${latest}`)) : undefined;
			if (!from.includes(current?.phase ?? "pending") || (when && !when(current))) return false;
			if (createRecord(this.mail(key, `state.${latest + 1}`), { ...next, at: Date.now() } satisfies TaskState)) return true;
		}
	}

	/**
	 * The machine runs one task at a time. A ticket (> 0) when the slot is ours, 0 while a live
	 * process holds it. A dead holder frees it, although commands it started may still be running.
	 */
	takeRunSlot(key: string, pid: number = process.pid): number {
		const latest = this.runSlotGeneration();
		if (latest > 0 && this.runHolder() !== undefined) return 0;
		return createRecord(this.path("slots", `run.${latest + 1}`), { key, pid }) ? latest + 1 : 0;
	}

	freeRunSlot(ticket: number): void {
		if (ticket > 0) createRecord(this.path("slots", `run.${ticket}.released`), { at: Date.now() });
	}

	/** The key of the task being worked on right now. */
	runHolder(): string | undefined {
		const latest = this.runSlotGeneration();
		if (latest === 0 || readRecord(this.path("slots", `run.${latest}.released`))) return undefined;
		const holder = readRecord<{ key: string; pid: number }>(this.path("slots", `run.${latest}`));
		return holder && isAlive(holder.pid) ? holder.key : undefined;
	}

	private runSlotGeneration(): number {
		return Math.max(0, ...listNames(this.path("slots")).map((name) => Number(/^run\.(\d+)$/.exec(name)?.[1] ?? 0)));
	}

	/** Revision 1 is the first report; each redo adds one. A revision is written once. */
	saveResult(key: string, result: TaskResult, revision = 1): boolean {
		return createRecord(this.mail(key, revision === 1 ? "result" : `result.${revision}`), result);
	}

	resultRevision(key: string): number {
		return Math.max(1, this.generations(key, "result")[0] ?? 1);
	}

	result(key: string, revision = this.resultRevision(key)): TaskResult | undefined {
		return readRecord<TaskResult>(this.mail(key, revision === 1 ? "result" : `result.${revision}`));
	}

	/** Part `index` of a result has reached the outbox. */
	markPart(key: string, index: number): void {
		createRecord(this.mail(key, `part.${index}`), { at: Date.now() });
	}

	partSent(key: string, index: number): boolean {
		return readRecord(this.mail(key, `part.${index}`)) !== undefined;
	}

	/** Where copies of attached files are kept until they are sent. */
	outgoingDir(key: string): string {
		return this.path("outgoing", checked(key, KEY));
	}

	// ---- tasks sent ----

	/** False when the task already got this far: late and repeated news changes nothing. */
	advanceSent(mid: string, rank: SentRank, data: unknown = {}): boolean {
		if (this.sentState(mid).rank >= rank) return false;
		// Somebody else may have got further meanwhile; then this is old news.
		return createRecord(this.out(mid, `task.${rank}`), { at: Date.now(), data }) && this.sentState(mid).rank === rank;
	}

	sentState(mid: string): { rank: 0 | SentRank; data?: any; cancelled: boolean } {
		const cancelled = readRecord(this.out(mid, "cancel")) !== undefined;
		for (const rank of [4, 3, 2] as const) {
			const record = readRecord<{ data?: any }>(this.out(mid, `task.${rank}`));
			if (record) return { rank, data: record.data, cancelled };
		}
		return { rank: 0, cancelled };
	}

	cancelSent(mid: string): boolean {
		return createRecord(this.out(mid, "cancel"), { at: Date.now() });
	}

	// ---- cards ----

	cardNumber(key: string): number | undefined {
		return readRecord<{ n: number }>(this.mail(key, "card"))?.n;
	}

	/** Give an item a machine-wide card number; the same item always keeps its number. */
	ensureCard(key: string): number {
		for (;;) {
			const existing = this.cardNumber(key);
			if (existing !== undefined) return existing;
			const n = Math.max(0, ...listNames(this.path("cards")).map(Number).filter(Number.isInteger)) + 1;
			if (!createRecord(this.path("cards", String(n)), { key })) continue;
			if (createRecord(this.mail(key, "card"), { n })) return n;
			removeRecord(this.path("cards", String(n)));
		}
	}

	cardItem(n: number): Item | undefined {
		const key = readRecord<{ key: string }>(this.path("cards", String(n)))?.key;
		return key === undefined ? undefined : this.item(key);
	}

	/** Cards still waiting for the owner, oldest number first. */
	pendingCards(now = Date.now()): { card: number; item: Item }[] {
		const pending: { card: number; item: Item }[] = [];
		for (const item of this.items()) {
			const card = this.cardNumber(item.key);
			if (card !== undefined && this.outcome(item.key) === undefined && item.expiresAt > now) pending.push({ card, item });
		}
		return pending.sort((a, b) => a.card - b.card);
	}

	// ---- outbox ----

	private out(mid: string, suffix: string): string {
		return this.path("outbox", `${checked(mid, SEGMENT)}.${suffix}`);
	}

	addOut(record: OutRecord): boolean {
		return createRecord(this.out(record.mid, "json"), record);
	}

	outRecord(mid: string): OutRecord | undefined {
		return readRecord<OutRecord>(this.out(mid, "json"));
	}

	outRecords(): OutRecord[] {
		return listNames(this.path("outbox"))
			.filter((name) => name.endsWith(".json"))
			.map((name) => readRecord<OutRecord>(this.path("outbox", name)))
			.filter((record): record is OutRecord => record !== undefined)
			.sort((a, b) => a.createdAt - b.createdAt);
	}

	markStored(mid: string, seq: number, expiresAt: number): void {
		createRecord(this.out(mid, "stored"), { seq, expiresAt });
	}

	markDelivered(mid: string): boolean {
		return createRecord(this.out(mid, "delivered"), { at: Date.now() });
	}

	markFailed(mid: string, code: string): void {
		createRecord(this.out(mid, "failed"), { code });
	}

	outStatus(mid: string, now = Date.now()): OutStatus {
		const delivered = readRecord<{ at: number }>(this.out(mid, "delivered"));
		if (delivered) return { state: "delivered", at: delivered.at };
		const failed = readRecord<{ code: string }>(this.out(mid, "failed"));
		if (failed) return { state: "failed", code: failed.code };
		const stored = readRecord<{ seq: number; expiresAt: number }>(this.out(mid, "stored"));
		if (!stored) return { state: "waiting" };
		return stored.expiresAt <= now ? { state: "unconfirmed" } : { state: "stored", ...stored };
	}

	/** Records the relay has not acknowledged yet. A delivered receipt proves storage too. */
	unsent(): OutRecord[] {
		return this.outRecords().filter((record) => this.outStatus(record.mid).state === "waiting");
	}

	/** True for the first answer to a question this machine asked `from`. */
	claimAnswer(mid: string, from: string, key?: string): boolean {
		const record = this.outRecord(mid);
		if (!record || record.type !== "ask" || record.to !== from) return false;
		if (createRecord(this.out(mid, "answered"), { at: Date.now(), key })) return true;
		return key !== undefined && readRecord<{ key?: string }>(this.out(mid, "answered"))?.key === key;
	}

	// ---- files and housekeeping ----

	inboxDir(name: string): string {
		if (!isName(name)) throw new Error("unsafe inbox name");
		return this.path("inbox", name);
	}

	/** Close what expired, then remove closed records past their retention. Open items are never removed. */
	prune(now = Date.now()): void {
		const cutoff = now - LIMITS.keepRecordsMs;
		const highestCard = Math.max(0, ...listNames(this.path("cards")).map(Number).filter(Number.isInteger));
		for (const item of this.items()) {
			const card = this.cardNumber(item.key);
			if (item.expiresAt <= now && this.outcome(item.key) === undefined) this.close(item.key, "expired");
			if (item.receivedAt > cutoff || this.outcome(item.key) === undefined || (card !== undefined && card === highestCard)) continue;
			if (card !== undefined) removeRecord(this.path("cards", String(card)));
			removeDir(this.path("outgoing", item.key));
			// The record itself goes last: while it exists a replay is still recognised.
			const names = listNames(this.path("mail")).filter((name) => name.startsWith(`${item.key}.`) && name !== `${item.key}.json`);
			for (const name of [...names, `${item.key}.json`]) removeRecord(this.path("mail", name));
		}
		for (const record of this.outRecords()) {
			const state = this.outStatus(record.mid, now).state;
			if (record.createdAt > cutoff || state === "waiting" || state === "stored") continue;
			for (const suffix of ["stored", "delivered", "failed", "answered", "task.2", "task.3", "task.4", "cancel", "json"]) removeRecord(this.out(record.mid, suffix));
		}
		for (const dir of ["", "mail", "outbox", "cards"]) sweepTemps(this.path(dir), 60 * 60_000);
	}
}
