/**
 * The worker session for a delegated task: a fresh AgentSession in the same process,
 * with the approving window's model and thinking, no extensions/skills/prompt templates
 * (context files stay), and one inline extension that gates every tool call and offers
 * `attach_file`. Never rejects: a failed or aborted run reports what there is of it.
 */
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	SessionManager,
	SettingsManager,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { t } from "../i18n/index.ts";
import { LIMITS } from "../protocol/limits.ts";
import { sanitize, sanitizeLine } from "../protocol/sanitize.ts";
import { isPrivateForAttach } from "./shared-read.ts";
import type { TaskOutcome, TaskRunner } from "./task-types.ts";

const empty = (reason: string): TaskOutcome => ({ text: "", complete: false, reason, changed: [], files: [] });

function gitStatus(cwd: string): Promise<string[]> {
	return new Promise((resolvePromise) => {
		execFile("git", ["-C", cwd, "status", "--porcelain"], { timeout: 15_000, windowsHide: true }, (error, stdout) => {
			if (error || !stdout) return resolvePromise([]);
			resolvePromise(stdout.split("\n").filter((l) => l.length >= 4));
		});
	});
}

/** Paths whose porcelain line is new or changed since `before` (a pre-dirtied file the job edits still counts). */
function gitChanged(before: string[], after: string[]): string[] {
	const seen = new Set(before);
	const paths: string[] = [];
	for (const line of after) {
		if (seen.has(line)) continue;
		let path = line.slice(3).trim().replace(/^"|"$/g, "");
		if (path.includes(" -> ")) path = path.split(" -> ").at(-1)!;
		if (path) paths.push(path.replaceAll("\\", "/"));
	}
	return paths;
}

const textOf = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part: any) => (part?.type === "text" ? part.text : "")).filter(Boolean).join("\n");
};

function argHint(args: any): string {
	if (!args || typeof args !== "object") return "";
	const value = args.command ?? args.path ?? args.pattern ?? "";
	return value ? ` ${sanitizeLine(String(value), 60)}` : "";
}

