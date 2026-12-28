/**
 * The only file access the helper gets: read, list and search below the folders the owner shares
 * (their home by default) and the directory the window is open in. Every check is made on the
 * resolved path, so links cannot lead elsewhere. Anything taken from outside the current project
 * is reported, so the answer waits for the owner.
 */
import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { t } from "../i18n/index.ts";

const PER_READ = 200 * 1024;
const PER_QUESTION = 1024 * 1024;
const LIST_MAX = 200;
const SEARCH_FILES = 4000;
/** Directory entries looked at by one list or search, files and folders alike. */
const ENTRIES_MAX = 20_000;
const SEARCH_BYTES = 20 * 1024 * 1024;
const SEARCH_HITS = 40;
const SEARCH_MS = 10_000;

const SENSITIVE_NAME = /^(\.env.*|auth\.json|id_(rsa|dsa|ecdsa|ed25519).*|\.npmrc|\.pypirc|\.netrc)$|\.(pem|key|kdbx|pfx|p12)$|credential/i;
const SENSITIVE_DIR = /(^|\/)(\.ssh|\.git|\.aws|\.pi\/agent)(\/|$)/i;
// Outside a project the owner did not pick the files, so much more is off limits.
const PRIVATE_DIR = /(^|\/)(\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.git|\.pi|\.claude|\.codex|\.config|\.password-store|\.mozilla|appdata|user data|application support|keychains)(\/|$)/i;
const PRIVATE_NAME = /(password|passwd|secret|token|cookie|wallet|recovery|mat.?khau)/i;
const SKIP_DIR = /^(node_modules|\.git|dist|build|target|\.next|\.venv|__pycache__|\$recycle\.bin|system volume information|windows|program files( \(x86\))?)$/i;

const slashed = (path: string) => path.split(sep).join("/");

/**
 * The attach_file rules. Keys, credentials and password-like names never; other files of the folder
 * the owner approved are fine; anything outside it is also judged by the private folder list.
 */
export function isPrivateForAttach(realPath: string, project: string, home: string = homedir()): boolean {
	if (isSensitive(realPath) || PRIVATE_NAME.test(basename(realPath))) return true;
	const realProject = realOrUndefined(project);
	// A project opened at home or a drive root vouches for nothing.
	if (realProject && realProject !== realOrUndefined(home) && parse(realProject).root !== realProject && within(realProject, realPath)) return false;
	const realHome = realOrUndefined(home);
	const judged = realHome && within(realHome, realPath) ? relative(realHome, realPath) : realPath;
	return PRIVATE_DIR.test(slashed(judged));
}

export function isSensitive(realPath: string): boolean {
	return SENSITIVE_NAME.test(basename(realPath)) || SENSITIVE_DIR.test(slashed(realPath));
}

