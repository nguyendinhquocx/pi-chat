import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAgentFeature } from "./agent/index.ts";
import { createTasksFeature } from "./agent/tasks.ts";
import { t } from "./i18n/index.ts";
import type { FeatureFactory, TaskOps } from "./interfaces.ts";
import { createFilesFeature } from "./files/index.ts";
import { createRoom } from "./ui/index.ts";

export default function piRoom(pi: ExtensionAPI): void {
	let taskOps: TaskOps | undefined;
	const tasksFactory: FeatureFactory = (host) => {
		const feature = createTasksFeature(host);
		taskOps = feature.tasks;
		return feature;
	};
	const agentFactory: FeatureFactory = (host) =>
		createAgentFeature(host, {
			onTask: (to, task, signal) => (taskOps ? taskOps.createFromAgent(to, task, signal) : Promise.resolve(t().task.offMsg)),
		});
	createRoom(pi, { features: [createFilesFeature, tasksFactory, agentFactory] });
}
