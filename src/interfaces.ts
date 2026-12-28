/**
 * Contracts between the modules. `client` + `ui` (T3), `files` (T5) and `agent` (T6) only meet here.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ErrorCode } from "./protocol/frames.ts";
import type { Message } from "./protocol/messages.ts";
import type { ApprovalKey, Approval, Item, ItemKind, OutStatus, RoomStore } from "./store/store.ts";

// ---- network ----

/** The part of the standard WebSocket the client uses; tests inject a fake. */
export interface SocketLike {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	onopen: ((event: any) => void) | null;
	onmessage: ((event: { data: any }) => void) | null;
	onclose: ((event: any) => void) | null;
	onerror: ((event: any) => void) | null;
}

export type Connect = (url: string) => SocketLike;

// ---- client ----

export type Connection =
	/** not a member of any group */
	| "none"
	/** `/chat off` */
	| "off"
	| "connecting"
	| "online"
	| "reconnecting"
	/** the member log does not match, or this machine was removed */
	| "blocked";

export interface Peer {
	pub: string;
	name: string;
	online: boolean;
	owner: boolean;
	self: boolean;
	fingerprint: string;
}

export interface RoomSnapshot {
	connection: Connection;
	blockedReason?: "removed" | "log_mismatch";
	/** This window receives messages and cards. */
	active: boolean;
	name?: string;
	isOwner: boolean;
	peers: Peer[];
	approvals: Record<ApprovalKey, Approval>;
	/** Mail waiting while another window is the active one. */
	elsewhere: number;
}

export type RoomProblem = ErrorCode | "clock" | "unreadable";

export type RoomEvent =
	/** The snapshot changed. */
	| { type: "changed" }
	/** This window stored a new item and is the one that has to act on it. */
	| { type: "item"; item: Item }
	/** The status of an outgoing record changed. */
	| { type: "out"; mid: string }
	| { type: "problem"; problem: RoomProblem; ref?: string };

export class RoomError extends Error {
	readonly code: ErrorCode | "offline" | "not_member" | "timeout" | "off";
	constructor(code: RoomError["code"], message?: string) {
		super(message ?? code);
		this.code = code;
	}
}

export interface SendOptions {
	/** Reuse an id, e.g. the card key that produced this message. */
	mid?: string;
	blobId?: string;
	/** Shared by the copies of a group message. */
	batch?: string;
	/** Text for the history view. */
	preview: string;
}

/** Encrypted file chunks on the relay. All calls reject with `RoomError`. */
export interface BlobTransport {
	init(blobId: string, to: string, size: number, chunks: number): Promise<void>;
	put(blobId: string, index: number, sealed: Uint8Array): Promise<void>;
	get(blobId: string, index: number): Promise<Uint8Array<ArrayBuffer>>;
	abort(blobId: string): void;
	done(blobId: string): void;
}

export interface JoinProgress {
	state: "sent" | "waiting";
	/** When the invite stops being usable. */
	expiresAt?: number;
	ownerFingerprint: string;
	ownFingerprint: string;
}

export interface RoomClient {
	snapshot(): RoomSnapshot;
	subscribe(listener: (event: RoomEvent) => void): () => void;
	/** Connect when this machine is in a group and receiving is on. */
	start(): Promise<void>;
	stop(): void;
	/** The owner just typed here; make this the active window. */
	focus(): void;

	createGroup(input: { relayUrl: string; token: string; name: string }): Promise<void>;
	join(input: { code: string; name: string }, onProgress: (progress: JoinProgress) => void, signal?: AbortSignal): Promise<void>;
	createInvite(): Promise<{ code: string; expiresAt: number }>;
	cancelInvites(): void;
	/** Sign the new member into the log. `item` has kind "join". */
	approveJoin(item: Item): Promise<void>;
	rejectJoin(item: Item): Promise<void>;
	removeMember(pub: string): Promise<void>;
	leave(): Promise<void>;
	setEnabled(enabled: boolean): void;
	setApproval(key: ApprovalKey, value: Approval): void;

	/** Seal, keep in the outbox and send as soon as possible. Resolves once the relay answered or the wait is over. */
	send(to: string, message: Message, options: SendOptions, signal?: AbortSignal): Promise<{ mid: string; status: OutStatus }>;
	readonly blobs: BlobTransport;
}