/** `inner` is `outer` or below it, compared by path component. */
function within(outer: string, inner: string): boolean {
	const rel = relative(outer, inner);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const realOrUndefined = (path: string): string | undefined => {
	try {
		return realpathSync.native(path);
	} catch {
		return undefined;
	}
};

export class SharedFiles {
	/** Where relative paths start; undefined when nothing can be read. */
	readonly cwd: string | undefined;
	/** The window's directory when it is a project (not a drive root, not the home folder or above). */
	readonly project: string | undefined;
	readonly roots: string[];
	readonly filesRead: string[] = [];
	/** Something came from outside the project. */
	outside = false;
	private total = 0;
	private searched = 0;
	private readonly home: string;
	private readonly realHome: string | undefined;

	constructor(cwd: string, shared?: string[], home: string = homedir()) {
		this.home = home;
		this.cwd = realOrUndefined(cwd);
		const realHome = realOrUndefined(home);
		this.realHome = realHome;
		this.project =
			this.cwd && this.cwd !== parse(this.cwd).root && !(realHome && within(this.cwd, realHome)) ? this.cwd : undefined;
		const wanted = [...(this.cwd ? [this.cwd] : []), ...(shared ?? [home])];
		this.roots = [...new Set(wanted.map(realOrUndefined).filter((path): path is string => path !== undefined))];
	}

	private inProject(real: string): boolean {
		return this.project !== undefined && within(this.project, real);
	}

	private blocked(real: string): boolean {
		if (isSensitive(real)) return true;
		if (this.inProject(real)) return false;
		// The whole path counts, wherever the share starts; only what lies above the home folder does not.
		const judged = this.realHome && within(this.realHome, real) ? relative(this.realHome, real) : real;
		return PRIVATE_DIR.test(slashed(judged)) || PRIVATE_NAME.test(basename(real));
	}

	private label(real: string): string {
		return slashed(this.cwd && within(this.cwd, real) ? relative(this.cwd, real) : real);
	}

	private target(path: string): string {
		if (!this.roots.length) throw new Error(t().helper.noAccess);
		const expanded = path === "~" || /^~[\\/]/.test(path) ? join(this.home, path.slice(1)) : path;
		const wanted = resolve(this.cwd ?? this.roots[0]!, expanded);
		// A colon after the drive letter addresses an alternate data stream.
		if (wanted.slice(parse(wanted).root.length).includes(":")) throw new Error(t().helper.badPath);
		const real = realpathSync.native(wanted);
		if (!this.roots.some((root) => within(root, real))) throw new Error(t().helper.outsideShare);
		if (this.blocked(real)) throw new Error(t().helper.notShared);
		return real;
	}

	/** Up to `PER_READ` bytes of the very file that was checked. */
	private content(path: string): { real: string; text: string; size: number; got: number } {
		const real = this.target(path);
		// Non-blocking so a named pipe cannot stall the helper.
		const handle = openSync(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		try {
			const stat = fstatSync(handle);
			if (!stat.isFile()) throw new Error(t().helper.notRegular);
			// The path was checked by name; make sure the name still leads inside and to this very file.
			const now = lstatSync(this.target(path), { bigint: true });
			const opened = fstatSync(handle, { bigint: true });
			if (now.ino !== opened.ino || now.dev !== opened.dev) throw new Error(t().helper.changed);
			const buffer = Buffer.alloc(Math.min(stat.size, PER_READ));
			const got = readSync(handle, buffer, 0, buffer.length, 0);
			return { real, text: buffer.subarray(0, got).toString("utf8"), size: stat.size, got };
		} finally {
			closeSync(handle);
		}
	}

	private used(real: string): void {
		if (!this.inProject(real)) this.outside = true;
	}

	private spend(bytes: number): void {
		if (this.total + bytes > PER_QUESTION) throw new Error(t().helper.limit);
		this.total += bytes;
	}

	read(path: string): string {
		const file = this.content(path);
		this.spend(file.got);
		this.used(file.real);
		this.filesRead.push(this.label(file.real));
		return file.size > PER_READ ? `${file.text}\n${t().helper.clipped(PER_READ)}` : file.text;
	}

	/** What may be shown of a directory, one entry at a time so a huge one cannot stall anything. */
	private *entries(dir: string, budget: { left: number }): Generator<{ name: string; path: string; real: string; directory: boolean } | undefined> {
		const handle = opendirSync(dir);
		try {
			for (let entry = handle.readSync(); entry && budget.left > 0; entry = handle.readSync()) {
				budget.left -= 1;
				const full = join(dir, entry.name);
				const real = realOrUndefined(full);
				if (!real || !this.roots.some((root) => within(root, real)) || this.blocked(real) || this.blocked(full)) {
					yield undefined;
					continue;
				}
				yield { name: entry.name, path: full, real, directory: entry.isDirectory() };
			}
		} finally {
			handle.closeSync();
		}
	}

	list(path: string): string {
		const real = this.target(path);
		this.used(real);
		const budget = { left: ENTRIES_MAX };
		const lines: string[] = [];
		let more = false;
		for (const entry of this.entries(real, budget)) {
			if (!entry) continue;
			if (lines.length >= LIST_MAX) {
				more = true;
				break;
			}
			// A link's name says something about where it leads.
			this.used(entry.real);
			lines.push(entry.directory ? `${entry.name}/` : entry.name);
		}
		if (more || budget.left <= 0) lines.push(t().helper.more);
		return lines.join("\n") || t().helper.empty;
	}

	/** Lines and file names containing `query`, nearest directories first. Links are not followed. */
	async search(query: string, path: string, signal?: AbortSignal): Promise<string> {
		const needle = query.trim().toLowerCase();
		if (needle.length < 2) throw new Error(t().helper.shortQuery);
		const start = this.target(path);
		// Looking is using: "nothing found" outside the project is information from outside it.
		this.used(start);
		const queue = [start];
		const hits: string[] = [];
		const end = Date.now() + SEARCH_MS;
		const budget = { left: ENTRIES_MAX };
		let files = 0;
		let looked = 0;
		const done = () => hits.length >= SEARCH_HITS || files >= SEARCH_FILES || this.searched >= SEARCH_BYTES || Date.now() >= end;
		for (let next = 0; next < queue.length && !done() && budget.left > 0; next++) {
			try {
				for (const child of this.entries(queue[next]!, budget)) {
					// Lets the terminal draw, and Esc arrive, while a large tree is walked.
					if (++looked % 50 === 0) await new Promise((resume) => setImmediate(resume));
					signal?.throwIfAborted();
					if (done()) break;
					if (!child) continue;
					if (child.directory) {
						if (!SKIP_DIR.test(child.name)) queue.push(child.path);
						continue;
					}
					files += 1;
					const before = hits.length;
					try {
						const file = this.content(child.path);
						this.searched += file.got;
						this.used(file.real);
						if (child.name.toLowerCase().includes(needle)) hits.push(this.label(file.real));
						if (!file.text.includes("\0")) {
							for (const [index, line] of file.text.split("\n").entries()) {
								if (hits.length >= SEARCH_HITS || hits.length - before >= 5) break;
								if (line.toLowerCase().includes(needle)) hits.push(`${this.label(file.real)}:${index + 1}: ${line.trim().slice(0, 200)}`);
							}
						}
						if (hits.length > before) this.filesRead.push(this.label(file.real));
					} catch {
						continue;
					}
				}
			} catch (error) {
				if (signal?.aborted) throw error;
			}
		}
		const partial = done() || budget.left <= 0;
		return (hits.join("\n") || t().helper.notFound) + (partial ? `\n${t().helper.partial}` : "");
	}
}
