import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const AGENTS_DIRS_EVENT = "pi-bots:agents.dirs/v1" as const;
export const PROTECTED_BOT_IDS = ["main", "analysis", "knowledge", "literature", "review"] as const;
export const HARNESS_AGENTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../agents");

const attachedBuses = new WeakSet<object>();

/**
 * Respond to `pi-bots:agents.dirs/v1` with the bundled research bots directory and protected IDs.
 * Deduped per `pi.events` instance so loading both main and readonly entries replies only once.
 */
export function registerHarnessAgentsDir(pi: ExtensionAPI, agentsDir = HARNESS_AGENTS_DIR): void {
	const bus = pi.events as unknown as object | undefined;
	if (!bus || attachedBuses.has(bus)) return;
	attachedBuses.add(bus);
	pi.events.on(AGENTS_DIRS_EVENT, (raw) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as { v?: unknown; reply?: unknown };
		if (payload.v !== 1 || typeof payload.reply !== "function") return;
		payload.reply({
			dirs: [agentsDir],
			protectedIds: [...PROTECTED_BOT_IDS],
		});
	});
}
