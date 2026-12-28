/** The contract between the task feature (cards, states, sending) and the worker that does the job. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface TaskRun {
	/** The window that approved: its model, thinking level and model registry are used. */
	ctx: ExtensionContext;
	thinking: string;
	/** The folder the owner approved. */
	cwd: string;
	/** Name of the asking machine. */
	asker: string;
	task: string;
	/** Aborted by `/no`, cancel, `/chat off`, the switch, shutdown and the time limit. */
	signal: AbortSignal;
	/** Asked before every tool call of the worker; false blocks it. */
	gate(): boolean;
	/** One short line about what the worker is doing now. */
	progress(line: string): void;
	/** Where attached files are copied. */
	outgoingDir: string;
	/** A redo: continue this session; `task` then holds the owner's feedback. */
	revise?: { session?: string; previous: string; original: string };
}

export interface TaskOutcome {
	/** The report, or what there is of it. */
	text: string;
	complete: boolean;
	/** Why it is incomplete; shown to the owner, sent only if they approve. */
	reason?: string;
	changed: string[];
	files: { name: string; path: string; size: number }[];
	/** The worker's session file. */
	session?: string;
}

/** Never rejects for a failing or aborted model: it reports what was done. */
export type TaskRunner = (run: TaskRun) => Promise<TaskOutcome>;
