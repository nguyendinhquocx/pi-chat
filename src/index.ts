import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agentFeature } from "./agent/index.ts";
import { createFilesFeature } from "./files/index.ts";
import { createRoom } from "./ui/index.ts";

export default function piRoom(pi: ExtensionAPI): void {
	createRoom(pi, { features: [createFilesFeature, agentFeature] });
}
