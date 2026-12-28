/**
 * The two interface languages. Look a text up when it is shown (`t().x`), never keep it, so a
 * switch in the menu applies at once. Nothing is read or detected until the first lookup.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { en } from "./en.ts";
import { vi, type Messages } from "./vi.ts";

export type Lang = "vi" | "en";

export const MESSAGES: Record<Lang, Messages> = { vi, en };

const asLang = (value: unknown): Lang | undefined => (value === "vi" || value === "en" ? value : undefined);

const isVietnamese = (locale: string | undefined): boolean => /^vi(?![a-z])/i.test(locale ?? "");

/**
 * A Vietnamese locale in the environment or in the OS settings gives Vietnamese. Both are asked:
 * terminals often set LANG=en_US on a machine whose user locale is Vietnamese.
 */
export function detectLang(
	env: Record<string, string | undefined>,
	systemLocale: () => string = () => Intl.DateTimeFormat().resolvedOptions().locale,
): Lang {
	return isVietnamese(env.LC_ALL || env.LC_MESSAGES || env.LANG) || isVietnamese(systemLocale()) ? "vi" : "en";
}

/** The owner's choice for this machine; it lives beside the group files and outlasts them. */
const file = (root: string): string => join(root, "language");

function saved(root: string): Lang | undefined {
	try {
		return asLang(readFileSync(file(root), "utf8").trim());
	} catch {
		return undefined;
	}
}

let directory: string | undefined;
let current: Lang | undefined;

/** Where the choice is kept: the room directory. */
export function useLanguageDir(root: string): void {
	directory = root;
	current = undefined;
}

export function lang(): Lang {
	return (current ??=
		asLang(process.env.PI_ROOM_LANG) ?? (directory === undefined ? undefined : saved(directory)) ?? detectLang(process.env));
}

export const t = (): Messages => MESSAGES[lang()];

export function setLang(next: Lang, root: string): void {
	directory = root;
	current = next;
	try {
		mkdirSync(root, { recursive: true });
		writeFileSync(file(root), next, { mode: 0o600 });
	} catch {
		/* the choice still holds for this window */
	}
}

/** The phrase for a problem code, when there is one. */
export const problemText = (code: string): string | undefined =>
	(t().problem as Record<string, string | undefined>)[code];
