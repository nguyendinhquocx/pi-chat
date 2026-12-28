/**
 * Pure text rendering for pi-room: every line produced here fits the given
 * terminal width (a longer line crashes the Pi TUI). No Pi APIs, no clocks
 * except the explicit `now` arguments, so tests can drive it directly.
 */
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { t } from "../i18n/index.ts";
import type { RoomEntry, RoomSnapshot } from "../interfaces.ts";
import type { ApprovalKey, OutStatus } from "../store/store.ts";

export const fit = (line: string, width: number): string =>
	width > 0 ? truncateToWidth(line, width) : line;

/** Wrap (never truncate) one line to the terminal width; task cards use this. */
export const wrapLine = (line: string, width: number): string[] =>
	wrapTextWithAnsi(line, Math.max(8, width));

export const fmtTime = (ts: number): string => {
	const date = new Date(ts);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

/** "21:04" hôm nay, ngày khác kèm ngày tháng. */
export const fmtWhen = (ts: number, now = Date.now()): string => {
	const date = new Date(ts);
	const today = new Date(now);
	const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
	return sameDay ? fmtTime(ts) : t().date(date.getDate(), date.getMonth() + 1, fmtTime(ts));
};

export const fmtSize = (bytes: number): string => {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
};

export const fmtCountdown = (expiresAt: number, now = Date.now()): string => {
	const left = Math.max(0, Math.floor((expiresAt - now) / 1000));
	const mm = Math.floor(left / 60);
	const ss = left % 60;
	return mm >= 60 ? `${Math.floor(mm / 60)}:${String(mm % 60).padStart(2, "0")}:${String(ss).padStart(2, "0")}` : `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
};

/** All switches automatic, all asking, or a mix; `t().mode` has the word for each. */
export type ApprovalMode = "auto" | "confirm" | "mixed";

export const approvalMode = (approvals: Record<ApprovalKey, "auto" | "confirm">): ApprovalMode => {
	const values = Object.values(approvals);
	if (values.every((value) => value === "auto")) return "auto";
	if (values.every((value) => value === "confirm")) return "confirm";
	return "mixed";
};

export const approvalWord = (value: "auto" | "confirm"): string => t().approval[value];

export interface StatusOptions {
	/** Tin đang về cửa sổ này. */
	star?: boolean;
	width?: number;
}

/**
 * One status line. Priority when space is tight: lỗi > đang nối > số chờ > online > chế độ.
 */
export function statusLineFor(
	snapshot: RoomSnapshot,
	pending: number,
	options: StatusOptions = {},
): string | undefined {
	if (snapshot.connection === "none") return undefined;
	const mode = approvalMode(snapshot.approvals);
	const online = snapshot.peers.filter((peer) => peer.online && !peer.self).length;
	let line: string;
	if (snapshot.connection === "off") {
		line = t().status.off;
	} else if (snapshot.connection === "blocked") {
		line =
			snapshot.blockedReason === "removed" ? t().status.removed : t().status.mismatch;
	} else if (snapshot.connection === "connecting" || snapshot.connection === "reconnecting") {
		line = t().status.reconnecting(`chat${options.star ? "*" : ""}`);
	} else if (!snapshot.active && snapshot.elsewhere > 0) {
		line = t().status.elsewhere(snapshot.elsewhere);
	} else {
		const parts = [`chat${options.star ? "*" : ""}`, `${online} online`];
		if (pending > 0) parts.push(t().status.pending(pending));
		parts.push(t().mode[mode]);
		line = parts.join(" · ");
	}
	return options.width ? fit(line, options.width) : line;
}

/** Chữ trạng thái của một gói đi, theo bảng trong spec. */
export function outStatusText(status: OutStatus, toName: string): string {
	switch (status.state) {
		case "waiting":
			return t().status.waitingNetwork;
		case "stored":
			return t().status.stored(toName);
		case "delivered":
			return t().status.delivered;
		case "unconfirmed":
			return t().status.unconfirmed;
		case "failed":
			return status.code === "mailbox_full" ? t().status.mailboxFull : t().status.failed(String(status.code));
	}
}

/** Entry lines (plain text, wrapped to width). Long bodies collapse unless expanded/full. */
export function entryLines(entry: RoomEntry, expanded: boolean, width: number): string[] {
	const lines: string[] = [fit(entry.title, width)];
	if (entry.body === undefined || entry.body === "") return lines;
	const full = expanded || entry.full === true;
	if (full) {
		for (const line of entry.body.split("\n")) lines.push(...wrapTextWithAnsi(line, Math.max(8, width)));
		return lines;
	}
	const wrappedAll: string[] = [];
	for (const line of entry.body.split("\n")) wrappedAll.push(...wrapTextWithAnsi(line, Math.max(8, width)));
	if (wrappedAll.length > 4) {
		lines.push(...wrappedAll.slice(0, 4));
		lines.push(fit(t().expand, width));
	} else {
		lines.push(...wrappedAll);
	}
	return lines.map((line) => fit(line, width));
}
