import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type BundledExtensionPackage,
	bundledExtensionPaths,
	isBundledPath,
	isReadonlyEntry,
} from "../../extensions/bundled";
import { withInternalProviderBridgeTools } from "../../services/session-codemode-and-tools";
import { insidePath, listedPackageRoots, thirdPartyPackages } from "../../session-engine/package-allowlist";
import type { AgentSession, LoadExtensionsResult, SettingsManager } from "../../session-engine/sdk";

interface ChildExtensionInput {
	cwd: string;
	agentDir: string;
	settings: SettingsManager;
	/** Target bot id (used to guarantee `review` stays physically read-only). */
	botId?: string;
	/** Declared tool allowlist of the child bot. */
	tools?: readonly string[];
	/** The bot's `extensions:` list (third-party Pi packages); missing or empty = none. */
	allow: readonly string[] | undefined;
	/** Bundled pure Pi extensions (empty for untrusted projects). */
	bundled: readonly BundledExtensionPackage[];
}

/** Maximum number of tools directly activated on turn 1 of a child bot session. */
export const MAX_DIRECT_CHILD_TOOLS = 20;

/** Write/execution tools (excluding `memory_save`) that require full domain extension entries in child bots. */
const CHILD_EXEC_TOOLS = new Set([
	"write",
	"edit",
	"bash",
	"powershell",
	"analysis_run",
	"evidence_capture",
	"evidence_freeze_plan",
	"ssh",
	"bio_environment",
	"bio_env_registry",
	"omics_fetch",
	"discovery_create_kernel",
	"discovery_execute_kernel",
	"discovery_export_script",
	"discovery_close_kernel",
	"discovery_list_kernels",
	"experiment_ledger_record",
	"provenance_graph_record",
	"compute_rerun",
	"compute_sandbox_run",
]);

/**
 * Only non-`review` bots that explicitly declare write/execution tools (beyond `memory_save`) load
 * full domain extension entries. `review` and pure read-only bots (`literature`, `knowledge`) stay
 * strictly limited to `*.readonly.*` entries for physical read-only isolation.
 */
export function childNeedsExecExtensions(
	botId: string | undefined,
	tools: readonly string[] | undefined,
): boolean {
	if (botId?.trim().toLowerCase() === "review") return false;
	if (!tools?.length) return false;
	return tools.some((tool) => CHILD_EXEC_TOOLS.has(tool));
}

/** The read-only entries a third-party package lists in `pi.extensions`; none means it does not load. */
function readonlyEntries(root: string): string[] {
	const manifest = join(root, "package.json");
	if (!existsSync(manifest)) return [];
	const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { pi?: { extensions?: unknown } };
	const entries = Array.isArray(parsed.pi?.extensions) ? parsed.pi.extensions : [];
	return entries
		.filter((entry): entry is string => typeof entry === "string" && isReadonlyEntry(entry))
		.map((entry) => join(root, entry));
}

/**
 * Only pi-core's read-only entry may provide `memory_save` to a bot (limited by the bot's identity).
 * Every other extension's tool map drops `memory_save` and refuses deferred registrations (T758).
 */
const piCoreOwnsMemorySave =
	(bundled: readonly BundledExtensionPackage[]) =>
	(result: LoadExtensionsResult): LoadExtensionsResult => {
		const piCore = bundled.filter((pkg) => pkg.key === "pi-core");
		for (const { resolvedPath, tools } of result.extensions) {
			if (isBundledPath(piCore, resolvedPath)) continue;
			tools.delete("memory_save");
			const set = tools.set.bind(tools);
			tools.set = (name, tool) => (name === "memory_save" ? tools : set(name, tool));
		}
		return result;
	};

function childExtensionsOverride(
	bundled: readonly BundledExtensionPackage[],
	botId: string | undefined,
	tools: readonly string[] | undefined,
) {
	const coreGuard = piCoreOwnsMemorySave(bundled);
	const isReview = botId?.trim().toLowerCase() === "review";
	const directBudget =
		!isReview && tools && tools.length > MAX_DIRECT_CHILD_TOOLS
			? new Set(tools.slice(0, MAX_DIRECT_CHILD_TOOLS))
			: undefined;
	const fullAllow = directBudget ? new Set(tools) : undefined;
	return (result: LoadExtensionsResult): LoadExtensionsResult => {
		const guarded = coreGuard(result);
		if (!directBudget || !fullAllow) return guarded;
		for (const ext of guarded.extensions) {
			for (const [name, registered] of ext.tools) {
				if (fullAllow.has(name) && !directBudget.has(name)) {
					registered.definition = { ...registered.definition, exposure: "deferred" };
				}
			}
		}
		return guarded;
	};
}

/**
 * Extension sources of a bot child session: `review` and pure read-only bots load only `*.readonly.*`
 * entries; non-`review` bots with declared write/execution tools (e.g. `analysis`) load full bundled
 * domain entries alongside complementary `.readonly` entries, while third-party packages stay read-only.
 */
export function childExtensionOptions(input: ChildExtensionInput) {
	const listed = input.allow?.length
		? listedPackageRoots(thirdPartyPackages(input.cwd, input.agentDir, input.settings), input.allow)
		: [];
	const allowExec = childNeedsExecExtensions(input.botId, input.tools);
	const paths = [
		...bundledExtensionPaths(input.bundled, allowExec ? "bot-exec" : "bot"),
		...listed.flatMap(readonlyEntries),
	];
	if (!paths.length) return {};
	return {
		additionalExtensionPaths: paths,
		extensionFactoryForPath: async (path: string) => {
			if (!paths.some((entry) => insidePath(entry, path)))
				throw new Error(
					allowExec
						? "A bot session loads only allowed extension entries"
						: "A bot session loads only read-only extension entries",
				);
			return undefined;
		},
		extensionsOverride: childExtensionsOverride(input.bundled, input.botId, input.tools),
	};
}

/**
 * Activate registered deferred tools allowed by the bot's tool allowlist in declared priority order,
 * capped at `maxActive` total active tools so turn-1 context stays lean while remaining allowlisted
 * tools stay `deferred` and discoverable on demand via `tool_search`.
 */
export function activateAllowedDeferredTools(
	session: Pick<AgentSession, "getAllTools" | "getActiveToolNames" | "setActiveToolsByName">,
	allowlist: readonly string[],
	maxActive: number = MAX_DIRECT_CHILD_TOOLS,
): string[] {
	if (!allowlist.length) return [];
	const active = session.getActiveToolNames();
	const registered = new Set(session.getAllTools().map((tool) => tool.name));
	const preferred: string[] = [];
	const seen = new Set<string>();
	for (const name of allowlist) {
		if (preferred.length >= maxActive) break;
		if (registered.has(name) && !seen.has(name)) {
			seen.add(name);
			preferred.push(name);
		}
	}
	if (active.length > maxActive) {
		for (const name of ["tool_search", "codemode"]) {
			if (registered.has(name) && !seen.has(name)) {
				if (preferred.length >= maxActive) preferred.pop();
				seen.add(name);
				preferred.push(name);
			}
		}
		session.setActiveToolsByName(withInternalProviderBridgeTools(registered, preferred));
		return [];
	}
	const activeSet = new Set(active);
	const added: string[] = [];
	const budget = maxActive - active.length;
	for (const name of preferred) {
		if (added.length >= budget) break;
		if (!activeSet.has(name)) {
			activeSet.add(name);
			added.push(name);
		}
	}
	const nextActive = withInternalProviderBridgeTools(registered, [...active, ...added]);
	if (added.length > 0 || nextActive.length !== active.length) session.setActiveToolsByName(nextActive);
	return added;
}
