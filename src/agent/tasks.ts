/**
 * Task delegation (v2): cards, state chains and sending.
 *
 * Receiving: a `task` item waits as a pending card; `/ok` moves it pending -> running
 * (announced `started`) and a worker session does the job; the finished report waits
 * as a brand new `out_result` card and only leaves after a second `/ok`. Every move is
 * a numbered store record carrying the status code to announce, with a deterministic
 * message id derived from (task, code), so a crash between moving and sending cannot
 * lose the news and the active window re-sends whatever never reached the outbox.
 *
 * Sending: `advanceSent` ranks (2 started, 3 done, 4 over) swallow late and repeated
 * news; a `task_result` is accepted from any unfinished rank, even after a cancel.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, openSync, readSync, closeSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, parse, resolve } from "node:path";
import { t } from "../i18n/index.ts";
import type { Card, CardHandler, Feature, Peer, RoomHost, TaskOps } from "../interfaces.ts";
import { b64, randomId, utf8 } from "../protocol/encoding.ts";
import { chunkCount, LIMITS } from "../protocol/limits.ts";
import type { TaskCode } from "../protocol/messages.ts";
import { sanitize, sanitizeLine } from "../protocol/sanitize.ts";
import { itemKey, type Item, type TaskResult } from "../store/store.ts";
import { isAlive } from "../store/fs.ts";
import { loadCrypto } from "../protocol/crypto.ts";
import { fmtSize } from "../ui/render.ts";
import { sanitizeFileName } from "../files/index.ts";
import { runTaskSession } from "./task-runner.ts";
import { looksSecret } from "./redact.ts";
import type { TaskOutcome, TaskRun, TaskRunner } from "./task-types.ts";

export interface TasksOptions {
	runner?: TaskRunner;
	pollMs?: number;
	receiptWaitMs?: number;
	sweepMs?: number;
}

const CODE_RANK: Record<TaskCode, number> = {
	started: 2,
	done: 3,
	refused: 4,
	busy: 4,
	stopped: 4,
	interrupted: 4,
	withheld: 4,
	disabled: 4,
	cancel: 0,
};

const detMid = (taskMid: string, code: string): string =>
	b64(new Uint8Array(createHash("sha256").update(utf8(`${taskMid}:${code}`)).digest().subarray(0, 16)));

const elapsedText = (ms: number): string => {
	const s = Math.floor(ms / 1000);
	return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
	new Promise((resolvePromise) => {
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolvePromise();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});

const TASK_KINDS = ["task", "out_task", "out_result", "task_result"] as const;
export const isTaskKind = (kind: string): boolean => (TASK_KINDS as readonly string[]).includes(kind);

/** Card lines for a long body: at most 8 lines or 600 characters; the rest is a choice away. */
function bodyLines(body: string): string[] {
	const lines = body.split("\n");
	const shown: string[] = [];
	let room = 600;
	for (const line of lines.slice(0, 8)) {
		if (room <= 0) break;
		const part = line.slice(0, Math.min(room, 400));
		shown.push(part);
		room -= part.length + 1;
	}
	if (lines.length > shown.length || shown.some((line, i) => line.length < lines[i]!.length)) shown.push(t().task.seeMore);
	return shown;
}

const changedText = (changed: string[]): string =>
	changed.length ? t().task.changedLine(changed.slice(0, 30).join(", ") + (changed.length > 30 ? ` (+${changed.length - 30})` : "")) : t().task.changedNone;

const fullResult = (result: TaskResult): string =>
	[result.text, "", changedText(result.changed), ...(result.files.length ? [t().task.filesLine(result.files.map((f) => f.name).join(", "))] : [])].join("\n");

interface Running {
	id: string;
	controller: AbortController;
	startedAt: number;
	progress: string;
	card: number;
	slot: number;
	watch: ReturnType<typeof setInterval> | undefined;
}

