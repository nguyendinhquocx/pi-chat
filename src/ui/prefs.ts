/**
 * The relay this machine last used, so the owner does not have to remember it.
 * Kept in the room directory like the other keys of this profile; survives leaving a group.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRelayUrl } from "../protocol/invite.ts";

export interface RelayPrefs {
	relayUrl: string;
	/** Only known to whoever created a group from this machine. */
	token?: string;
}

const file = (root: string): string => join(root, "relay.json");

export function readRelay(root: string): RelayPrefs | undefined {
	try {
		const value = JSON.parse(readFileSync(file(root), "utf8")) as Partial<RelayPrefs>;
		if (typeof value.relayUrl !== "string" || !isRelayUrl(value.relayUrl)) return undefined;
		return { relayUrl: value.relayUrl, ...(typeof value.token === "string" && value.token ? { token: value.token } : {}) };
	} catch {
		return undefined;
	}
}

export function writeRelay(root: string, prefs: RelayPrefs): void {
	try {
		mkdirSync(root, { recursive: true });
		writeFileSync(file(root), JSON.stringify(prefs), { mode: 0o600 });
	} catch {
		/* only a convenience */
	}
}

/** The line under the editor ("chat · 1 online · auto"). Shown unless switched off on this machine. */
export function footerShown(root: string): boolean {
	try {
		return readFileSync(join(root, "footer"), "utf8").trim() !== "off";
	} catch {
		return true;
	}
}

export function setFooterShown(root: string, shown: boolean): void {
	try {
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "footer"), shown ? "on" : "off");
	} catch {
		/* only a preference */
	}
}
