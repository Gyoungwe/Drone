import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AGENTS_DIRS_EVENT, HARNESS_AGENTS_DIR, registerHarnessAgentsDir } from "./bots/agents-dir.ts";
import { registerPermissions } from "./permissions/extension.ts";
import { makeSlideInspectTool } from "./slides/index.ts";

const ENTRY_GUARD_KEY = Symbol.for("@gyoungwe/drone-harness/entry-guards@1");
const PERM_PROBE_CHANNEL = "@gyoungwe/drone-harness:perm-guard/v1";

interface HarnessEntryGuards {
	readonly agentsDirPis: WeakSet<object>;
	readonly permissionsPis: WeakSet<object>;
	readonly mainPermissionsPis?: WeakSet<object>;
	readonly permissionsTokens: WeakSet<object>;
}

const slideInspectRegisteredPis = new WeakSet<object>();

function getEntryGuards(): HarnessEntryGuards {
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

function ensureHarnessAgentsDir(pi: ExtensionAPI): void {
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

function isTrustedMainToken(guards: HarnessEntryGuards, token: unknown): boolean {
	return typeof token === "object" && token !== null && guards.permissionsTokens.has(token);
}

function hasMainPermissions(pi: ExtensionAPI): boolean {
	const guards = getEntryGuards();
	if (guards.permissionsPis.has(pi)) return true;
	let active = false;
	pi.events?.emit(PERM_PROBE_CHANNEL, {
		claim: (token: unknown) => {
			if (isTrustedMainToken(guards, token)) active = true;
		},
	});
	return active;
}

function registerYieldableReadonlyPermissions(pi: ExtensionAPI, guards: HarnessEntryGuards): void {
	let yieldedToMain = false;
	pi.events?.on(PERM_PROBE_CHANNEL, (raw) => {
		if (
			raw &&
			typeof raw === "object" &&
			isTrustedMainToken(guards, (raw as { mainActive?: unknown }).mainActive)
		) {
			yieldedToMain = true;
		}
	});
	const wrappedPi = new Proxy(pi, {
		get(target, prop, receiver) {
			if (prop === "on") {
				return (event: string, handler: (...args: unknown[]) => unknown) =>
					target.on(
						event as never,
						((...args: unknown[]) => {
							if (yieldedToMain) return undefined;
							return handler(...args);
						}) as never,
					);
			}
			return Reflect.get(target, prop, receiver);
		},
	});
	registerPermissions(wrappedPi, { registerCommand: false });
}

/**
 * Read-only entry for bot child sessions (`*.readonly.*`) and complementary read-only tools for main sessions:
 * - Answers `pi-bots:agents.dirs/v1` (idempotent when main entry already attached on the same bus).
 * - Attaches permission guard (idempotent when main entry already registered on the same bus, and yields cleanly if main loads later).
 * - Sole registrar of read-only `slide_inspect` (never `slide_edit`) so main and `review` sessions share zero conflicts.
 */
export default function droneHarnessReadOnly(pi: ExtensionAPI): void {
	ensureHarnessAgentsDir(pi);
	if (!hasMainPermissions(pi)) {
		const guards = getEntryGuards();
		guards.permissionsPis.add(pi);
		registerYieldableReadonlyPermissions(pi, guards);
	}
	if (typeof pi.registerTool === "function" && !slideInspectRegisteredPis.has(pi)) {
		slideInspectRegisteredPis.add(pi);
		pi.registerTool(makeSlideInspectTool(pi));
	}
}