// ---- user interface ----

export interface RoomEntry {
	direction: "in" | "out" | "note";
	/** e.g. "binh · 21:04" */
	title: string;
	body?: string;
	/** Drafts waiting for approval are shown in full. */
	full?: boolean;
	ts: number;
}

export interface RoomUi {
	notify(text: string, level?: "info" | "warning" | "error"): void;
	/** Append to the session history. Never enters the model context. */
	entry(entry: RoomEntry): void;
	/**
	 * A live line above the editor, e.g. progress or "waiting for an answer". Undefined removes it.
	 * A line that stays for a while is given as a function, so it follows a language switch.
	 */
	live(id: string, line: string | (() => string) | undefined): void;
	/** Redraw cards, live lines and the status line. */
	refresh(): void;
	/** `screen` names a list so its cursor comes back where the owner left it. */
	select(title: string, options: string[], screen?: string): Promise<string | undefined>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
	editor(title: string, prefill?: string): Promise<string | undefined>;
	confirm(title: string, message: string): Promise<boolean>;
}

// ---- features ----

export interface Card {
	number: number;
	item: Item;
}

export interface CardHandler {
	kinds: ItemKind[];
	/** Lines shown above the editor while the card waits, including how to answer it. */
	describe(card: Card): string[];
	/** `/ok <n> [text]`. Returns what to tell the owner. Must claim its step before acting. */
	approve(card: Card, text?: string, opts?: { cwd?: string }): Promise<string | undefined>;
	/** `/no <n>`. */
	deny(card: Card): Promise<string | undefined>;
	/** Extra choices in the pending-requests screen; the UI maps them to approve/deny/approveFolder. */
	pendingActions?(card: Card): { label: string; action: "approve" | "deny" | "approveFolder" | "view" | "revise" }[] | undefined;
	/** `/r <n> <feedback>`: let the agent write it again. Returns what to tell the owner. */
	revise?(card: Card, feedback: string): Promise<string | undefined>;
	/** True when there is something for `/r` to rewrite now. */
	canRevise?(card: Card): boolean;
	/** The whole content, for the pending-requests screen; cards above the editor stay short. */
	detail?(card: Card): string[];
	/** Write the whole text of the card into the history. */
	view?(card: Card): void;
	/** Shown instead of the generic "done elsewhere" when /ok or /no names an already-closed card. */
	closedMessage?(card: Card): string | undefined;
}

export interface TaskSendResult {
	text: string;
	level?: "info" | "warning" | "error";
}

/** Operations the task feature exposes to the `/t` command, the menu toggle and the `chat` tool. */
export interface TaskOps {
	enabled(): boolean;
	setEnabled(on: boolean): void;
	/** The owner typed `/t …`: send at once. */
	sendHuman(toName: string, text: string): Promise<TaskSendResult>;
	/** The agent used `chat` action `task`: card first, sends nothing yet, returns at once. */
	createFromAgent(toName: string, text: string, signal?: AbortSignal): Promise<string>;
	cancelSent(mid: string): Promise<void>;
	/** Machine picker + editor + cancel list behind "Giao một việc". */
	assignFlow(): Promise<void | "close">;
}

export interface MenuEntry {
	label: string;
	/** Position in `/chat`; chat is 10, members 40, settings 60. */
	order: number;
	visible(): boolean;
	/** "close" ends `/chat` (something was sent); otherwise the menu comes back. */
	run(): Promise<void | "close">;
}

export interface Feature {
	cards?: CardHandler[];
	/** Task delegation operations, when this feature implements them. */
	tasks?: TaskOps;
	/** Kinds this feature reacts to when a new item arrives in the active window. */
	onItem?(item: Item): void | Promise<void>;
	menu?: MenuEntry[];
	/** Send a local file the owner attached, with an optional note. False when it was not sent. */
	share?(peer: Peer, path: string, note?: string): Promise<boolean>;
	/** Cancel running work: model calls, transfers, waiting tools. */
	shutdown?(): void;
}

export interface RoomHost {
	pi: ExtensionAPI;
	client: RoomClient;
	store: RoomStore;
	ui: RoomUi;
	/** The context of this window, once a session has started. */
	context(): ExtensionContext | undefined;
}

export type FeatureFactory = (host: RoomHost) => Feature;
