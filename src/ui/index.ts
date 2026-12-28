/**
 * pi-room TUI: /chat, /m, /ok, /no, entry renderer, card widget and status.
 * Silent unless ctx.mode === "tui" and this is not a sub-agent child;
 * human messages only ever reach appendEntry, never the model context.
 * File (T5) and agent (T6) plug in through FeatureFactory/CardHandler.
 */
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir, hostname as osHostname } from "node:os";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
	RoomError,
	type Card,
	type CardHandler,
	type Connect,
	type Feature,
	type FeatureFactory,
	type MenuEntry,
	type RoomClient,
	type RoomEntry,
	type RoomHost,
	type RoomUi,
	type SocketLike,
} from "../interfaces.ts";
import { lang, problemText, setLang, t, useLanguageDir } from "../i18n/index.ts";
import { randomId } from "../protocol/encoding.ts";
import { InviteError, isRelayUrl } from "../protocol/invite.ts";
import { LIMITS } from "../protocol/limits.ts";
import { sanitizeLine, isName, normalizeName, suggestName } from "../protocol/sanitize.ts";
import { createMenu, cursorIndex, type Cursor } from "./menu.ts";
import { readRelay, writeRelay, footerShown, setFooterShown } from "./prefs.ts";
import { itemKey, RoomStore, type Item, type RoomStore as RoomStoreType } from "../store/store.ts";
import { createRoomClient } from "../client/index.ts";
import {
	approvalMode,
	approvalWord,
	entryLines,
	fit,
	wrapLine,
	fmtCountdown,
	fmtSize,
	fmtTime,
	fmtWhen,
	outStatusText,
	statusLineFor,
} from "./render.ts";

export { approvalMode, entryLines, statusLineFor, outStatusText, fmtWhen, fmtTime } from "./render.ts";

export interface RoomUiOptions {
	store?: RoomStoreType;
	connect?: Connect;
	features?: FeatureFactory[];
	/** Clipboard writer; the host's own when not given. */
	copy?: (text: string) => Promise<void>;
}

const defaultConnect: Connect = (url) => {
	const WS = (globalThis as any).WebSocket;
	if (!WS) throw new Error(t().error.noWebSocket);
	return new WS(url) as SocketLike;
};

const textBytes = (text: string): number => new TextEncoder().encode(text).length;