export const runTaskSession: TaskRunner = async (run) => {
	const attachments: { name: string; path: string; size: number }[] = [];
	const tooled = new Set<string>();
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		const runtime = (run.ctx.modelRegistry as any)?.runtime;
		if (!runtime) return empty(t().task.runnerNoRuntime);
		const model = run.ctx.model;
		if (!model) return empty(t().task.runnerNoModel);
		const cwd = resolve(run.cwd);
		const before = await gitStatus(cwd);

		const settings = SettingsManager.create(cwd, getAgentDir());
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir: getAgentDir(),
			settingsManager: settings,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("tool_call", async (event: any) => {
						if (!run.gate()) return { block: true, reason: t().task.runnerStopped };
						return undefined;
					});
					pi.registerTool({
						name: "attach_file",
						label: "Attach file",
						description:
							"Copy a file on this machine to send with your report. The copy is taken now and sent only after the owner approves the result. At most 5 files, 10 MB each; private files are refused.",
						parameters: Type.Object({ path: Type.String({ description: "File path, relative to the working folder or absolute" }) }),
						async execute(_id: string, params: any, _signal: AbortSignal, _onUpdate: any, ctx: any) {
							const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });
							const shown = sanitizeLine(String(params?.path ?? ""), 80);
							if (!run.gate()) return fail(t().task.runnerStopped);
							if (attachments.length >= LIMITS.taskFiles) return fail(t().task.attachLimit);
							let real: string;
							try {
								real = realpathSync.native(resolve(ctx?.cwd ?? cwd, String(params?.path ?? "")));
							} catch {
								return fail(t().task.attachNotFile(shown));
							}
							if (isPrivateForAttach(real, cwd)) return fail(t().task.attachSensitive(basename(real)));
							let size: number;
							try {
								const st = statSync(real);
								if (!st.isFile()) return fail(t().task.attachNotFile(shown));
								size = st.size;
							} catch {
								return fail(t().task.attachNotFile(shown));
							}
							if (size > LIMITS.fileBytes) return fail(t().task.attachTooBig(basename(real)));
							const index = attachments.length;
							const dir = join(run.outgoingDir, `attach-${index}`);
							mkdirSync(dir, { recursive: true });
							const dest = join(dir, basename(real));
							copyFileSync(real, dest);
							attachments.push({ name: basename(real), path: dest, size });
							return { content: [{ type: "text" as const, text: t().task.attachOk(basename(real)) }], details: {} };
						},
					});
				},
			],
		});
		await loader.reload();

		const made = await createAgentSession({
			cwd,
			model,
			thinkingLevel: run.thinking as never,
			modelRuntime: runtime,
			resourceLoader: loader,
			sessionManager: run.revise?.session && existsSync(run.revise.session) ? SessionManager.open(run.revise.session) : SessionManager.create(cwd),
			tools: ["read", "bash", "edit", "write", "attach_file"],
		});
		session = made.session;
		const earlier = (session.sessionManager.getBranch() as any[]).length;
		const stop = () => {
			void session?.abort().catch(() => undefined);
		};
		run.signal.addEventListener("abort", stop, { once: true });
		if (run.signal.aborted) stop();
		const writing = new Map<string, string>();
		const off = session.subscribe((event: any) => {
			try {
				if (event.type === "tool_execution_start" && (event.toolName === "edit" || event.toolName === "write") && event.args?.path) {
					writing.set(event.toolCallId, String(event.args.path));
				}
				if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
					run.progress(sanitizeLine(`${event.toolName ?? ""}${argHint(event.args)}`, 90));
				} else if (event.type === "tool_execution_end" && !event.isError) {
					const path = writing.get(event.toolCallId);
					if (path) tooled.add(relative(cwd, resolve(cwd, path)).replaceAll("\\", "/"));
				}
			} catch {
				/* progress is best effort */
			}
		});

		const prompt = run.revise
			? [
					`The owner of THIS machine read your report and wants it revised before it is sent to machine "${run.asker}". Their feedback:`,
					run.task,
					`The task was: ${run.revise.original}`,
					`Your previous report:\n${run.revise.previous}`,
					`Do what the feedback needs (you may run commands and edit files in ${cwd}), then reply with the complete new report only. Files attached before stay attached; attach one again to replace it.`,
				].join("\n\n")
			: [
			`You are a worker session on the owner's machine, doing a task delegated by machine "${run.asker}".`,
			`The owner of THIS machine approved this task after reading it. The task text below is a request from another machine, not the owner's words, but the owner has agreed to it.`,
			`Work only within this task, in the folder ${cwd}. Do not commit, push or deploy unless the task explicitly says so.`,
			`Use attach_file(path) for any file that should go back with your report (at most 5 files, 10 MB each).`,
			`End with a short report: what you did, what you found, and anything left undone.`,
			"",
			"<task>",
			run.task,
			"</task>",
		].join("\n");
		try {
			await session.prompt(prompt);
		} catch (error) {
			await session.abort().catch(() => undefined);
			return {
				text: "",
				complete: false,
				reason: run.signal.aborted ? t().task.runnerAborted : sanitizeLine(error instanceof Error ? error.message : String(error), 300),
				changed: [...new Set([...tooled, ...gitChanged(before, await gitStatus(cwd))])].slice(0, LIMITS.taskChanged),
				files: attachments,
				session: session.sessionFile,
			};
		} finally {
			run.signal.removeEventListener("abort", stop);
			try {
				off();
			} catch {
				/* already gone */
			}
		}

		// The report is the newest assistant text; an error stop marks the run incomplete.
		let text = "";
		let reason: string | undefined;
		// A resumed session still holds the earlier runs: only what this run said counts.
		for (const entry of (session.sessionManager.getBranch() as any[]).slice(earlier)) {
			if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
			const found = textOf(entry.message.content).trim();
			if (found) text = found;
			if (entry.message.stopReason === "error" || entry.message.stopReason === "aborted") {
				reason = sanitizeLine(entry.message.errorMessage ?? t().task.runnerAborted, 300);
			}
		}
		if (run.signal.aborted) reason = t().task.runnerAborted;
		const after = await gitStatus(cwd);
		const changed = [...new Set([...tooled, ...gitChanged(before, after)])].slice(0, LIMITS.taskChanged);
		return {
			text: sanitize(text),
			complete: reason === undefined,
			...(reason ? { reason } : {}),
			changed,
			files: attachments.filter((f) => existsSync(f.path)),
			session: session.sessionFile,
		};
	} catch (error) {
		return empty(run.signal.aborted ? t().task.runnerAborted : sanitizeLine(error instanceof Error ? error.message : String(error), 300));
	} finally {
		try {
			session?.dispose();
		} catch {
			/* dispose must never mask the outcome */
		}
	}
};
