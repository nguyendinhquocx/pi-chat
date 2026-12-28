/** Everything that comes from another machine goes through here before it is shown or given to a model. */

// ANSI CSI / OSC / two-byte escape sequences.
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g;
// C0 except \n and \t, DEL, C1, bidi controls, line/paragraph separators, BOM.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

export function sanitize(text: string): string {
	return text.replace(/\r\n?/g, "\n").replace(ANSI, "").replace(CONTROL, "");
}

/** One line version, for names and labels. */
export function sanitizeLine(text: string, max = 200): string {
	return sanitize(text).replace(/[\n\t]+/g, " ").slice(0, max);
}

export function isName(name: unknown): name is string {
	return typeof name === "string" && /^[a-z0-9-]{1,24}$/.test(name) && name !== "all";
}

/** What a typed name becomes: "Quốc Nguyễn" -> "quoc-nguyen". Empty when nothing usable is left. */
export function normalizeName(input: string): string {
	return input
		.normalize("NFD")
		.replace(/\p{M}+/gu, "")
		.toLowerCase()
		.replace(/đ/g, "d")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, 24)
		.replace(/-+$/, "");
}

/** Suggest a machine name from the host name, avoiding names already taken. */
export function suggestName(hostname: string, taken: Iterable<string> = [], fallback = "may"): string {
	const used = new Set(taken);
	const base =
		hostname
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 20) || fallback;
	let name = isName(base) ? base : fallback;
	for (let i = 2; used.has(name); i++) name = `${base}-${i}`;
	return name;
}