export function createRoom(pi: ExtensionAPI, options?: RoomUiOptions): void {
	if (process.env.PI_SUBAGENT_TAB_CHILD === "1") return;

	const store: RoomStoreType = options?.store ?? new RoomStore();
	useLanguageDir(store.root);
	let client: RoomClient | undefined;
	let ctxRef: ExtensionContext | undefined;
	let modeTui = false;
	let reminded = false;
	let features: Feature[] | undefined;
	let featuresTried = false;
	let widgetCtx: ExtensionContext | undefined;
	let widgetTui: { requestRender(): void } | undefined;
	let sessionStartedAt = 0;
	let lastStarAt = 0;
	let blockedNotified: string | undefined;
	let awayBuffer: Item[] = [];
	let awayTimer: ReturnType<typeof setTimeout> | undefined;
	const liveLines = new Map<string, () => string>();
	const sentChats = new Map<string, { toName: string }>();
	const notedDelivered = new Set<string>();
	const problemSeen = new Map<string, number>();

	const ensureClient = (): RoomClient => {
		if (!client) {
			client = createRoomClient({
				store,
				connect: options?.connect ?? defaultConnect,
				hostname: osHostname(),
			});
			client.subscribe(onClientEvent);
		}
		return client;
	};

	/** The last message, repeated on top of the menu that comes back after an action. */
	let lastNotice: string | undefined;

	/** Cursor per screen, forgotten when a command starts over. */
	const cursors = new Map<string, Cursor>();

	async function choose(title: string, options: string[], screen?: string): Promise<string | undefined> {
		const ctx = ctxRef;
		if (!ctx) return undefined;
		if (typeof ctx.ui.custom !== "function") return ctx.ui.select(title, options);
		const start = cursorIndex(options, screen ? cursors.get(screen) : undefined);
		const at = await ctx.ui.custom<number | undefined>((tui, theme, keys, done) =>
			createMenu(title, options, start, theme, keys, done, () => tui.requestRender()),
		);
		if (at === undefined) return undefined;
		const label = options[at]!;
		if (screen) cursors.set(screen, { label, index: at });
		return label;
	}

	const ui: RoomUi = {
		notify: (text, level) => {
			lastNotice = fit(text, 200);
			ctxRef?.ui.notify(fit(text, 500), level ?? "info");
		},
		entry: (entry) => {
			try {
				pi.appendEntry("pi-room", entry);
			} catch {
				/* no session yet */
			}
		},
		live: (id, line) => {
			if (line === undefined) liveLines.delete(id);
			else liveLines.set(id, () => sanitizeLine(typeof line === "function" ? line() : line));
			refresh();
		},
		refresh: () => refresh(),
		select: (title, opts, screen) => choose(title, opts, screen),
		input: async (title, placeholder) => (ctxRef ? await ctxRef.ui.input(title, placeholder) : undefined),
		editor: async (title, prefill) => (ctxRef ? await ctxRef.ui.editor(title, prefill) : undefined),
		confirm: async (title, message) => (ctxRef ? await ctxRef.ui.confirm(title, message) : false),
	};

	const host: RoomHost = {
		pi,
		get client() {
			return ensureClient();
		},
		store,
		ui,
		context: () => ctxRef,
	};

	const ensureFeatures = (): Feature[] => {
		if (!featuresTried) {
			featuresTried = true;
			const made: Feature[] = [];
			for (const factory of options?.features ?? []) {
				try {
					made.push(factory(host));
				} catch (error) {
					ctxRef?.ui.notify(t().error.featureLoad(errorText(error)), "warning");
				}
			}
			features = made;
		}
		return features ?? [];
	};

	function errorText(error: unknown): string {
		if (error instanceof InviteError) {
			return error.problem === "format"
				? t().problem.invite_format
				: error.problem === "expired"
					? t().problem.invite_expired
					: t().error.inviteRelay;
		}
		if (error instanceof RoomError) return problemText(error.code) ?? (error.message !== error.code ? error.message : t().error.unknown);
		if (error instanceof Error) {
			if ((error as Error & { code?: string }).code === "join_rejected") return t().problem.join_rejected;
			if (error.name === "AbortError") return t().error.aborted;
			return error.message;
		}
		return String(error);
	}

	function pendingCards(): Card[] {
		try {
			return store.pendingCards().map((entry) => ({ number: entry.card, item: entry.item }));
		} catch {
			return [];
		}
	}

	function refresh(): void {
		const ctx = ctxRef;
		if (!ctx || !modeTui) return;
		const c = ensureClient();
		const snap = c.snapshot();
		const line = statusLineFor(snap, pendingCards().length, { star: Date.now() - lastStarAt < 10_000 });
		try {
			ctx.ui.setStatus("pi-room", footerShown(store.root) ? line : undefined);
		} catch {
			/* footer gone */
		}
		if (widgetCtx !== ctx) {
			widgetCtx = ctx;
			try {
				ctx.ui.setWidget("pi-room", ((tui: any, theme: any) => {
					widgetTui = tui;
					return {
						render(width: number): string[] {
							return widgetLines(width).map((l) => (l.startsWith("[") ? l : theme.fg("dim", l)));
						},
						invalidate(): void {},
					};
				}) as any);
			} catch {
				/* widget unsupported */
			}
		} else {
			try {
				widgetTui?.requestRender();
			} catch {
				/* ignore */
			}
		}
		if (snap.connection === "blocked" && blockedNotified !== snap.blockedReason) {
			blockedNotified = snap.blockedReason;
			ctx.ui.notify(
				snap.blockedReason === "removed" ? t().problem.removed : t().problem.log_mismatch,
				"error",
			);
		} else if (snap.connection !== "blocked") {
			blockedNotified = undefined;
		}
	}

	const WRAP_KINDS = new Set(["ask", "task", "out_task", "out_result", "task_result"]);

	function widgetLines(width: number): string[] {
		const c = ensureClient();
		const snap = c.snapshot();
		const out: string[] = [];
		const push = (line: string, wrapIt = false) => {
			if (wrapIt && width > 0) out.push(...wrapLine(line, width));
			else out.push(fit(line, width));
		};
		if (snap.active) {
			const cards = pendingCards();
			if (cards.length > 0) push(t().pending.header);
			for (const card of cards) for (const line of describeCard(card)) push(line, WRAP_KINDS.has(card.item.kind));
		}
		for (const line of liveLines.values()) push(line());
		if (snap.connection === "connecting" || snap.connection === "reconnecting") push(t().problem.connecting);
		return out;
	}

	// ---- cards ----

	function fingerprintOf(item: Item): string {
		const peer = ensureClient().snapshot().peers.find((p) => p.pub === item.from);
		return peer?.fingerprint ?? createHash("sha256").update(item.from, "utf8").digest("hex").slice(0, 8);
	}

	const joinHandler: CardHandler = {
		kinds: ["join"],
		describe(card) {
			const fp = fingerprintOf(card.item);
			const lines = [t().card.join(card.number, card.item.name, fp)];
			if (card.item.expiresAt > Date.now()) lines.push(t().card.joinTimer(fp, fmtCountdown(card.item.expiresAt)));
			return lines;
		},
		async approve(card) {
			await ensureClient().approveJoin(card.item);
			return t().card.joinApproved(card.item.name);
		},
		async deny(card) {
			await ensureClient().rejectJoin(card.item);
			return t().card.joinDenied(card.item.name);
		},
	};

	const askFallback: CardHandler = {
		kinds: ["ask"],
		describe(card) {
			return [
				t().card.ask(card.number, card.item.name, sanitizeLine(String(card.item.data?.question ?? ""), 160)),
				t().card.askHint(card.number),
			];
		},
		async approve(card, text) {
			if (store.claim(card.item.key, "send") === 0) return t().problem.card_done_elsewhere;
			const byHuman = text !== undefined && text !== "";
			const reply = byHuman ? text! : t().card.noAgent;
			await ensureClient().send(
				card.item.from,
				{
					type: "answer",
					body: { of: card.item.mid, ok: byHuman, text: reply, by: byHuman ? "human" : "agent" },
				},
				{ preview: reply },
			);
			store.close(card.item.key, "answered");
			return t().card.answerSent(card.item.name);
		},
		async deny(card) {
			if (store.claim(card.item.key, "send") === 0) return t().problem.card_done_elsewhere;
			const reply = t().card.noAgent;
			await ensureClient().send(
				card.item.from,
				{ type: "answer", body: { of: card.item.mid, ok: false, text: reply, by: "agent" } },
				{ preview: reply },
			);
			store.close(card.item.key, "denied");
			return t().card.agentDenied(card.item.name);
		},
	};

	const fileFallback: CardHandler = {
		kinds: ["file"],
		describe(card) {
			const data = card.item.data ?? {};
			return [
				t().card.file(card.number, card.item.name, String(data.name ?? ""), fmtSize(Number(data.size ?? 0))),
				t().incoming.filesUnsupported,
			];
		},
		async approve() {
			return t().card.filesUnsupported;
		},
		async deny() {
			return t().card.filesUnsupported;
		},
	};

	const answerFallback: CardHandler = {
		kinds: ["answer"],
		describe(card) {
			return [
				t().card.lateAnswer(card.number, card.item.name, sanitizeLine(String(card.item.data?.text ?? ""), 160)),
				`/ok ${card.number} · /no ${card.number}`,
			];
		},
		async approve(card) {
			store.close(card.item.key, "seen");
			return t().card.lateAnswerUnsupported;
		},
		async deny(card) {
			store.close(card.item.key, "seen");
			return t().card.lateAnswerDropped;
		},
	};

	const builtins: CardHandler[] = [joinHandler, askFallback, fileFallback, answerFallback];

	function featureCardHandler(kind: Item["kind"]): CardHandler | undefined {
		for (const feature of ensureFeatures()) {
			const handler = (feature.cards ?? []).find((h) => h.kinds.includes(kind));
			if (handler) return handler;
		}
		return undefined;
	}

	function cardHandler(item: Item): CardHandler | undefined {
		return featureCardHandler(item.kind) ?? builtins.find((h) => h.kinds.includes(item.kind));
	}

	function describeCard(card: Card): string[] {
		const handler = cardHandler(card.item);
		try {
			const lines = handler?.describe(card);
			if (lines && lines.length > 0) return lines.map((line) => sanitizeLine(line, 500));
		} catch {
			/* fall through */
		}
		return [`[${card.number}] ${card.item.name} · ${card.item.kind}`];
	}

	async function approveCard(card: Card, text?: string, mention = false, opts?: { cwd?: string }): Promise<void> {
		const handler = cardHandler(card.item);
		if (!handler) {
			ui.notify(t().pending.unhandled, "warning");
			return;
		}
		try {
			const result = await handler.approve(card, text, opts);
			ui.notify(result ?? (mention ? t().pending.handled(describeCard(card)[0]!) : t().pending.approved), "info");
		} catch (error) {
			ui.notify(errorText(error), "error");
		}
		refresh();
	}

	/** The whole content of a card, for the pending screen. */
	function detailCard(card: Card): string[] {
		const lines = cardHandler(card.item)?.detail?.(card);
		return lines?.length ? lines.map((line) => sanitizeLine(line, 500)) : describeCard(card);
	}

	/** `/r`: ask for the feedback when none was typed. False when nothing was done. */
	async function reviseCard(card: Card, typed?: string): Promise<boolean> {
		const handler = cardHandler(card.item);
		if (!handler?.revise) {
			ui.notify(t().command.cannotRevise(card.number), "warning");
			return false;
		}
		const feedback = (typed ?? (await ui.input(t().command.feedbackPrompt)))?.trim();
		if (!feedback) return false;
		try {
			ui.notify((await handler.revise(card, feedback)) ?? "", "info");
		} catch (error) {
			ui.notify(errorText(error), "error");
		}
		refresh();
		return true;
	}

	async function denyCard(card: Card): Promise<void> {
		const handler = cardHandler(card.item);
		if (!handler) {
			ui.notify(t().pending.unhandled, "warning");
			return;
		}
		try {
			const result = await handler.deny(card);
			ui.notify(result ?? t().pending.denied, "info");
		} catch (error) {
			ui.notify(errorText(error), "error");
		}
		refresh();
	}

	function closedCardMessage(item: Item): string | undefined {
		try {
			return cardHandler(item)?.closedMessage?.({ number: store.cardNumber(item.key) ?? 0, item });
		} catch {
			return undefined;
		}
	}

	// ---- client events ----

	function onClientEvent(event: Parameters<Parameters<RoomClient["subscribe"]>[0]>[0]): void {
		switch (event.type) {
			case "changed":
				refresh();
				return;
			case "item":
				handleItem(event.item);
				return;
			case "out": {
				const status = store.outStatus(event.mid);
				if (status.state === "delivered" && !notedDelivered.has(event.mid)) {
					const info = sentChats.get(event.mid);
					const record = store.outRecord(event.mid);
					if (info && record?.type === "chat") {
						notedDelivered.add(event.mid);
						ui.entry({ direction: "note", title: t().compose.received(info.toName, fmtTime(status.at)), ts: status.at });
					}
				}
				refresh();
				return;
			}
			case "problem": {
				const key = `${event.problem}:${event.ref ?? ""}`;
				const last = problemSeen.get(key) ?? 0;
				if (Date.now() - last > 60_000) {
					problemSeen.set(key, Date.now());
					const text = problemText(event.problem) ?? problemText(event.ref ?? "");
					if (text) ui.notify(text, "warning");
				}
				refresh();
				return;
			}
		}
	}

	function handleItem(item: Item): void {
		// Items that waited in the mailbox while away arrive as one burst after
		// session_start: summarize instead of spamming the transcript.
		if (item.queued && sessionStartedAt > 0 && Date.now() - sessionStartedAt < 2000) {
			awayBuffer.push(item);
			if (!awayTimer) {
				awayTimer = setTimeout(() => {
					awayTimer = undefined;
					flushAway();
				}, 800);
				awayTimer.unref?.();
			}
			refresh();
			return;
		}
		renderItem(item);
	}

	function flushAway(): void {
		let items = awayBuffer;
		awayBuffer = [];
		if (items.length === 0) return;
		if (items.length === 1) {
			renderItem(items[0]!);
			return;
		}
		for (const item of items) {
			if (item.kind === "ask" || item.kind === "file" || item.kind === "answer" || item.kind === "task" || item.kind === "task_result" || item.kind === "task_state") runFeatureItems(item);
		}
		// Tasks, their states and results write their own lines once checked; never repeat their raw text here.
		items = items.filter((item) => item.kind !== "task" && item.kind !== "task_state" && item.kind !== "task_result");
		if (items.length === 0) return refresh();
		const bySender = new Map<string, number>();
		let files = 0;
		const askCards: number[] = [];
		const texts: string[] = [];
		for (const item of items) {
			// "Open and see": the summary carries what was said, not just how much.
			const said = item.kind === "chat" || item.kind === "answer" ? item.data?.text : item.kind === "ask" ? item.data?.question : undefined;
			if (said !== undefined) texts.push(`${item.kind === "chat" ? item.name : t().incoming.agentOf(item.name)} · ${fmtWhen(item.ts)}: ${String(said)}`);
			if (item.kind === "join") {
				const n = store.cardNumber(item.key);
				texts.push(`${t().incoming.wantsInShort(item.name)}${n === undefined ? "" : ` · /ok ${n} · /no ${n}`}`);
			}
			if (item.kind === "chat") bySender.set(item.name, (bySender.get(item.name) ?? 0) + 1);
			else if (item.kind === "file") files++;
			else if (item.kind === "ask") {
				const n = store.cardNumber(item.key);
				if (n !== undefined) askCards.push(n);
			}
		}
		const parts: string[] = [];
		for (const [name, count] of bySender) parts.push(t().incoming.countFrom(count, name));
		if (files > 0) parts.push(t().incoming.files(files));
		if (askCards.length > 0) parts.push(t().incoming.questions(askCards.length, askCards.map((n) => `[${n}]`).join(" ")));
		const now = Date.now();
		lastStarAt = now;
		ui.entry({
			direction: "note",
			title: t().incoming.away(fmtTime(now)),
			body: [parts.length > 0 ? parts.join(" · ") : t().incoming.newItems(items.length), ...texts].join("\n"),
			full: true,
			ts: now,
		});
		refresh();
	}

	function runFeatureItems(item: Item): void {
		for (const feature of ensureFeatures()) {
			try {
				void Promise.resolve(feature.onItem?.(item)).catch((error) => {
					ui.notify(t().error.itemFailed(errorText(error)), "warning");
				});
			} catch (error) {
				ui.notify(t().error.itemFailed(errorText(error)), "warning");
			}
		}
	}

	function renderItem(item: Item): void {
		lastStarAt = Date.now();
		runFeatureItems(item);
		const when = fmtWhen(item.ts);
		switch (item.kind) {
			case "chat":
				ui.entry({ direction: "in", title: `${item.name} · ${when}`, body: String(item.data?.text ?? ""), ts: item.ts });
				break;
			case "join": {
				const card = store.cardNumber(item.key);
				ui.entry({
					direction: "note",
					title: t().incoming.wantsIn(item.name, fingerprintOf(item)),
					body: card !== undefined ? t().incoming.joinHint(card) : undefined,
					ts: item.ts,
				});
				break;
			}
			case "ask": {
				ui.entry({
					direction: "in",
					title: `${t().incoming.agentOf(item.name)} · ${when}`,
					body: String(item.data?.question ?? ""),
					ts: item.ts,
				});
				if (!featureCardHandler("ask")) {
					// Nobody here can answer agent questions (T6 not installed):
					// reply once, honestly, and close the card.
					void (async () => {
						const handler = askFallback;
						try {
							const result = await handler.approve({ number: store.cardNumber(item.key) ?? 0, item });
							if (result) ui.notify(result, "info");
						} catch (error) {
							ui.notify(errorText(error), "warning");
						}
						refresh();
					})();
				}
				break;
			}
			case "answer":
				// Handed straight to the waiting tool: its result shows it, a second copy only repeats.
				if (store.outcome(item.key) === "delivered") break;
				ui.entry({
					direction: "in",
					title: `${item.data?.by === "human" ? t().incoming.answeredByHuman(item.name) : t().incoming.agentOf(item.name)} · ${when}`,
					body: String(item.data?.text ?? ""),
					ts: item.ts,
				});
				break;
			case "file": {
				const hasFeature = Boolean(featureCardHandler("file"));
				ui.entry({
					direction: "in",
					title: t().incoming.sentFile(item.name, when),
					body: `${String(item.data?.name ?? "file")} · ${fmtSize(Number(item.data?.size ?? 0))}${hasFeature ? "" : ` · ${t().incoming.filesUnsupported}`}`,
					ts: item.ts,
				});
				break;
			}
			case "task":
				if (!featureCardHandler("task")) {
					ui.entry({ direction: "in", title: `${t().task.inLogTitle(item.name)} · ${when}`, body: String(item.data?.text ?? ""), ts: item.ts });
				}
				break;
			case "task_result":
				if (!featureCardHandler("task_result")) {
					ui.entry({ direction: "in", title: `${t().task.resultEntryTitle(item.name)} · ${when}`, body: String(item.data?.text ?? ""), ts: item.ts });
				}
				break;
			case "task_state":
			case "out_task":
			case "out_result":
				break;
			case "out_ask":
			case "out_file":
				break;
		}
		refresh();
	}

	// ---- chat sending ----

	async function awaitDelivery(mid: string, timeoutMs = 1500) {
		const end = Date.now() + timeoutMs;
		let status = store.outStatus(mid);
		while (status.state === "stored" && Date.now() < end) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			status = store.outStatus(mid);
		}
		return status;
	}

	async function sendChat(targetName: string, text: string): Promise<boolean> {
		const c = ensureClient();
		c.focus();
		if (textBytes(text) > LIMITS.textBytes) {
			ui.notify(t().compose.tooLong, "warning");
			return false;
		}
		const snap = c.snapshot();
		try {
			if (targetName === "all") {
				const others = snap.peers.filter((p) => !p.self);
				if (others.length === 0) {
					ui.notify(t().compose.noOthers, "warning");
					return false;
				}
				const batch = randomId(16);
				let sent = 0;
				for (const peer of others) {
					const { mid, status } = await c.send(peer.pub, { type: "chat", body: { text, room: true } }, { preview: text, batch });
					sentChats.set(mid, { toName: peer.name });
					void status;
					sent++;
				}
				ui.entry({
					direction: "out",
					title: t().compose.toRoom(fmtTime(Date.now()), sent, others.length),
					body: text,
					ts: Date.now(),
				});
			} else {
				const peer = snap.peers.find((p) => p.name === targetName);
				if (!peer) {
					ui.notify(t().compose.unknownName(targetName), "error");
					return false;
				}
				if (peer.self) {
					ui.notify(t().compose.self, "warning");
					return false;
				}
				const sent = await c.send(peer.pub, { type: "chat", body: { text, room: false } }, { preview: text });
				const { mid } = sent;
				// For someone online the receipt is moments away: show one line instead of two.
				const status = peer.online && sent.status.state === "stored" ? await awaitDelivery(mid) : sent.status;
				if (status.state === "delivered") notedDelivered.add(mid);
				sentChats.set(mid, { toName: peer.name });
				ui.entry({
					direction: "out",
					title: t().compose.toOne(peer.name, fmtTime(Date.now()), outStatusText(status, peer.name)),
					body: text,
					ts: Date.now(),
				});
			}
		} catch (error) {
			ui.notify(errorText(error), error instanceof RoomError && error.code === "off" ? "warning" : "error");
			return false;
		}
		refresh();
		return true;
	}

	/** Pick a recipient, write, send. Esc in the editor goes back to the recipients. */
	async function composeChat(preselect?: string): Promise<void | "close"> {
		for (;;) {
			const snap = ensureClient().snapshot();
			let target = preselect;
			if (!target) {
				const others = snap.peers.filter((p) => !p.self);
				if (others.length === 0) {
					ui.notify(t().compose.noOthers, "warning");
					return;
				}
				const room = t().compose.room;
				const options = [...others.map((p) => `${p.name} · ${p.online ? "online" : "offline"}`), room];
				const picked = await ui.select(t().compose.recipient, options, "chat-to");
				if (!picked) return;
				target = picked === room ? "all" : picked.split(" · ")[0]!;
			}
			const peer = target === "all" ? undefined : snap.peers.find((p) => p.name === target);
			const text = await ui.editor(target === "all" ? t().compose.writeRoom : t().compose.writeOne(peer?.name ?? target));
			if (text !== undefined && text.trim() !== "") return (await sendChat(target, text)) ? "close" : undefined;
			if (preselect) return;
		}
	}

	// ---- menu flows ----

	/** Ask for a folder until it exists; undefined when the owner steps back. */
	async function promptFolder(): Promise<string | undefined> {
		for (;;) {
			const cwd = ctxRef?.cwd ?? process.cwd();
			const typed = (await ui.input(t().task.folderPrompt(cwd)))?.trim().replace(/^"|"$/g, "");
			if (typed === undefined) return undefined;
			if (typed === "") return cwd;
			const path = /^[A-Za-z]:$/.test(typed) ? `${typed}\\` : resolve(typed);
			if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) return path;
			ui.notify(t().task.folderMissing(typed), "error");
		}
	}

	async function pendingFlow(): Promise<void> {
		for (let handled = 0; ; handled++) {
			const cards = pendingCards();
			if (cards.length === 0) {
				ui.notify(handled === 0 ? t().pending.none : t().pending.noneLeft);
				return;
			}
			const picked = await ui.select(t().pending.title, cards.map((c) => describeCard(c)[0]!), "pending");
			if (!picked) return;
			const card = cards.find((c) => describeCard(c)[0] === picked);
			if (!card) return;
			const extra = (() => {
				try {
					return cardHandler(card.item)?.pendingActions?.(card);
				} catch {
					return undefined;
				}
			})();
			if (extra && extra.length > 0) {
				const options = [...extra.map((a) => a.label), t().list.back];
				const pickedAction = await ui.select(detailCard(card).join("\n"), options, "card");
				// Esc or Back goes back one level, to the list of cards.
				if (!pickedAction || pickedAction === t().list.back) continue;
				const chosen = extra.find((a) => a.label === pickedAction);
				if (!chosen) return;
				// The menu closes so the text just written can be read.
				if (chosen.action === "view") return cardHandler(card.item)?.view?.(card);
				if (chosen.action === "revise") {
					if (await reviseCard(card)) return;
					continue;
				}
				if (chosen.action === "approve") await approveCard(card);
				else if (chosen.action === "deny") await denyCard(card);
				else {
					const cwd = await promptFolder();
					if (cwd !== undefined) await approveCard(card, undefined, false, { cwd });
				}
				continue;
			}
			const { approve, deny, answerSelf, yourAnswer } = t().pending;
			const options = [approve, deny];
			const redo = cardHandler(card.item)?.canRevise?.(card) ? t().pending.revise : undefined;
			if (redo) options.push(redo);
			if (card.item.kind === "ask") options.push(answerSelf);
			options.push(t().list.back);
			const action = await ui.select(detailCard(card).join("\n"), options, "card");
			if (redo && action === redo) {
				await reviseCard(card);
				continue;
			}
			if (action === approve) await approveCard(card);
			else if (action === deny) await denyCard(card);
			else if (action === answerSelf) {
				const text = await ui.editor(yourAnswer);
				if (text !== undefined) await approveCard(card, text);
			}
		}
	}

	function recentLines(): { label: string; full: string; ts: number }[] {
		const snap = ensureClient().snapshot();
		const nameOfPub = (pub: string): string => snap.peers.find((p) => p.pub === pub)?.name ?? t().recent.otherMachine;
		const rows: { label: string; full: string; ts: number }[] = [];
		for (const item of store.items()) {
			const time = fmtWhen(item.receivedAt);
			let label = "";
			let full = "";
			switch (item.kind) {
				case "chat":
					label = `${time} ${item.name}: ${sanitizeLine(String(item.data?.text ?? ""), 70)}`;
					full = `${item.name} · ${time}\n${String(item.data?.text ?? "")}`;
					break;
				case "ask":
					label = t().recent.ask(time, item.name, sanitizeLine(String(item.data?.question ?? ""), 60));
					full = `${t().incoming.agentOf(item.name)} · ${time}\n${String(item.data?.question ?? "")}`;
					break;
				case "answer":
					label = t().recent.answer(time, item.name, sanitizeLine(String(item.data?.text ?? ""), 60));
					full = `${item.name} · ${time}\n${String(item.data?.text ?? "")}`;
					break;
				case "file":
					label = t().recent.file(time, item.name, sanitizeLine(String(item.data?.name ?? ""), 50));
					full = label;
					break;
				case "join":
					label = t().recent.join(time, item.name);
					full = label;
					break;
				case "out_ask":
					label = t().recent.youAsked(time, nameOfPub(String(item.data?.to ?? "")), sanitizeLine(String(item.data?.question ?? ""), 55));
					full = label;
					break;
				case "out_file":
					label = t().recent.youSentFile(time, sanitizeLine(String(item.data?.name ?? ""), 50));
					full = label;
					break;
				case "task":
					label = t().task.inLogTitle(item.name) + `: ${sanitizeLine(String(item.data?.text ?? ""), 60)}`;
					full = `${t().task.inLogTitle(item.name)} · ${time}\n${String(item.data?.text ?? "")}`;
					break;
				case "task_result":
					label = t().task.resultEntryTitle(item.name) + `: ${sanitizeLine(String(item.data?.text ?? ""), 60)}`;
					full = `${t().task.resultEntryTitle(item.name)} · ${time}\n${String(item.data?.text ?? "")}`;
					break;
				case "out_task":
					label = t().task.sentLogTitle(nameOfPub(String(item.data?.to ?? ""))) + `: ${sanitizeLine(String(item.data?.text ?? ""), 55)}`;
					full = label;
					break;
				case "out_result":
					label = t().task.resultTitle(store.cardNumber(item.key) ?? 0, item.name);
					full = label;
					break;
				case "task_state":
					continue;
			}
			rows.push({ label, full, ts: item.receivedAt });
		}
		for (const record of store.outRecords()) {
			if (record.type !== "chat") continue;
			const time = fmtWhen(record.createdAt);
			rows.push({
				label: t().recent.youSent(time, record.toName, sanitizeLine(record.preview, 65)),
				full: `${t().recent.youSentFull(record.toName, time, outStatusText(store.outStatus(record.mid, record.createdAt), record.toName))}\n${record.preview}`,
				ts: record.createdAt,
			});
		}
		return rows.sort((a, b) => a.ts - b.ts).slice(-50);
	}

	async function recentFlow(): Promise<void> {
		for (;;) {
			const rows = recentLines();
			if (rows.length === 0) {
				ui.notify(t().recent.none);
				return;
			}
			const picked = await ui.select(t().recent.title, rows.map((r) => r.label), "recent");
			if (!picked) return;
			const row = rows.find((r) => r.label === picked);
			if (!row) return;
			await ui.select(row.full, [t().list.back]);
		}
	}

	async function copyText(text: string): Promise<boolean> {
		try {
			const copy = options?.copy ?? (await import("@earendil-works/pi-coding-agent")).copyToClipboard;
			await copy(text);
			return true;
		} catch {
			return false;
		}
	}

	async function inviteFlow(): Promise<void> {
		let invite: { code: string; expiresAt: number };
		try {
			invite = await ensureClient().createInvite();
		} catch (error) {
			ui.notify(errorText(error), "error");
			return;
		}
		let copied = "";
		for (;;) {
			const words = t().invite;
			const title = `${words.title(fmtCountdown(invite.expiresAt))}${copied}\n${invite.code}`;
			const picked = await ui.select(title, [words.copy, words.cancel, t().list.back], "invite");
			if (picked === words.copy) {
				const ok = await copyText(invite.code);
				copied = ok ? words.copied : words.notCopied;
				continue;
			}
			if (picked === words.cancel) {
				ensureClient().cancelInvites();
				ui.notify(words.cancelled);
			}
			return;
		}
	}

	async function membersFlow(): Promise<void> {
		for (let removed = false; ; ) {
			const others = ensureClient().snapshot().peers.filter((p) => !p.self);
			if (others.length === 0) {
				if (!removed) ui.notify(t().members.none);
				return;
			}
			const label = (p: (typeof others)[number]) => t().members.row(p.name, p.fingerprint, p.online ? "online" : "offline");
			const picked = await ui.select(t().members.title, others.map(label), "members");
			if (!picked) return;
			const peer = others.find((p) => label(p) === picked);
			if (!peer) return;
			if (!(await ui.confirm(t().members.confirm(peer.name), t().members.mark(peer.fingerprint)))) continue;
			try {
				await ensureClient().removeMember(peer.pub);
				removed = true;
				ui.notify(t().members.removed(peer.name));
			} catch (error) {
				ui.notify(errorText(error), "error");
				return;
			}
		}
	}

	async function settingsFlow(): Promise<void> {
		for (;;) {
			const group = store.group();
			if (!group) return;
			const a = group.approvals;
			const words = t().settings;
			const rows = [
				`${words.ask}: ${approvalWord(a.ask)}`,
				`${words.answer}: ${approvalWord(a.answer)}`,
				`${words.file}: ${approvalWord(a.file)}`,
				words.allAuto,
				words.allConfirm,
			];
			const picked = await ui.select(words.title, rows, "settings");
			if (!picked) return;
			const c = ensureClient();
			if (picked === rows[0]) c.setApproval("ask", a.ask === "auto" ? "confirm" : "auto");
			else if (picked === rows[1]) c.setApproval("answer", a.answer === "auto" ? "confirm" : "auto");
			else if (picked === rows[2]) c.setApproval("file", a.file === "auto" ? "confirm" : "auto");
			else if (picked === words.allAuto) {
				c.setApproval("ask", "auto");
				c.setApproval("answer", "auto");
				c.setApproval("file", "auto");
			} else if (picked === words.allConfirm) {
				c.setApproval("ask", "confirm");
				c.setApproval("answer", "confirm");
				c.setApproval("file", "confirm");
			}
			const now = store.group();
			if (now) ui.notify(t().menu.approvals(t().mode[approvalMode(now.approvals)]));
			refresh();
		}
	}

	const sharedFolders = (): string[] => store.group()?.readRoots ?? [homedir()];

	/** What the helper may read for other machines, besides the folder the window is open in. */
	async function foldersFlow(): Promise<void> {
		for (;;) {
			const folders = sharedFolders();
			const words = t().folders;
			const back = t().list.back;
			const picked = await ui.select(words.title, [...folders, words.add, back], "folders");
			if (!picked || picked === back) return;
			let next: string[];
			if (picked === words.add) {
				const typed = (await ui.input(words.path))?.trim().replace(/^"|"$/g, "");
				if (!typed) continue;
				const path = /^[A-Za-z]:$/.test(typed) ? `${typed}\\` : resolve(typed);
				if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
					ui.notify(words.missing(typed), "error");
					continue;
				}
				next = [...new Set([...folders, path])];
			} else {
				if (!(await ui.confirm(words.remove, picked))) continue;
				next = folders.filter((folder) => folder !== picked);
			}
			store.updateGroup((state) => {
				state.readRoots = next;
				return state;
			});
		}
	}

	async function leaveFlow(): Promise<void | "close"> {
		if (!(await ui.confirm(t().leave.confirm, t().leave.confirmDetail))) return;
		if (!(await ui.confirm(t().leave.really, t().leave.reallyDetail))) return;
		await ensureClient().leave();
		for (const feature of ensureFeatures()) {
			try {
				feature.shutdown?.();
			} catch {
				/* ignore */
			}
		}
		ui.notify(t().leave.done);
		refresh();
		return "close";
	}

	function taskOpsOf() {
		return ensureFeatures().find((f) => f.tasks)?.tasks;
	}

	function featureFileMenu(): MenuEntry | undefined {
		for (const feature of ensureFeatures()) {
			const entry = (feature.menu ?? []).find((m) => m.label === t().menu.sendFile && m.visible());
			if (entry) return entry;
		}
		return undefined;
	}

	async function openMenu(): Promise<void> {
		const c = ensureClient();
		let notice = "";
		for (;;) {
			const snap = c.snapshot();
			const group = store.group();
			const enabled = group?.enabled ?? false;
			const online = snap.peers.filter((p) => p.online && !p.self).length;
			const words = t().menu;
			const title = enabled ? words.title(online, pendingCards().length) : words.titleOff(pendingCards().length);
			const entries: MenuEntry[] = [];
			const add = (entry: MenuEntry) => entries.push(entry);
			add({
				label: words.send,
				order: 10,
				visible: () => enabled,
				run: () => composeChat(),
			});
			add({
				label: words.sendFile,
				order: 20,
				visible: () => enabled && !featureFileMenu(),
				run: async () => {
					ui.notify(words.sendFileUnsupported);
				},
			});
			add({
				label: words.assignTask,
				order: 25,
				visible: () => enabled && taskOpsOf()?.enabled() === true,
				run: async () => taskOpsOf()?.assignFlow(),
			});
			add({
				label: words.pending,
				order: 30,
				visible: () => enabled,
				run: async () => {
					await pendingFlow();
				},
			});
			add({
				label: words.recent,
				order: 35,
				visible: () => true,
				run: async () => {
					await recentFlow();
				},
			});
			add({
				label: words.invite,
				order: 40,
				visible: () => enabled && snap.isOwner,
				run: async () => {
					await inviteFlow();
				},
			});
			add({
				label: words.members,
				order: 44,
				visible: () => enabled && snap.isOwner,
				run: async () => {
					await membersFlow();
				},
			});
			add({
				label: words.approvals(t().mode[approvalMode(group?.approvals ?? { ask: "auto", answer: "auto", file: "auto" })]),
				order: 60,
				visible: () => enabled,
				run: async () => {
					await settingsFlow();
				},
			});
			add({
				label: `${words.receiving}: ${enabled ? words.on : words.offValue}`,
				order: 70,
				visible: () => true,
				run: async () => {
					// Read now: another window may have flipped it while the menu was open.
					if (store.group()?.enabled) {
						c.setEnabled(false);
						for (const feature of ensureFeatures()) {
							try {
								feature.shutdown?.();
							} catch {
								/* ignore */
							}
						}
						ui.notify(words.turnedOff, "warning");
					} else {
						c.setEnabled(true);
						ui.notify(words.turnedOn);
					}
					refresh();
				},
			});
			add({
				label: `${words.tasks}: ${taskOpsOf()?.enabled() ? words.on : words.offValue}`,
				order: 71,
				visible: () => taskOpsOf() !== undefined,
				run: async () => {
					const ops = taskOpsOf();
					if (!ops) return;
					const next = !ops.enabled();
					ops.setEnabled(next);
					ui.notify(next ? t().task.toggledOn : t().task.toggledOff, next ? "info" : "warning");
					refresh();
				},
			});
			add({
				label: `${words.footer}: ${footerShown(store.root) ? words.on : words.offValue}`,
				order: 72,
				visible: () => enabled,
				run: async () => {
					setFooterShown(store.root, !footerShown(store.root));
					refresh();
				},
			});
			add({
				label: t().language,
				order: 75,
				visible: () => true,
				run: async () => switchLanguage(),
			});
			add({
				label: words.leave,
				order: 80,
				visible: () => enabled,
				run: () => leaveFlow(),
			});
			add({
				label: words.folders(sharedFolders().length),
				order: 62,
				visible: () => enabled,
				run: () => foldersFlow(),
			});
			for (const feature of ensureFeatures()) for (const entry of feature.menu ?? []) add(entry);
			const visible = entries
				.filter((entry) => {
					try {
						return entry.visible();
					} catch {
						return false;
					}
				})
				.sort((x, y) => x.order - y.order);
			const picked = await ui.select(notice ? `${title}\n${notice}` : title, visible.map((entry) => entry.label), "root");
			if (!picked) return;
			const entry = visible.find((e) => e.label === picked);
			if (!entry) return;
			lastNotice = undefined;
			try {
				// Every level goes back one step with Esc; only a finished send closes the menu.
				if ((await entry.run()) === "close") return;
			} catch (error) {
				ui.notify(errorText(error), "error");
			}
			notice = lastNotice ?? "";
		}
	}

	/** Ask for a machine name until it is usable. Undefined: the owner stepped back. */
	async function askName(problem?: string): Promise<string | undefined> {
		const suggested = suggestName(osHostname(), [], t().start.defaultName);
		let error = problem;
		for (;;) {
			const typed = await ui.input(titled(t().start.namePrompt(suggested), error), suggested);
			if (typed === undefined) return undefined;
			if (typed.trim() === "") return suggested;
			const name = normalizeName(typed);
			if (isName(name)) {
				if (name !== typed.trim()) ui.notify(t().start.nameIs(name));
				return name;
			}
			error = t().start.badName(sanitizeLine(typed, 30));
		}
	}

	const hostOf = (url: string): string => url.replace(/^wss?:\/\//, "").replace(/\/$/, "");
	const titled = (title: string, problem: string | undefined): string => (problem ? `${problem}\n${title}` : title);

	/** Relay, token, name: Esc goes back one step, an error returns to the field that caused it. */
	async function createGroupFlow(): Promise<boolean> {
		const saved = readRelay(store.root);
		type Step = "saved" | "relay" | "token" | "name";
		const first: Step = saved ? "saved" : "relay";
		let step: Step = first;
		let usingSaved = false;
		let relayUrl = "";
		let token = "";
		let problem: string | undefined;
		for (;;) {
			if (step === "saved") {
				const use = t().start.useSaved(hostOf(saved!.relayUrl));
				const picked = await ui.select(titled(t().start.create, problem), [use, t().start.otherRelay], "create");
				problem = undefined;
				if (!picked) return false;
				usingSaved = picked === use;
				if (usingSaved) {
					relayUrl = saved!.relayUrl;
					token = saved!.token ?? "";
					step = token ? "name" : "token";
				} else step = "relay";
			} else if (step === "relay") {
				const typed = await ui.input(titled(t().start.relayAddress, problem), "wss://...");
				problem = undefined;
				if (typed === undefined) {
					if (first === "relay") return false;
					step = first;
				} else if (!isRelayUrl(typed.trim())) {
					problem = t().start.badRelay;
				} else {
					relayUrl = typed.trim();
					step = "token";
				}
			} else if (step === "token") {
				const typed = await ui.input(titled(t().start.token, problem));
				problem = undefined;
				if (typed === undefined) step = usingSaved ? "saved" : "relay";
				else if (typed.trim() === "") problem = t().start.noToken;
				else {
					token = typed.trim();
					step = "name";
				}
			} else {
				const name = await askName(problem);
				problem = undefined;
				if (name === undefined) {
					step = usingSaved && saved!.token ? "saved" : "token";
					continue;
				}
				try {
					await ensureClient().createGroup({ relayUrl, token, name });
				} catch (error) {
					problem = errorText(error);
					ui.notify(problem, "error");
					step = error instanceof RoomError && error.code === "bad_token" ? "token" : first;
					continue;
				}
				writeRelay(store.root, { relayUrl, token });
				ui.notify(t().start.created);
				refresh();
				return true;
			}
		}
	}

	async function joinFlow(): Promise<boolean> {
		let problem: string | undefined;
		let code: string | undefined;
		for (;;) {
			if (code === undefined) {
				const typed = await ui.input(titled(t().start.code, problem));
				problem = undefined;
				if (typed === undefined) return false;
				if (typed.trim() === "") continue;
				code = typed.trim();
			}
			const name = await askName(problem);
			problem = undefined;
			if (name === undefined) {
				code = undefined;
				continue;
			}
			let last: { expiresAt?: number } | undefined;
			let notifiedWaiting = false;
			const timer = setInterval(() => {
				if (last?.expiresAt) ui.live("join", t().start.waiting(fmtCountdown(last.expiresAt)));
			}, 1000);
			timer.unref?.();
			try {
				await ensureClient().join({ code, name }, (progress) => {
					last = progress;
					if (progress.state === "waiting") {
						ui.live("join", t().start.waiting(fmtCountdown(progress.expiresAt ?? Date.now())));
						if (!notifiedWaiting) {
							notifiedWaiting = true;
							ui.notify(t().start.compare(String(progress.ownFingerprint), String(progress.ownerFingerprint)));
						}
					} else {
						ui.live("join", t().start.sending);
					}
				});
				const relayUrl = store.group()?.relayUrl;
				// Keeps a token saved earlier for the same relay.
				if (relayUrl && readRelay(store.root)?.relayUrl !== relayUrl) writeRelay(store.root, { relayUrl });
				ui.notify(t().start.joined);
				refresh();
				return true;
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") return false;
				problem = errorText(error);
				ui.notify(problem, "error");
				code = undefined;
			} finally {
				clearInterval(timer);
				ui.live("join", undefined);
			}
			refresh();
		}
	}

	function guard(ctx: ExtensionContext): boolean {
		if (ctx.mode !== "tui") return false;
		ctxRef = ctx;
		modeTui = true;
		return true;
	}

	const TASK_CARD_KINDS = new Set(["task", "out_task", "out_result", "task_result"]);

	async function pickCardInteractively(approve: boolean): Promise<void> {
		const cards = pendingCards();
		if (cards.length === 0) {
			ui.notify(t().pending.none);
			return;
		}
		const act = async (card: Card) => {
			if (TASK_CARD_KINDS.has(card.item.kind)) {
				ui.notify(t().task.needNumber(card.number), "warning");
				return;
			}
			if (approve) await approveCard(card, undefined, true);
			else await denyCard(card);
		};
		if (cards.length === 1) {
			await act(cards[0]!);
			return;
		}
		const picked = await ui.select(approve ? t().pending.whichApprove : t().pending.whichDeny, cards.map((c) => describeCard(c)[0]!));
		if (!picked) return;
		const card = cards.find((c) => describeCard(c)[0] === picked);
		if (!card) return;
		await act(card);
	}

	// ---- registration ----

	/** Images pasted with Alt+V arrive as temporary files named in the text. */
	const PASTED = /(?:[A-Za-z]:[\\/]|\/)[^\n":]*?pi-clipboard-[0-9a-f-]{36}\.[a-z0-9]+/gi;

	/** A pasted image is a file that exists in the temp folder; anything else is just text. */
	function pastedByPi(path: string): boolean {
		const folder = (value: string) => (process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value));
		return folder(dirname(path)) === folder(tmpdir()) && existsSync(path);
	}

	/** Only the switches that would change something right now. */
	function switchesNow(): AutocompleteItem[] {
		const group = store.group();
		if (!group) return [];
		const mode = approvalMode(group.approvals);
		const words = t().command;
		return [
			group.enabled ? { value: "off", label: "off", description: words.offHint } : { value: "on", label: "on", description: words.onHint },
			...(mode === "auto" ? [] : [{ value: "auto", label: "auto", description: words.autoHint }]),
			...(mode === "confirm" ? [] : [{ value: words.askWord, label: words.askWord, description: words.askHint }]),
		];
	}

	/** Send a typed line: pasted images go as files, the rest as the message. */
	async function sendTyped(target: string, text: string): Promise<void> {
		const images = (text.match(PASTED) ?? []).filter(pastedByPi);
		const rest = images.reduce((left, image) => left.replace(image, ""), text).replace(/[ \t]{2,}/g, " ").trim();
		if (images.length === 0) {
			await sendChat(target, text);
			return;
		}
		const others = ensureClient().snapshot().peers.filter((p) => !p.self);
		const peers = target === "all" ? others : others.filter((p) => p.name === target);
		const share = ensureFeatures().find((feature) => feature.share)?.share;
		if (peers.length === 0 || !share) {
			ui.notify(t().compose.noImageTarget, "warning");
			return;
		}
		for (const peer of peers) {
			for (const [index, path] of images.entries()) {
				// The message goes with the first image.
				if (!(await share(peer, path, index === 0 ? rest : undefined))) {
					// Nothing typed gets lost: the line goes back to the editor.
					ctxRef?.ui.setEditorText(`/chat ${target} ${text}`);
					return;
				}
			}
		}
		refresh();
	}

	/** `/chat ...`: a member name picks who; otherwise the only member, or ask. */
	async function quickChat(args: string): Promise<void> {
		const others = ensureClient().snapshot().peers.filter((p) => !p.self);
		const [, first = "", rest = ""] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args) ?? [];
		if (first === "all" || others.some((p) => p.name === first)) {
			if (rest.trim() === "") await composeChat(first);
			else await sendTyped(first, rest.trim());
			return;
		}
		if (others.length === 0) {
			ui.notify(t().compose.noOthers, "warning");
			return;
		}
		if (others.length === 1) {
			await sendTyped(others[0]!.name, args);
			return;
		}
		const room = t().compose.room;
		const options = [...others.map((p) => `${p.name} · ${p.online ? "online" : "offline"}`), room];
		const picked = await ui.select(t().compose.sendTo, options, "chat-to");
		if (picked) await sendTyped(picked === room ? "all" : picked.split(" · ")[0]!, args);
	}

	type Command = Parameters<ExtensionAPI["registerCommand"]>[1];

	const chatCommand: Omit<Command, "description"> = {
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const typed = prefix.trimStart();
			if (typed.includes(" ")) return null;
			const others = store.group() ? ensureClient().snapshot().peers.filter((p) => !p.self) : [];
			const items: AutocompleteItem[] = [
				...others.map((p) => ({ value: p.name, label: p.name, description: p.online ? "online" : "offline" })),
				...(others.length > 1 ? [{ value: "all", label: "all", description: t().command.everyoneHint }] : []),
				...switchesNow(),
			];
			// Case sensitive, so a message starting with a capital is never replaced.
			const filtered = items.filter((item) => item.value.startsWith(typed));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			if (!guard(ctx)) return;
			cursors.clear();
			ensureFeatures();
			const c = ensureClient();
			c.focus();
			const cmd = args.trim().toLowerCase();
			if (cmd === "on" || cmd === "off") {
				if (!store.group()) {
					ui.notify(t().command.notInGroup, "warning");
					return;
				}
				if (cmd === "on") {
					c.setEnabled(true);
					ui.notify(t().menu.turnedOn);
				} else {
					c.setEnabled(false);
					for (const feature of ensureFeatures()) {
						try {
							feature.shutdown?.();
						} catch {
							/* ignore */
						}
					}
					ui.notify(t().problem.off, "warning");
				}
				refresh();
				return;
			}
			if (cmd === "auto" || cmd === "duyet" || cmd === "ask") {
				if (!store.group()) {
					ui.notify(t().command.notInGroup, "warning");
					return;
				}
				const value = cmd === "auto" ? "auto" : "confirm";
				c.setApproval("ask", value);
				c.setApproval("answer", value);
				c.setApproval("file", value);
				ui.notify(t().menu.approvals(t().mode[approvalMode(store.group()?.approvals ?? { ask: value, answer: value, file: value })]));
				refresh();
				return;
			}
			if (cmd === "") {
				if (!store.group()) {
					for (;;) {
						const { title, join, create } = t().start;
						const language = t().language;
						const picked = await ui.select(title, [join, create, language], "start");
						if (picked === language) {
							switchLanguage();
							continue;
						}
						if (picked === join && !(await joinFlow())) continue;
						if (picked === create && !(await createGroupFlow())) continue;
						return;
					}
				}
				await openMenu();
				return;
			}
			if (!store.group()) {
				ui.notify(t().command.notInGroup, "warning");
				return;
			}
			await quickChat(args.trim());
		},
	};

	const okCommand: Omit<Command, "description"> = {
		handler: async (args, ctx) => {
			if (!guard(ctx)) return;
			cursors.clear();
			ensureFeatures();
			ensureClient().focus();
			const trimmed = args.trim();
			const match = /^(\d+)(?:\s+([\s\S]+))?$/.exec(trimmed);
			if (!match) {
				if (trimmed === "") {
					await pickCardInteractively(true);
				} else {
					ui.notify(t().command.okUsage, "warning");
				}
				return;
			}
			const n = Number(match[1]);
			const item = store.cardItem(n);
			if (!item) {
				ui.notify(t().command.noCard(n), "warning");
				return;
			}
			if (store.outcome(item.key) !== undefined) {
				ui.notify(closedCardMessage(item) ?? t().problem.card_done_elsewhere, "warning");
				return;
			}
			if (item.expiresAt <= Date.now()) {
				ui.notify(t().command.expired, "warning");
				return;
			}
			await approveCard({ number: n, item }, match[2]);
		},
	};

	const noCommand: Omit<Command, "description"> = {
		handler: async (args, ctx) => {
			if (!guard(ctx)) return;
			cursors.clear();
			ensureFeatures();
			ensureClient().focus();
			const trimmed = args.trim();
			const match = /^(\d+)$/.exec(trimmed);
			if (!match) {
				if (trimmed === "") {
					await pickCardInteractively(false);
				} else {
					ui.notify(t().command.noUsage, "warning");
				}
				return;
			}
			const n = Number(match[1]);
			const item = store.cardItem(n);
			if (!item) {
				ui.notify(t().command.noCard(n), "warning");
				return;
			}
			if (store.outcome(item.key) !== undefined) {
				ui.notify(closedCardMessage(item) ?? t().problem.card_done_elsewhere, "warning");
				return;
			}
			if (item.expiresAt <= Date.now()) {
				ui.notify(t().command.expired, "warning");
				return;
			}
			await denyCard({ number: n, item });
		},
	};

	const reviseCommand: Omit<Command, "description"> = {
		handler: async (args, ctx) => {
			if (!guard(ctx)) return;
			cursors.clear();
			ensureFeatures();
			ensureClient().focus();
			const match = /^(\d+)(?:\s+([\s\S]+))?$/.exec(args.trim());
			if (!match) return ui.notify(t().command.reviseUsage, "warning");
			const n = Number(match[1]);
			const item = store.cardItem(n);
			if (!item) return ui.notify(t().command.noCard(n), "warning");
			if (store.outcome(item.key) !== undefined) return ui.notify(closedCardMessage(item) ?? t().problem.card_done_elsewhere, "warning");
			if (item.expiresAt <= Date.now()) return ui.notify(t().command.expired, "warning");
			await reviseCard({ number: n, item }, match[2]);
		},
	};

	const taskCommand: Omit<Command, "description"> = {
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const typed = prefix.trimStart();
			if (typed.includes(" ")) return null;
			const others = store.group() ? ensureClient().snapshot().peers.filter((p) => !p.self) : [];
			const items = others.map((p) => ({ value: p.name, label: p.name, description: p.online ? "online" : "offline" }));
			const filtered = items.filter((item) => item.value.startsWith(typed));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			if (!guard(ctx)) return;
			cursors.clear();
			ensureFeatures();
			ensureClient().focus();
			const ops = taskOpsOf();
			if (!store.group()) {
				ui.notify(t().command.notInGroup, "warning");
				return;
			}
			if (!ops) {
				ui.notify(t().pending.unhandled, "warning");
				return;
			}
			const trimmed = args.trim();
			if (trimmed === "") {
				const res = await ops.assignFlow();
				void res;
				return;
			}
			const [, first = "", rest = ""] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed) ?? [];
			const others = ensureClient().snapshot().peers.filter((p) => !p.self);
			const peer = others.find((p) => p.name === first);
			// With one other machine the name may be left out, as with `/c`.
			const only = !peer && others.length === 1 ? others[0] : undefined;
			if (only || rest.trim() !== "") {
				const sent = only ? await ops.sendHuman(only.name, trimmed) : await ops.sendHuman(first, rest.trim());
				ui.notify(sent.text, sent.level ?? "info");
				refresh();
				return;
			}
			// `/t <name>` opens the editor; an unknown name sends nothing.
			if (!peer) {
				ui.notify(t().agent.noMachine(first), "warning");
				return;
			}
			const text = await ui.editor(t().task.writeTask(peer.name));
			if (text === undefined || text.trim() === "") return;
			const sent = await ops.sendHuman(peer.name, text.trim());
			ui.notify(sent.text, sent.level ?? "info");
			refresh();
		},
	};

	/** Pi copies the description when a command is registered, so a language switch registers again. */
	function registerCommands(): void {
		const chat = { ...chatCommand, description: t().command.chat };
		pi.registerCommand("chat", chat);
		// Short form for typing fast.
		pi.registerCommand("c", chat);
		pi.registerCommand("ok", { ...okCommand, description: t().command.ok });
		pi.registerCommand("no", { ...noCommand, description: t().command.no });
		pi.registerCommand("t", { ...taskCommand, description: t().command.task });
		pi.registerCommand("r", { ...reviseCommand, description: t().command.redo });
	}

	function switchLanguage(): void {
		setLang(lang() === "vi" ? "en" : "vi", store.root);
		registerCommands();
		// Completion descriptions are cached by Pi; adding a pass-through wrapper rebuilds them.
		ctxRef?.ui.addAutocompleteProvider?.((provider) => provider);
		if (store.group()) refresh();
	}

	registerCommands();

	pi.registerEntryRenderer("pi-room", ((entry: any, opts: any, theme: any) => {
		const data = entry.data as RoomEntry | undefined;
		return {
			render(width: number): string[] {
				if (!data) return [];
				const lines = entryLines(data, Boolean(opts?.expanded), width);
				return lines.map((line, index) =>
					index === 0
						? theme.fg(data.direction === "in" ? "accent" : data.direction === "out" ? "success" : "warning", line)
						: line,
				);
			},
			invalidate(): void {},
		};
	}) as any);

	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
		if (ctx.mode !== "tui") return;
		modeTui = true;
		sessionStartedAt = Date.now();
		ensureFeatures();
		const group = store.group();
		if (!group) {
			if (!reminded) {
				reminded = true;
				ctx.ui.notify(t().command.reminder, "info");
			}
			return;
		}
		const c = ensureClient();
		try {
			store.prune();
		} catch {
			/* housekeeping must never block startup */
		}
		await c.start().catch(() => undefined);
		refresh();
	});

	pi.on("session_shutdown", (_event, ctx) => {
		for (const feature of features ?? []) {
			try {
				feature.shutdown?.();
			} catch {
				/* ignore */
			}
		}
		client?.stop();
		if (awayTimer) clearTimeout(awayTimer);
		awayTimer = undefined;
		awayBuffer = [];
		liveLines.clear();
		if (ctx.mode === "tui") {
			try {
				ctx.ui.setStatus("pi-room", undefined);
				ctx.ui.setWidget("pi-room", undefined);
			} catch {
				/* ignore */
			}
		}
		widgetCtx = undefined;
		widgetTui = undefined;
		modeTui = false;
	});

	pi.on("input", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		ctxRef = ctx;
		if (event.source === "interactive") client?.focus();
	});

	void itemKey;
}
