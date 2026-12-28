/**
 * The list every `/chat` screen uses. The host's `select` always starts at the top and cannot
 * switch a value with Tab, so: the cursor stays where the owner left it, Up/Down wrap around,
 * Tab flips a switch row, Enter opens, Esc goes one step back.
 */
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { MESSAGES, t } from "../i18n/index.ts";

const VISIBLE = 12;

/** Both languages: the language row renames itself, and the cursor has to follow it. */
const LANGUAGE_ROWS = Object.values(MESSAGES).map((m) => m.language);

const SWITCH_PREFIXES = Object.values(MESSAGES).flatMap((m) =>
	[m.menu.receiving, m.menu.tasks, m.menu.footer, m.settings.ask, m.settings.answer, m.settings.file].map((name) => `${name}: `),
);

/** Rows whose value changes in place. */
export const isSwitch = (label: string): boolean =>
	LANGUAGE_ROWS.includes(label) || SWITCH_PREFIXES.some((prefix) => label.startsWith(prefix));

/** What the owner last chose on a screen. */
export interface Cursor {
	label: string;
	index: number;
}

/** Same label, else the same row with a new value ("Nhận tin: Bật" -> "Nhận tin: Tắt"), else the same place. */
export function cursorIndex(options: string[], cursor: Cursor | undefined): number {
	if (!cursor || options.length === 0) return 0;
	const exact = options.indexOf(cursor.label);
	if (exact >= 0) return exact;
	if (LANGUAGE_ROWS.includes(cursor.label)) {
		const language = options.findIndex((option) => LANGUAGE_ROWS.includes(option));
		if (language >= 0) return language;
	}
	const colon = cursor.label.indexOf(": ");
	if (colon > 0) {
		const prefix = cursor.label.slice(0, colon + 2);
		const same = options.findIndex((option) => option.startsWith(prefix));
		if (same >= 0) return same;
	}
	return Math.min(cursor.index, options.length - 1);
}

interface Keys {
	matches(data: string, id: any): boolean;
}

interface Painter {
	fg(color: any, text: string): string;
}

export function createMenu(
	title: string,
	options: string[],
	start: number,
	theme: Painter,
	keys: Keys,
	done: (picked: number | undefined) => void,
	redraw: () => void,
) {
	let at = Math.max(0, Math.min(start, options.length - 1));
	return {
		render(width: number): string[] {
			const lines: string[] = [""];
			for (const [i, part] of title.split("\n").entries()) {
				for (const line of wrapTextWithAnsi(part, Math.max(1, width - 1))) lines.push(` ${i === 0 ? theme.fg("accent", line) : line}`);
			}
			lines.push("");
			const top = Math.max(0, Math.min(at - Math.floor(VISIBLE / 2), options.length - VISIBLE));
			for (let i = top; i < Math.min(options.length, top + VISIBLE); i++) {
				const text = truncateToWidth(options[i]!, Math.max(1, width - 4));
				lines.push(i === at ? ` ${theme.fg("accent", `→ ${text}`)}` : `   ${text}`);
			}
			if (options.length > VISIBLE) lines.push(theme.fg("dim", `   (${at + 1}/${options.length})`));
			const tab = options[at] !== undefined && isSwitch(options[at]!);
			lines.push(theme.fg("dim", truncateToWidth(` ${t().list.hint(tab)}`, width)));
			return lines;
		},
		handleInput(data: string): void {
			if (keys.matches(data, "tui.select.up")) at = (at - 1 + options.length) % options.length;
			else if (keys.matches(data, "tui.select.down")) at = (at + 1) % options.length;
			else if (keys.matches(data, "tui.select.confirm")) return done(at);
			else if (matchesKey(data, "tab") && isSwitch(options[at] ?? "")) return done(at);
			else if (keys.matches(data, "tui.select.cancel")) return done(undefined);
			else return;
			redraw();
		},
		invalidate(): void {},
	};
}