export function createTasksFeature(host: RoomHost, options: TasksOptions = {}): Feature {
	const { store, ui } = host;
	const runner: TaskRunner = options.runner ?? runTaskSession;
	const pollMs = options.pollMs ?? 150;
	const receiptWaitMs = options.receiptWaitMs ?? LIMITS.taskReceiptWaitMs;
	const runs = new Map<string, Running>();
	const agentCounts = new Map<string, number>();
	let agentTotal = 0;

	const enabled = (): boolean => store.group()?.tasks === true;
	const groupOn = (): boolean => store.group()?.enabled === true;
	const myPub = () => host.client.snapshot().peers.find((p) => p.self)?.pub;
	const peerByName = (name: string): Peer | undefined =>
		host.client.snapshot().peers.find((p) => p.name === name && !p.self);
	const isMember = (pub: string): boolean => host.client.snapshot().peers.some((p) => p.pub === pub && !p.self);
	const note = (title: string, body?: string, full?: boolean) =>
		ui.entry({ direction: "note", title, ...(body === undefined ? {} : { body }), ...(full ? { full } : {}), ts: Date.now() });
	const resultCardsOf = (taskKey: string) => store.items().filter((i) => i.kind === "out_result" && i.data?.taskKey === taskKey);
	const resultKeyOf = (taskKey: string): string | undefined => {
		const all = resultCardsOf(taskKey);
		return (all.find((i) => store.outcome(i.key) === undefined) ?? all.at(-1))?.key;
	};

	/** The report a result card was made for; it never shows or sends another. */
	const revisionOf = (card: Item): number => Number(card.data?.revision ?? 1);

	// ---- announcing ----

	async function sendAnnounce(item: Item, code: TaskCode): Promise<void> {
		const mid = detMid(item.mid, code);
		if (store.outRecord(mid)) return;
		try {
			await host.client.send(item.from, { type: "task_state", body: { of: item.mid, state: code } }, { mid, preview: code });
		} catch {
			/* the move record keeps the code; the sweep sends it when we are back */
		}
	}

	/** Send every announced code that never reached the outbox, and cancels we owe. */
	async function sweep(): Promise<void> {
		for (const item of store.items()) {
			if (item.kind === "task") {
				for (const move of store.taskMoves(item.key)) {
					if (move.announce) await sendAnnounce(item, move.announce);
				}
			}
		}
		for (const record of store.outRecords()) {
			if (record.type !== "task") continue;
			const state = store.sentState(record.mid);
			if (state.cancelled && state.rank < 4 && !store.outRecord(detMid(record.mid, "cancel"))) {
				try {
					await host.client.send(record.to, { type: "task_state", body: { of: record.mid, state: "cancel" } }, { mid: detMid(record.mid, "cancel"), preview: "cancel" });
				} catch {
					/* retried on the next sweep */
				}
			}
		}
	}

	/** A running task whose window died is interrupted; a task from a machine that left is dropped silently. */
	function sweepDead(): void {
		const peers = host.client.snapshot().peers;
		for (const item of store.items()) {
			if (item.kind !== "task") continue;
			const state = store.taskState(item.key);
			if (state.phase === "closed") continue;
			if (peers.length > 0 && !peers.some((p) => p.pub === item.from)) {
				// The asker left or was removed: drop the cards, stop the work, send nothing.
				runs.get(item.key)?.controller.abort();
				store.moveTask(item.key, ["pending", "running", "review"], { phase: "closed" });
				const rk = resultKeyOf(item.key);
				if (rk) store.close(rk, "dropped");
				store.close(item.key, "dropped");
				continue;
			}
			if (state.phase === "running" && state.revising && state.pid !== undefined && !isAlive(state.pid) && !runs.has(item.key)) {
				store.moveTask(item.key, ["running"], { phase: "review", revision: state.revision });
				continue;
			}
			if (state.phase === "running" && state.pid !== undefined && !isAlive(state.pid) && !runs.has(item.key)) {
				if (store.moveTask(item.key, ["running"], { phase: "closed", announce: "interrupted" })) {
					store.close(item.key, "interrupted");
					const n = store.cardNumber(item.key);
					note(t().task.interruptedNote(n ?? 0, item.name));
					void sendAnnounce(item, "interrupted");
				}
			}
		}
	}

	/** A report waiting for approval whose card was never made (the window died in between). */
	function restoreResultCards(): void {
		for (const item of store.items()) {
			if (item.kind === "task" && store.taskState(item.key).phase === "review") makeResultCard(item);
			if (item.kind === "task_result" && store.outcome(item.key) === undefined && store.cardNumber(item.key) === undefined) onTaskResultDispatch(item);
		}
	}

	function recoverAll(): void {
		sweepDead();
		restoreResultCards();
		void sweep();
	}

	let wasActive = false;
	const recover = (): void => {
		const active = host.client.snapshot().active;
		if (active && !wasActive) recoverAll();
		wasActive = active;
	};
	host.client.subscribe(recover);
	// A window that dies, or a message that could not be queued, raises no event: look again.
	setInterval(() => {
		try {
			// Nothing to recover or resend on a machine that never touched a task.
			if (store.group() && host.client.snapshot().active && store.items().some((item) => isTaskKind(item.kind))) recoverAll();
		} catch {
			/* retried on the next tick */
		}
	}, options.sweepMs ?? 3000).unref?.();

	// ---- the gate ----

	function gateFor(item: Item, run: string): () => boolean {
		return () => {
			if (!groupOn() || !enabled()) return false;
			const state = store.taskState(item.key);
			if (state.phase !== "running" || state.run !== run) return false;
			return isMember(item.from);
		};
	}

	// ---- running ----

	function closeResultCard(taskKey: string, outcome: string): void {
		const rk = resultKeyOf(taskKey);
		if (rk) store.close(rk, outcome);
	}

	/** Stop watching a run and give the slot back. */
	function release(key: string, running: Running): void {
		if (running.watch) clearInterval(running.watch);
		if (runs.get(key) === running) {
			runs.delete(key);
			ui.live(key, undefined);
		}
		if (running.slot > 0) store.freeRunSlot(running.slot);
	}

	async function finishRun(item: Item, outcome: TaskOutcome, running: Running): Promise<void> {
		const current = runs.get(item.key) === running;
		release(item.key, running);
		if (!current) return; // stopped by the owner, maybe already replaced by another redo
		const state = store.taskState(item.key);
		if (state.phase !== "running" || state.run !== running.id) return; // cancelled, stopped or switched off
		if (!isMember(item.from)) return sweepDead(); // the asker left: nothing is kept or sent
		if (state.revising) return finishRevision(item, outcome, running.id);

		if (!enabled()) {
			if (store.moveTask(item.key, ["running"], { phase: "closed", announce: "disabled" })) {
				store.close(item.key, "disabled");
				await sendAnnounce(item, "disabled");
			}
			ui.refresh();
			return;
		}
		if (!groupOn()) {
			if (store.moveTask(item.key, ["running"], { phase: "closed", announce: "interrupted" })) {
				store.close(item.key, "interrupted");
				await sendAnnounce(item, "interrupted");
			}
			ui.refresh();
			return;
		}

		const reason = outcome.complete ? undefined : outcome.reason?.trim() || t().task.runnerAborted;
		const files = outcome.files.slice(0, LIMITS.taskFiles).map((f) => ({ name: sanitizeFileName(f.name), path: f.path, size: f.size }));
		const body = outcome.text || t().task.noReport;
		const composed = truncateText(reason ? `${t().task.resultIncomplete(reason)}\n${body}` : body);
		const result: TaskResult = {
			text: composed,
			complete: !reason,
			changed: outcome.changed.map((c) => sanitizeLine(c, 512)).slice(0, LIMITS.taskChanged),
			files,
			session: outcome.session,
		};
		store.saveResult(item.key, result);
		if (!store.moveTask(item.key, ["running"], { phase: "review", announce: "done", revision: 1 }, (now) => now?.run === running.id)) return;
		await sendAnnounce(item, "done");
		makeResultCard(item);
	}

	/** A redo that failed keeps the report that was there; one that worked replaces it. */
	function finishRevision(item: Item, outcome: TaskOutcome, run: string): void {
		const base = store.taskState(item.key).revision ?? 1;
		const previous = store.result(item.key, base);
		const mine = (now: { run?: string } | undefined) => now?.run === run;
		if (!previous || !enabled()) return;
		const text = outcome.text.trim();
		if (!outcome.complete || !text) {
			store.moveTask(item.key, ["running"], { phase: "review", revision: base }, mine);
			ui.notify(t().task.reviseFailed(outcome.reason?.trim() || t().task.noReport), "warning");
			return ui.refresh();
		}
		const added = outcome.files.map((f) => ({ name: sanitizeFileName(f.name), path: f.path, size: f.size }));
		const kept = previous.files.filter((f) => !added.some((n) => n.name === f.name));
		// Saved first, published by the move below: until then no card can reach it.
		const next = store.resultRevision(item.key) + 1;
		const saved = store.saveResult(item.key, {
			text: truncateText(text),
			complete: true,
			changed: [...new Set([...previous.changed, ...outcome.changed.map((c) => sanitizeLine(c, 512))])].slice(0, LIMITS.taskChanged),
			files: [...kept, ...added].slice(0, LIMITS.taskFiles),
			session: outcome.session ?? previous.session,
		}, next);
		if (store.moveTask(item.key, ["running"], { phase: "review", revision: saved ? next : base }, mine)) makeResultCard(item);
	}

	/** Safe to repeat: the item and its card number are derived from the task. */
	function makeResultCard(item: Item): void {
		const state = store.taskState(item.key);
		const revision = state.revision ?? 1;
		const result = store.result(item.key, revision);
		// Cancelled, refused or switched off meanwhile: no card and no report.
		if (!result || state.phase !== "review") return;
		const now = Date.now();
		const rMid = detMid(item.mid, revision === 1 ? "result" : `result:${revision}`);
		const rKey = itemKey("", rMid);
		for (const old of resultCardsOf(item.key)) if (old.key !== rKey && store.outcome(old.key) === undefined) store.close(old.key, "revised");
		store.addItem({
			key: rKey, kind: "out_result", from: item.from, name: item.name, mid: rMid, seq: 0, ts: now, receivedAt: now,
			queued: false, expiresAt: now + LIMITS.mailTtlMs,
			data: { taskKey: item.key, taskMid: item.mid, to: item.from, toName: item.name, revision },
		});
		const made = store.cardNumber(rKey) === undefined;
		const card = store.ensureCard(rKey);
		// Another window may have closed the task while the card was being made.
		if (store.taskState(item.key).phase !== "review") {
			store.close(rKey, "cancelled");
			return;
		}
		store.close(item.key, "done");
		if (!made) return;
		note(t().task.resultTitle(card, item.name), fullResult(result), true);
		ui.refresh();
	}

	function truncateText(text: string): string {
		let out = sanitize(text);
		while (utf8(out).length > LIMITS.textBytes && out.length > 0) out = out.slice(0, Math.floor(out.length * 0.9));
		return out;
	}

	async function startRun(item: Item, cwd: string, card: number): Promise<string | undefined> {
		const slot = store.takeRunSlot(item.key);
		if (slot === 0) {
			const holder = store.runHolder();
			const n = holder ? store.cardNumber(holder) : undefined;
			return n !== undefined ? t().task.busyRunning(n) : t().task.busyRunningGeneric;
		}
		const run = randomId(8);
		if (!store.moveTask(item.key, ["pending"], { phase: "running", pid: process.pid, cwd, run, announce: "started" })) {
			store.freeRunSlot(slot);
			return t().agent.doneElsewhere;
		}
		await sendAnnounce(item, "started");
		launch(item, run, cwd, card, slot, String(item.data?.text ?? ""));
		return t().task.startedWork;
	}

	/** Run the worker and hand its outcome to `finishRun`. `card` is the number `/no` answers to. */
	function launch(item: Item, run: string, cwd: string, card: number, slot: number, task: string, revise?: TaskRun["revise"]): void {
		const ctx = host.context();
		const controller = new AbortController();
		const running: Running = { id: run, controller, startedAt: Date.now(), progress: "", card, slot, watch: undefined };
		runs.set(item.key, running);
		const gate = gateFor(item, run);
		running.watch = setInterval(() => {
			if (!gate()) controller.abort();
			ui.refresh();
		}, Math.max(pollMs, 250));
		running.watch.unref?.();
		ui.live(item.key, () => t().task.runningLine(card, item.name, elapsedText(Date.now() - running.startedAt), running.progress));

		const timeout = AbortSignal.timeout(LIMITS.taskRunMs);
		const signal = AbortSignal.any([controller.signal, timeout]);
		void (async () => {
			let outcome: TaskOutcome;
			try {
				outcome = await runner({
					ctx: ctx!,
					thinking: host.pi.getThinkingLevel(),
					cwd,
					asker: item.name,
					task,
					...(revise ? { revise } : {}),
					signal,
					gate,
					progress: (line) => {
						running.progress = sanitizeLine(line, 90);
						ui.live(item.key, () => t().task.runningLine(card, item.name, elapsedText(Date.now() - running.startedAt), running.progress));
					},
					// Each redo copies into its own folder, so earlier copies stay as they were.
					outgoingDir: revise ? join(store.outgoingDir(item.key), `r${store.resultRevision(item.key) + 1}-${randomId(4)}`) : store.outgoingDir(item.key),
				});
			} catch (error) {
				outcome = { text: "", complete: false, reason: sanitizeLine(error instanceof Error ? error.message : String(error), 300), changed: [], files: [] };
			}
			if (timeout.aborted && !controller.signal.aborted && outcome.complete) {
				outcome = { ...outcome, complete: false, reason: outcome.reason ?? t().task.runnerTimeout };
			}
			await finishRun(item, outcome, running).catch(() => undefined);
		})();
		ui.refresh();
	}

	/** `/r` on a report waiting for approval: the same session takes the owner's feedback. */
	function redoResult(item: Item, card: number, feedback: string): string {
		const taskKey = String(item.data?.taskKey ?? "");
		const task = store.item(taskKey);
		const revision = revisionOf(item);
		const result = store.result(taskKey, revision);
		if (!task || !result) return t().agent.doneElsewhere;
		if (!enabled()) return t().task.offMsg;
		const moves = store.taskMoves(taskKey);
		if (moves.at(-1)?.phase === "running") return t().task.revisingWait(card);
		const cwd = [...moves].reverse().find((move) => move.cwd)?.cwd ?? host.context()?.cwd;
		if (!cwd) return t().agent.doneElsewhere;
		const slot = store.takeRunSlot(taskKey);
		if (slot === 0) return t().task.busyRunningGeneric;
		const run = randomId(8);
		if (!store.moveTask(taskKey, ["review"], { phase: "running", pid: process.pid, cwd, run, revising: true, revision }, (now) => (now?.revision ?? 1) === revision)) {
			store.freeRunSlot(slot);
			return t().agent.doneElsewhere;
		}
		launch(task, run, cwd, card, slot, feedback, { session: result.session, previous: result.text, original: String(task.data?.text ?? "") });
		return t().task.revising;
	}

	const isHomeOrRoot = (cwd: string): boolean => {
		const abs = resolve(cwd);
		return abs === resolve(homedir()) || parse(abs).root === abs;
	};

	/** The folder to run in: the approved override, the window's folder, or ask when that is home/root. */
	async function pickCwd(item: Item, override?: string): Promise<string | undefined> {
		if (override) return resolve(override);
		const ctx = host.context();
		if (!ctx) return undefined;
		const cwd = ctx.cwd;
		if (!isHomeOrRoot(cwd)) return cwd;
		for (;;) {
			const typed = (await ui.input(t().task.folderPrompt(cwd)))?.trim().replace(/^"|"$/g, "");
			if (typed === undefined) return undefined;
			if (typed === "") return cwd;
			const path = /^[A-Za-z]:$/.test(typed) ? `${typed}\\` : resolve(cwd, typed);
			if (existsSync(path) && statSync(path).isDirectory()) return path;
			ui.notify(t().task.folderMissing(typed), "warning");
		}
	}

	// ---- receiving cards ----

	const taskCard: CardHandler = {
		kinds: ["task"],
		describe({ number, item }) {
			const text = String(item.data?.text ?? "");
			const phase = store.taskState(item.key).phase;
			const title = t().task.cardTitleIn(number, item.name);
			// The live line below carries the time, the progress and `/no`.
			if (phase === "running") return runs.has(item.key) ? [title] : [title, t().task.stillRunning(number)];
			const cwd = host.context()?.cwd;
			return [`${title} · ${t().task.cardWarn}`, ...(cwd ? [t().task.cardFolder(cwd)] : []), t().task.cardHintIn(number)];
		},
		detail({ number, item }) {
			const ctx = host.context();
			const model = ctx?.model ? `${ctx.model.provider ?? ""}/${ctx.model.id ?? ""}`.replace(/^\//, "") : "";
			return [
				t().task.cardTitleIn(number, item.name),
				t().task.cardWarn,
				...bodyLines(String(item.data?.text ?? "")),
				...(model ? [t().task.cardModel(model)] : []),
				...(ctx?.cwd ? [t().task.cardFolder(ctx.cwd)] : []),
			];
		},
		pendingActions() {
			return [
				{ label: t().task.doIt, action: "approve" },
				{ label: t().task.doElsewhere, action: "approveFolder" },
				{ label: t().pending.deny, action: "deny" },
				{ label: t().task.viewAll, action: "view" },
			];
		},
		view({ number, item }) {
			note(t().task.cardTitleIn(number, item.name), String(item.data?.text ?? ""), true);
		},
		closedMessage({ item }) {
			const rk = resultKeyOf(item.key);
			const n = rk ? store.cardNumber(rk) : undefined;
			return n !== undefined ? t().task.alreadyDone(n) : undefined;
		},
		async approve({ number, item }, text, opts) {
			if (text !== undefined && text.trim() !== "") return t().task.okNoText;
			const phase = store.taskState(item.key).phase;
			if (phase === "running") return t().task.stillRunning(number);
			if (phase === "closed") return t().agent.doneElsewhere;
			if (phase !== "pending") return t().agent.doneElsewhere;
			if (!enabled()) return t().task.offMsg;
			const cwd = await pickCwd(item, opts?.cwd);
			if (cwd === undefined) return host.context() ? t().task.folderCancelled : t().helper.noModel;
			// Re-check after a folder prompt: the world may have moved while the owner typed.
			if (store.taskState(item.key).phase !== "pending" || !enabled()) return t().agent.doneElsewhere;
			return startRun(item, cwd, number);
		},
		async deny({ item }) {
			const phase = store.taskState(item.key).phase;
			if (phase === "pending") {
				if (!store.moveTask(item.key, ["pending"], { phase: "closed", announce: "refused" })) return t().agent.doneElsewhere;
				store.close(item.key, "refused");
				await sendAnnounce(item, "refused");
				ui.refresh();
				return t().task.refusedDone(item.name);
			}
			if (phase === "running") {
				if (!store.moveTask(item.key, ["running"], { phase: "closed", announce: "stopped" })) return t().agent.doneElsewhere;
				runs.get(item.key)?.controller.abort();
				store.close(item.key, "stopped");
				await sendAnnounce(item, "stopped");
				ui.refresh();
				return t().task.stoppedDone(item.name);
			}
			return t().agent.doneElsewhere;
		},
	};

	// ---- sending the result ----

	function remainingParts(taskKey: string, result: TaskResult): number {
		let left = store.outRecord(detMid(String(store.item(taskKey)?.mid ?? ""), "result")) ? 0 : 1;
		for (let i = 0; i < result.files.length; i++) if (!store.partSent(taskKey, i)) left++;
		return left;
	}

	async function uploadFile(to: string, file: { name: string; path: string; size: number }, mid: string): Promise<void> {
		const existing = store.outRecord(mid);
		if (existing) return;
		const crypto = await loadCrypto();
		const fileKey = crypto.newFileKey();
		const blobId = randomId(16);
		const size = statSync(file.path).size;
		const chunks = chunkCount(size);
		await host.client.blobs.init(blobId, to, size, chunks);
		const hash = createHash("sha256");
		const fd = openSync(file.path, "r");
		try {
			const buf = Buffer.alloc(LIMITS.chunkBytes);
			for (let i = 0; i < chunks; i++) {
				const want = Math.min(buf.length, size - i * buf.length);
				let got = 0;
				while (got < want) {
					const n = readSync(fd, buf, got, want - got, i * buf.length + got);
					if (n === 0) throw new Error(t().files.changed);
					got += n;
				}
				const plain = buf.subarray(0, want);
				hash.update(plain);
				const sealed = await crypto.sealChunk(fileKey, blobId, i, new Uint8Array(plain));
				await host.client.blobs.put(blobId, i, sealed);
			}
		} finally {
			closeSync(fd);
		}
		const name = sanitizeFileName(file.name);
		await host.client.send(to, { type: "file", body: { blobId, name, size, sha256: hash.digest("hex"), chunks, key: fileKey } }, { mid, preview: `file ${name}` });
	}

	async function sendResult(item: Item): Promise<string> {
		const taskKey = String(item.data?.taskKey ?? "");
		const task = store.item(taskKey);
		if (!task) return t().agent.doneElsewhere;
		const revision = revisionOf(item);
		const result = store.result(taskKey, revision);
		if (!result) return t().agent.doneElsewhere;
		const phase = store.taskState(taskKey).phase;
		if ((store.taskState(taskKey).revision ?? 1) !== revision) return t().agent.doneElsewhere;
		const lost = result.files.find((file, i) => !store.partSent(taskKey, i) && !existsSync(file.path));
		if (lost && phase === "review") return t().task.snapshotLost(lost.name);
		if (phase === "review") {
			if (!store.moveTask(taskKey, ["review"], { phase: "sending", revision }, (now) => (now?.revision ?? 1) === revision)) return t().agent.doneElsewhere;
		} else if (phase !== "sending") {
			return t().agent.doneElsewhere;
		}
		const to = String(item.data?.to ?? task.from);
		const taskMid = task.mid;
		try {
			const missing = result.files.find((file, i) => !store.partSent(taskKey, i) && !existsSync(file.path));
			if (missing) throw new Error(t().task.snapshotLost(missing.name));
			mkdirSync(store.outgoingDir(taskKey), { recursive: true });
			await host.client.send(
				to,
				{
					type: "task_result",
					body: {
						of: taskMid,
						complete: result.complete,
						text: result.text,
						changed: result.changed.slice(0, LIMITS.taskChanged),
						files: result.files.slice(0, LIMITS.taskFiles).map((f) => sanitizeFileName(f.name)),
					},
				},
				{ mid: detMid(taskMid, "result"), preview: result.text.slice(0, 200) },
			);
			for (let i = 0; i < result.files.length; i++) {
				if (store.partSent(taskKey, i)) continue;
				const file = result.files[i]!;
				await uploadFile(to, file, detMid(taskMid, `file:${i}`));
				store.markPart(taskKey, i);
			}
		} catch (error) {
			const left = remainingParts(taskKey, result);
			ui.refresh();
			return t().task.sendFailed(`${error instanceof Error ? error.message : String(error)}` + (left > 0 ? ` · ${t().task.sendingLeft(left, store.cardNumber(item.key) ?? 0)}` : ""));
		}
		store.moveTask(taskKey, ["sending"], { phase: "closed" });
		store.close(item.key, "sent");
		store.close(taskKey, "sent");
		note(t().task.sendDoneName(item.name));
		ui.refresh();
		return t().task.sendDoneName(item.name);
	}

	const resultCard: CardHandler = {
		kinds: ["out_result"],
		pendingActions() {
			return [
				{ label: t().pending.approve, action: "approve" },
				{ label: t().pending.revise, action: "revise" },
				{ label: t().pending.deny, action: "deny" },
				{ label: t().task.viewAll, action: "view" },
			];
		},
		canRevise: () => true,
		async revise({ number, item }, feedback) {
			return redoResult(item, number, feedback);
		},
		view({ number, item }) {
			const result = store.result(String(item.data?.taskKey ?? ""), revisionOf(item));
			if (result) note(t().task.resultTitle(number, item.name), fullResult(result), true);
		},
		describe({ number, item }) {
			const taskKey = String(item.data?.taskKey ?? "");
			const result = store.result(taskKey, revisionOf(item));
			const lines = [t().task.resultTitle(number, item.name)];
			if (!result) return lines;
			const phase = store.taskState(taskKey).phase;
			if (phase === "running") return [...lines, t().task.revisingWait(number)];
			if (!result.complete) lines.push(t().task.incompleteShort);
			if (looksSecret(result.text)) lines.push(t().task.secretWarn);
			if (result.files.length) lines.push(t().task.filesLine(result.files.map((f) => `${f.name} (${fmtSize(f.size)})`).join(", ")));
			if (phase === "sending") {
				const left = remainingParts(taskKey, result);
				if (left > 0) lines.push(t().task.sendingLeft(left, number));
			}
			lines.push(t().task.resultHint(number));
			return lines;
		},
		detail({ number, item }) {
			const taskKey = String(item.data?.taskKey ?? "");
			const result = store.result(taskKey, revisionOf(item));
			const lines = [t().task.resultTitle(number, item.name)];
			if (!result) return lines;
			if (!result.complete) {
				const first = result.text.split("\n")[0] ?? "";
				lines.push(first.startsWith("DỞ DANG") || first.startsWith("INCOMPLETE") ? first : t().task.resultIncomplete(""));
			}
			lines.push(...bodyLines(result.complete ? result.text : result.text.split("\n").slice(1).join("\n") || t().task.noReport));
			lines.push(changedText(result.changed));
			// `/resume` finds a session by the start of its id; the whole file name is noise.
			if (result.session) lines.push(t().task.sessionLine(/_([0-9a-f]{8}-[0-9a-f]{4})/.exec(result.session)?.[1] ?? basename(result.session)));
			lines.push(
				result.files.length
					? t().task.filesLine(result.files.map((f) => `${f.name} (${fmtSize(f.size)})`).join(", "))
					: t().task.filesNone,
			);
			if (looksSecret(result.text)) lines.push(t().task.secretWarn);
			return lines;
		},
		closedMessage({ item }) {
			const taskKey = String(item.data?.taskKey ?? "");
			const current = resultKeyOf(taskKey);
			const n = current && current !== item.key ? store.cardNumber(current) : store.cardNumber(taskKey);
			return n !== undefined ? t().task.alreadyDone(n) : undefined;
		},
		async approve({ number, item }, text) {
			if (text !== undefined && text.trim() !== "") return t().task.okNoText;
			if (store.taskState(String(item.data?.taskKey ?? "")).phase === "running") return t().task.revisingWait(number);
			return sendResult(item);
		},
		async deny({ item }) {
			const taskKey = String(item.data?.taskKey ?? "");
			const phase = store.taskState(taskKey).phase;
			if (phase === "running") {
				// Stops only the redo; the report that was there stays.
				const revision = store.taskState(taskKey).revision;
				if (!store.moveTask(taskKey, ["running"], { phase: "review", revision })) return t().agent.doneElsewhere;
				runs.get(taskKey)?.controller.abort();
				ui.live(taskKey, undefined);
				ui.refresh();
				return t().task.reviseStopped;
			}
			if (phase === "sending") return t().files.tooLate;
			if (phase !== "review") return t().agent.doneElsewhere;
			if (!store.moveTask(taskKey, ["review"], { phase: "closed", announce: "withheld" })) return t().agent.doneElsewhere;
			store.close(item.key, "withheld");
			store.close(taskKey, "withheld");
			await sendAnnounce(store.item(taskKey) ?? item, "withheld");
			ui.refresh();
			return t().task.withheldDone(item.name);
		},
	};

	// ---- tasks we sent ----

	const outTaskCard: CardHandler = {
		kinds: ["out_task"],
		describe({ number, item }) {
			return [t().task.cardTitleOut(number, item.name), t().task.cardHintOut(number)];
		},
		detail({ number, item }) {
			return [t().task.cardTitleOut(number, item.name), ...bodyLines(String(item.data?.text ?? ""))];
		},
		canRevise: () => true,
		// The task was written by this session's agent, which has the context: hand the feedback back to it.
		async revise({ item }, feedback) {
			if (!store.claim(item.key, "send")) return t().agent.doneElsewhere;
			store.close(item.key, "revised");
			host.pi.sendMessage(
				{ customType: "pi-room-task-redo", content: t().task.redoRequest(item.name, String(item.data?.text ?? ""), feedback), display: true },
				{ deliverAs: "followUp", triggerTurn: true },
			);
			return t().task.askedRewrite;
		},
		async approve({ item }, text) {
			if (text !== undefined && text.trim() !== "") return t().task.okNoText;
			if (!enabled()) return t().task.offMsg;
			if (!store.claim(item.key, "send")) return t().agent.doneElsewhere;
			await dispatchSent(item);
			store.close(item.key, "sent");
			return (await delivery(String(item.data?.to), item.name, item.mid)).text;
		},
		async deny({ item }) {
			if (!store.claim(item.key, "send")) return t().agent.doneElsewhere;
			store.close(item.key, "denied");
			return t().task.dismissed;
		},
	};

	async function dispatchSent(item: Item): Promise<void> {
		await host.client.send(String(item.data?.to), { type: "task", body: { text: String(item.data?.text ?? "") } }, { mid: item.mid, preview: String(item.data?.text ?? "") });
	}

	function unfinishedFrom(pub: string): number {
		return store.items().filter((i) => i.kind === "task" && i.from === pub && store.taskState(i.key).phase !== "closed").length;
	}

	function sentUnfinished(): Item[] {
		return store.items().filter((i) => i.kind === "out_task" && store.outRecord(i.mid)?.type === "task" && store.sentState(i.mid).rank < 4);
	}

	async function cancelSent(mid: string): Promise<void> {
		const item = store.items().find((i) => i.kind === "out_task" && i.mid === mid);
		if (!item) return;
		if (store.sentState(mid).rank >= 4) return;
		if (!store.outcome(item.key) && !store.cardNumber(item.key)) {
			// Sent without a card (human /t): the out_task item itself is the record.
		}
		store.cancelSent(mid);
		const to = String(item.data?.to ?? "");
		try {
			await host.client.send(to, { type: "task_state", body: { of: mid, state: "cancel" } }, { mid: detMid(mid, "cancel"), preview: "cancel" });
		} catch {
			/* sweep resends */
		}
		note(store.outStatus(detMid(mid, "cancel")).state === "waiting" || !store.outRecord(detMid(mid, "cancel")) ? t().task.cancelQueued : t().task.cancelSentMsg);
		ui.refresh();
	}

	// ---- receiving a result (we asked) ----

	const resultInCard: CardHandler = {
		kinds: ["task_result"],
		pendingActions() {
			return [
				{ label: t().pending.approve, action: "approve" },
				{ label: t().pending.deny, action: "deny" },
				{ label: t().task.viewAll, action: "view" },
			];
		},
		view({ number, item }) {
			note(t().task.resultInTitle(number, item.name), receivedReport(item), true);
		},
		describe({ number, item }) {
			return [t().task.resultInTitle(number, item.name), t().task.resultInHint(number)];
		},
		closedMessage() {
			return undefined;
		},
		async approve({ item }, text) {
			if (text !== undefined && text.trim() !== "") return t().task.okNoText;
			if (!store.claim(item.key, "inject")) return t().agent.doneElsewhere;
			const question = store.outRecord(String(item.data?.of ?? ""))?.preview ?? "";
			host.pi.sendMessage(
				{
					customType: "pi-room-task-result",
					content: `${question ? `${t().agent.askedBefore(question)}\n` : ""}${t().task.fromElsewhere(item.name, String(item.data?.text ?? ""))}`,
					display: true,
				},
				{ deliverAs: "followUp", triggerTurn: true },
			);
			store.close(item.key, "delivered");
			return t().task.injected;
		},
		async deny({ item }) {
			store.close(item.key, "dismissed");
			return t().task.dismissed;
		},
	};

	function stateText(code: TaskCode, name: string): string {
		switch (code) {
			case "started": return t().task.stStarted(name);
			case "done": return t().task.stDone(name);
			case "refused": return t().task.stRefused(name);
			case "busy": return t().task.stBusy(name);
			case "stopped": return t().task.stStopped(name);
			case "interrupted": return t().task.stInterrupted(name);
			case "withheld": return t().task.stWithheld(name);
			case "disabled": return t().task.stDisabled(name);
			case "cancel": return t().task.cancelSentMsg;
		}
	}

	function onTaskState(item: Item): void {
		const code = item.data?.state as TaskCode | undefined;
		const of = String(item.data?.of ?? "");
		if (!code || !CODE_RANK[code] && code !== "cancel") { store.close(item.key, "ignored"); return; }
		// Status about a task we sent?
		const sent = store.items().find((i) => i.kind === "out_task" && i.mid === of);
		const record = store.outRecord(of);
		if (record?.type === "task" && record.to === item.from && code !== "cancel") {
			if (!store.advanceSent(of, CODE_RANK[code] as 2 | 3 | 4, { code })) {
				store.close(item.key, "ignored");
				return;
			}
			note(stateText(code, item.name));
			if (CODE_RANK[code] >= 4 && sent) store.close(sent.key, code);
			store.close(item.key, "seen");
			ui.refresh();
			return;
		}
		// A cancel for a task we received?
		if (code === "cancel") {
			const task = store.item(itemKey(item.from, of));
			if (!task || task.kind !== "task") { store.close(item.key, "ignored"); return; }
			void applyCancel(task);
			store.close(item.key, "seen");
			return;
		}
		store.close(item.key, "ignored");
	}

	async function applyCancel(task: Item): Promise<void> {
		const phase = store.taskState(task.key).phase;
		if (phase === "sending" || phase === "closed") return; // too late: the result stands
		const from: ("pending" | "running" | "review")[] = phase === "pending" ? ["pending"] : phase === "running" ? ["running"] : ["review"];
		if (!store.moveTask(task.key, from, { phase: "closed", announce: "stopped" })) return;
		if (phase === "running") runs.get(task.key)?.controller.abort();
		closeResultCard(task.key, "cancelled");
		store.close(task.key, "cancelled");
		note(t().task.cancelledByAsker(task.name, store.cardNumber(task.key) ?? 0));
		await sendAnnounce(task, "stopped");
		ui.refresh();
	}

	function onTask(item: Item): void {
		if (!store.group()) return;
		if (!enabled()) {
			// No card, no notice locally; the asker hears `disabled`.
			if (store.moveTask(item.key, ["pending"], { phase: "closed", announce: "disabled" })) {
				store.close(item.key, "disabled");
				void sendAnnounce(item, "disabled");
			} else if (store.taskState(item.key).phase === "pending") {
				store.close(item.key, "disabled");
				void sendAnnounce(item, "disabled");
			}
			return;
		}
		if (!isMember(item.from)) {
			store.close(item.key, "ignored");
			return;
		}
		if (unfinishedFrom(item.from) > LIMITS.taskPerPeer) {
			if (store.moveTask(item.key, ["pending"], { phase: "closed", announce: "busy" })) {
				store.close(item.key, "busy");
				void sendAnnounce(item, "busy");
			}
			return;
		}
		if (store.cardNumber(item.key) !== undefined) return; // redelivery after the card exists
		const card = store.ensureCard(item.key);
		note(t().task.cardTitleIn(card, item.name), String(item.data?.text ?? ""), true);
		ui.refresh();
	}

	// ---- sending tasks (human and agent) ----

	function validateSend(toName: string, raw: string): { peer?: Peer; text?: string; error?: string } {
		const group = store.group();
		if (!group) return { error: t().agent.notInGroup };
		if (!enabled()) return { error: t().task.offMsg };
		const text = sanitize(raw).trim();
		if (!text || utf8(text).length > LIMITS.textBytes) return { error: t().task.badTask };
		const peer = peerByName(toName);
		if (!peer) return { error: t().agent.noMachine(toName) };
		return { peer, text };
	}

	async function sendHuman(toName: string, raw: string): Promise<{ text: string; level?: "info" | "warning" | "error" }> {
		const check = validateSend(toName, raw);
		if (check.error || !check.peer || !check.text) return { text: check.error ?? t().task.badTask, level: "warning" };
		if (!groupOn()) return { text: t().problem.off, level: "warning" };
		const { peer, text } = check;
		const mid = randomId(16);
		const now = Date.now();
		const mine = myPub() ?? "";
		const key = itemKey(mine, mid);
		store.addItem({
			key, kind: "out_task", from: mine, name: store.group()?.name ?? "", mid, seq: 0, ts: now, receivedAt: now,
			queued: false, expiresAt: now + LIMITS.mailTtlMs, data: { to: peer.pub, toName: peer.name, text },
		});
		try {
			await host.client.send(peer.pub, { type: "task", body: { text } }, { mid, preview: text });
		} catch (error) {
			return { text: error instanceof Error ? error.message : String(error), level: "error" };
		}
		note(t().task.sentLogTitle(peer.name), text, true);
		return delivery(peer.pub, peer.name, mid);
	}

	/** What became of a task just queued: waiting for the network, in the mailbox, received, or silence. */
	async function delivery(pub: string, name: string, mid: string): Promise<{ text: string; level?: "info" | "warning" }> {
		const online = () => host.client.snapshot().peers.some((p) => p.pub === pub && p.online);
		const end = Date.now() + receiptWaitMs;
		while (store.outStatus(mid).state !== "delivered" && online() && Date.now() < end) await sleep(50);
		const state = store.outStatus(mid).state;
		if (state === "delivered") return { text: t().task.sentTo(name) };
		if (state === "waiting") return { text: t().task.sentWaiting(name) };
		return online() ? { text: t().task.sentNoReceipt(name), level: "warning" } : { text: t().task.sentMailbox(name) };
	}

	async function createFromAgent(toName: string, raw: string, signal?: AbortSignal): Promise<string> {
		if (signal?.aborted) return t().task.agentStopped;
		const check = validateSend(toName, raw);
		if (check.error || !check.peer || !check.text) return check.error ?? t().task.badTask;
		if (!groupOn()) return t().agent.offForTool;
		const { peer, text } = check;
		if ((agentCounts.get(peer.pub) ?? 0) >= LIMITS.taskPerPeer || agentTotal >= LIMITS.taskPerRun) return t().task.tooManyTasks;
		agentCounts.set(peer.pub, (agentCounts.get(peer.pub) ?? 0) + 1);
		agentTotal += 1;
		const mid = randomId(16);
		const now = Date.now();
		const key = itemKey("", mid);
		store.addItem({
			key, kind: "out_task", from: peer.pub, name: peer.name, mid, seq: 0, ts: now, receivedAt: now,
			queued: false, expiresAt: now + LIMITS.mailTtlMs, data: { to: peer.pub, toName: peer.name, text },
		});
		const card = store.ensureCard(key);
		note(t().task.outCardNote(card, peer.name), text, true);
		ui.refresh();
		return t().task.agentCreated(card);
	}

	/** What was being written, until it is sent or Pi closes. */
	let draft = "";

	async function assignFlow(): Promise<void | "close"> {
		for (;;) {
			const others = host.client.snapshot().peers.filter((p) => !p.self);
			if (others.length === 0) {
				ui.notify(t().compose.noOthers, "warning");
				return;
			}
			const label = (p: Peer) => `${p.name} · ${p.online ? "online" : "offline"}`;
			const only = others.length === 1;
			const picked = only ? label(others[0]!) : await ui.select(t().task.assignTitle, others.map(label), "task-to");
			if (!picked) return;
			const peer = others.find((p) => label(p) === picked) ?? others.find((p) => p.name === picked.split(" · ")[0]);
			if (!peer) return;
			// Unfinished sent tasks can be cancelled from here.
			const unfinished = sentUnfinished().filter((i) => i.data?.to === peer.pub);
			if (unfinished.length > 0) {
				const options = [t().task.newTask, ...unfinished.map((i) => t().task.cancelItem(peer.name, sanitizeLine(String(i.data?.text ?? ""), 40))), t().list.back];
				const choice = await ui.select(t().task.cancelTitle, options, "task-cancel");
				if (!choice) return;
				if (choice === t().list.back) {
					if (only) return;
					continue;
				}
				if (choice !== t().task.newTask) {
					const target = unfinished[options.indexOf(choice) - 1];
					if (target) await cancelSent(target.mid);
					continue;
				}
			}
			for (;;) {
				const text = await ui.editor(t().task.writeTask(peer.name), draft || undefined);
				if (text === undefined) {
					if (only) return; // nothing to go back to
					break; // Esc: back to the machine list, draft kept
				}
				draft = text;
				if (text.trim() === "") continue;
				const sent = await sendHuman(peer.name, text.trim());
				ui.notify(sent.text, sent.level ?? "info");
				if (sent.level !== "error") draft = "";
				return sent.level === "error" || sent.level === "warning" ? undefined : "close";
			}
		}
	}

	const peerNameOf = (pub: string): string =>
		host.client.snapshot().peers.find((p) => p.pub === pub)?.name ?? t().recent.otherMachine;

	function setEnabled(on: boolean): void {
		const group = store.group();
		if (!group) return;
		store.updateGroup((state) => {
			state.tasks = on;
			return state;
		});
		if (on) {
			sweepDead();
			void sweep();
			ui.refresh();
			return;
		}
		// Off: stop the running job, close waiting cards (result included), announce `disabled`.
		// A result already sending is left to finish.
		for (const item of store.items()) {
			if (item.kind !== "task") continue;
			const phase = store.taskState(item.key).phase;
			if (phase === "pending") {
				if (store.moveTask(item.key, ["pending"], { phase: "closed", announce: "disabled" })) {
					store.close(item.key, "disabled");
					void sendAnnounce(item, "disabled");
				}
			} else if (phase === "running") {
				runs.get(item.key)?.controller.abort();
				if (store.moveTask(item.key, ["running"], { phase: "closed", announce: "disabled" })) {
					closeResultCard(item.key, "disabled");
					store.close(item.key, "disabled");
					void sendAnnounce(item, "disabled");
				}
			} else if (phase === "review") {
				if (store.moveTask(item.key, ["review"], { phase: "closed", announce: "disabled" })) {
					closeResultCard(item.key, "disabled");
					store.close(item.key, "disabled");
					void sendAnnounce(item, "disabled");
				}
			}
		}
		ui.refresh();
	}

	const ops: TaskOps = {
		enabled,
		setEnabled,
		sendHuman,
		createFromAgent,
		cancelSent,
		assignFlow,
	};

	host.pi.on("agent_start", () => {
		agentCounts.clear();
		agentTotal = 0;
	});

	return {
		cards: [taskCard, resultCard, outTaskCard, resultInCard],
		tasks: ops,
		onItem(item: Item) {
			// The result handler needs the card before anything closes the item.
			if (item.kind === "task_result") return onTaskResultDispatch(item);
			if (store.outcome(item.key) !== undefined && item.kind !== "task" && item.kind !== "task_state") return;
			switch (item.kind) {
				case "task": return onTask(item);
				case "task_state": return onTaskState(item);
				default: return;
			}
		},
		shutdown() {
			// `/chat off` and session shutdown: stop the worker; the move (announce
			// `interrupted`) is recorded now and swept when this machine is back.
			for (const item of store.items()) {
				if (item.kind !== "task" || !runs.has(item.key)) continue;
				if (store.taskState(item.key).phase !== "running") continue;
				runs.get(item.key)?.controller.abort();
				if (store.taskState(item.key).revising) {
					store.moveTask(item.key, ["running"], { phase: "review", revision: store.taskState(item.key).revision });
					continue;
				}
				if (store.moveTask(item.key, ["running"], { phase: "closed", announce: "interrupted" })) {
					store.close(item.key, "interrupted");
					void sendAnnounce(item, "interrupted");
				}
			}
		},
	};

	function receivedReport(item: Item): string {
		const files = Array.isArray(item.data?.files) ? (item.data.files as string[]) : [];
		return [
			String(item.data?.text ?? ""),
			"",
			changedText((item.data?.changed as string[]) ?? []),
			files.length ? t().task.filesLine(files.join(", ")) : t().task.filesNone,
		].join("\n");
	}

	function onTaskResultDispatch(item: Item): void {
		const of = String(item.data?.of ?? "");
		const sent = store.items().find((i) => i.kind === "out_task" && i.mid === of);
		const record = store.outRecord(of);
		if (record?.type !== "task" || record.to !== item.from) {
			store.close(item.key, "ignored");
			return;
		}
		if (!store.advanceSent(of, 4, { code: "result", key: item.key }) && store.sentState(of).data?.key !== item.key) {
			store.close(item.key, "ignored");
			return;
		}
		if (sent) store.close(sent.key, "result");
		const card = store.ensureCard(item.key);
		ui.entry({ direction: "in", title: `${t().task.resultEntryTitle(item.name)} · [${card}]`, body: receivedReport(item), full: true, ts: item.ts });
		ui.refresh();
	}
}
