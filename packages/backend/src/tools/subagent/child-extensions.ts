import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type BundledExtensionPackage,
	bundledExtensionPaths,
	isBundledPath,
	isReadonlyEntry,
} from "../../extensions/bundled";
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

/** Write/execution tools (excluding `memory_save`) that require full domain extension entries in child bots. */
const CHILD_EXEC_TOOLS = new Set([
	"write",
	"edit",
	"bash",
	"powershell",
	"analysis_run",
	"evidence_capture",
	"ssh",
	"bio_environment",
	"bio_env_registry",
	"omics_fetch",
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
		extensionsOverride: piCoreOwnsMemorySave(input.bundled),
	};
}

/**
 * Activate any registered deferred tools allowed by the bot's tool allowlist.
 * Domain extensions register tools with `exposure: "deferred"`, while bot children
 * run without `tool_search` and rely on their static allowlist.
 */
export function activateAllowedDeferredTools(
	session: Pick<AgentSession, "getAllTools" | "getActiveToolNames" | "setActiveToolsByName">,
	allowlist: readonly string[],
): string[] {
	if (!allowlist.length) return [];
	const allowed = new Set(allowlist);
	const active = session.getActiveToolNames();
	const activeSet = new Set(active);
	const added = session
		.getAllTools()
		.map((tool) => tool.name)
		.filter((name) => allowed.has(name) && !activeSet.has(name));
	if (added.length > 0) session.setActiveToolsByName([...active, ...added]);
	return added;
}
