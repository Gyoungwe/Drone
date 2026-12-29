import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AGENTS_DIRS_EVENT, HARNESS_AGENTS_DIR, registerHarnessAgentsDir } from "./bots/agents-dir.ts";

const ENTRY_GUARD_KEY = Symbol.for("@gyoungwe/drone-harness/entry-guards@1");
export const PERM_PROBE_CHANNEL = "@gyoungwe/drone-harness:perm-guard/v1";

export interface HarnessEntryGuards {
	readonly agentsDirPis: WeakSet<object>;
	readonly permissionsPis: WeakSet<object>;
	readonly mainPermissionsPis?: WeakSet<object>;
	readonly permissionsTokens: WeakSet<object>;
}

/** Shared across jiti/ESM module instances via non-configurable global symbol. */
export function getEntryGuards(): HarnessEntryGuards {
	const g = globalThis as Record<PropertyKey, unknown>;
	const existing = g[ENTRY_GUARD_KEY] as HarnessEntryGuards | undefined;
	if (existing) return existing;
	const created: HarnessEntryGuards = {
		agentsDirPis: new WeakSet<object>(),
		permissionsPis: new WeakSet<object>(),
		mainPermissionsPis: new WeakSet<object>(),
		permissionsTokens: new WeakSet<object>(),
	};
	Object.defineProperty(g, ENTRY_GUARD_KEY, { value: created, configurable: false, enumerable: false });
	return created;
}

/** Registers `HARNESS_AGENTS_DIR` once per ExtensionAPI / shared event bus. */
export function ensureHarnessAgentsDir(pi: ExtensionAPI): void {
	const guards = getEntryGuards();
	if (guards.agentsDirPis.has(pi)) return;
	let registered = false;
	pi.events?.emit(AGENTS_DIRS_EVENT, {
		v: 1,
		reply: (res: unknown) => {
			if (
				res &&
				typeof res === "object" &&
				Array.isArray((res as { dirs?: unknown }).dirs) &&
				(res as { dirs: unknown[] }).dirs.includes(HARNESS_AGENTS_DIR)
			) {
				registered = true;
			}
		},
	});
	guards.agentsDirPis.add(pi);
	if (!registered) registerHarnessAgentsDir(pi);
}
