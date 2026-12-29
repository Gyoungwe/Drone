import type { LoadSkillsResult } from "@earendil-works/pi-coding-agent";
import { readBotCapabilityOverridesSync } from "../bots/capability-overrides";
import { MAIN_BOT_ID } from "../bots/catalog";
import { stabilizePromptSkillsInPlace } from "../session-engine/hot-slot-skill-path";
import {
	type AgentSession,
	createCodemodeExtension,
	type InlineExtension,
	type LoadExtensionsResult,
	TOOL_SEARCH_TOOL_NAME,
} from "../session-engine/sdk";

/** Pi's built-in `codemode` tool name (QuickJS script sandbox for concurrent MCP/tool calls). */
const CODEMODE_TOOL_NAME = "codemode";

/** Retired status & legacy task-workbench tools excluded from main sessions (T810ab). */
export const MAIN_SESSION_RETIRED_TOOLS: readonly string[] = [
	"set_status",
	"task_status",
	"task_wait",
	"task_reconcile",
	"task_evidence_restore",
];

/** Low-frequency management/replay and async bot-control tools demoted from `direct` to `deferred` on turn 1 of main sessions. */
export const MAIN_SESSION_DEFERRED_TOOLS: ReadonlySet<string> = new Set([
	"item_open",
	"item_update",
	"item_note",
	"item_close",
	"item_list",
	"item_show",
	"bot_wait",
	"bot_propose",
	"bot_send",
	"bot_reply",
	"subagent_control",
	"handoff_candidates",
	"workbench_status",
	"compute_rerun",
	"compute_sandbox_run",
	"capability_acquire",
]);

/** Child-session-only `direct` tools that must not be promoted or demoted into main-session `tool_search`. */
export const MAIN_SESSION_CHILD_ONLY_DIRECT_TOOLS: ReadonlySet<string> = new Set(["bot_report"]);

/** Default tool modifiers for main sessions: enables `tool_search`, `codemode`, and `grep`/`find`/`ls`. */
export const MAIN_SESSION_DEFAULT_TOOL_MODIFIERS: readonly string[] = [
	`+${TOOL_SEARCH_TOOL_NAME}`,
	`+${CODEMODE_TOOL_NAME}`,
	"+grep",
	"+find",
	"+ls",
];

/**
 * Core orchestration/discovery harness tools that an outdated user `~/.pi/agent/agents/main.md`
 * override must never strip from main sessions.
 */
export const MAIN_CORE_HARNESS_TOOLS: readonly string[] = [
	"capability_load",
	"tool_search",
	"codemode",
	"subagent",
	"bot_roster",
	"ask_user",
	"deliver_files",
	"todo",
	"memory_save",
	"drone_calendar",
];

const MAIN_SESSION_RETIRED_SET: ReadonlySet<string> = new Set(MAIN_SESSION_RETIRED_TOOLS);

/**
 * Tools permitted to keep `exposure: "direct"` in main sessions (`main.md` `tools:` ∪ `MAIN_CORE_HARNESS_TOOLS`).
 * Any other `direct` (or omitted-exposure) tool is auto-demoted to `deferred` so `applyMainBotInitialTools`
 * can never create an unsearchable physical deadlock.
 */
const MAIN_SESSION_DIRECT_KEEP_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	"show_image",
	...MAIN_CORE_HARNESS_TOOLS,
]);

const DEFAULT_PI_PREAMBLE =
	"You are Drone's research assistant: plan, fetch real data, analyze reproducibly, verify, and deliver; use domain tools and specialist bots when they fit, and bash/scripts when custom analysis is needed.";

export const CAPABILITY_ACQUIRE_ROUTING_HINT =
	"When a scientific task needs a missing, disabled, outdated, or redundant pack, skill, or biomedical MCP, search capability_acquire via tool_search, run inspect_catalog first, then call propose for inline user confirmation.";

function shouldDemoteMainSessionDirectTool(name: string, autoDemoteUnlistedDirect: boolean): boolean {
	if (MAIN_SESSION_DEFERRED_TOOLS.has(name)) return true;
	if (!autoDemoteUnlistedDirect) return false;
	return (
		!MAIN_SESSION_DIRECT_KEEP_TOOLS.has(name) &&
		!MAIN_SESSION_RETIRED_SET.has(name) &&
		!MAIN_SESSION_CHILD_ONLY_DIRECT_TOOLS.has(name)
	);
}

/**
 * Demote non-allowlisted `direct` tools (and explicit `MAIN_SESSION_DEFERRED_TOOLS`) to `exposure: "deferred"`
 * so they do not consume first-turn direct slots or become physically deadlocked when `applyMainBotInitialTools`
 * filters active tools, while remaining discoverable via `tool_search` and `codemode`.
 */
export function demoteMainSessionToolsOverride(
	result: LoadExtensionsResult,
	options?: { readonly autoDemoteUnlistedDirect?: boolean },
): LoadExtensionsResult {
	const autoDemoteUnlistedDirect = options?.autoDemoteUnlistedDirect ?? true;
	for (const ext of result.extensions) {
		for (const [name, registered] of ext.tools.entries()) {
			if (!shouldDemoteMainSessionDirectTool(name, autoDemoteUnlistedDirect)) continue;
			const exposure = registered.definition.exposure;
			if (exposure === undefined || exposure === "direct") {
				registered.definition = { ...registered.definition, exposure: "deferred" };
			}
		}
	}
	return result;
}

export function createMainSessionToolsOverride(
	autoDemoteUnlistedDirect: boolean,
): (result: LoadExtensionsResult) => LoadExtensionsResult {
	return (result) => demoteMainSessionToolsOverride(result, { autoDemoteUnlistedDirect });
}

function buildRulesWithoutDocs(
	declaredTools: readonly string[],
	toolGuidelines: Readonly<Record<string, readonly string[]>>,
	promptGuidelines: readonly string[],
): string {
	const rules: string[] = [];
	const seen = new Set<string>();
	const add = (rule: string) => {
		const trimmed = rule.trim();
		if (!trimmed || seen.has(trimmed)) return;
		seen.add(trimmed);
		rules.push(trimmed);
	};
	const hasBash = declaredTools.includes("bash");
	const hasPowerShell = declaredTools.includes("powershell");
	const hasSearch =
		declaredTools.includes("grep") || declaredTools.includes("find") || declaredTools.includes("ls");
	if ((hasBash || hasPowerShell) && !hasSearch) {
		add(
			hasBash && hasPowerShell
				? "Use bash or PowerShell for file operations like listing, searching, and finding files"
				: hasPowerShell
					? "Use PowerShell for file operations like listing, searching, and finding files"
					: "Use bash for file operations like ls, rg, find",
		);
	}
	for (const name of declaredTools) {
		for (const rule of toolGuidelines[name] ?? []) add(rule);
	}
	for (const rule of promptGuidelines) add(rule);
	if (declaredTools.includes(TOOL_SEARCH_TOOL_NAME)) add(CAPABILITY_ACQUIRE_ROUTING_HINT);
	add("Be concise in your responses");
	add("Show file paths clearly when working with files");
	return rules.map((rule) => `- ${rule}`).join("\n");
}

/**
 * Inline extension that strips Pi's built-in `promptSections.docs` (~349 tokens of Pi SDK dev docs)
 * while freezing the initial `<tools>` and `<rules>` sections until `session_compact` so mid-session
 * `tool_search` unlocks never bust the top prefix cache. Also stabilizes hot-slot skill `<location>` paths.
 */
export function createStripPiDocsExtension(): InlineExtension {
	return {
		name: "drone-strip-pi-docs",
		factory: (pi) => {
			let frozen: { readonly tools: string; readonly rules: string } | undefined;
			const resetFrozen = () => {
				frozen = undefined;
			};
			pi.on("session_start", resetFrozen);
			pi.on("session_compact", resetFrozen);
			pi.on("session_shutdown", resetFrozen);
			pi.on("before_agent_start", (event) => {
				const opts = event.systemPromptOptions;
				if (!opts) return undefined;
				stabilizePromptSkillsInPlace(opts.skills);
				if (opts.customPrompt) return undefined;
				if (!frozen) {
					const hidden = new Set(opts.hiddenTools ?? []);
					const declared = (opts.selectedTools ?? []).filter((name) => !hidden.has(name));
					const snippets = opts.toolSnippets ?? {};
					const visibleTools = declared.filter((name) => Boolean(snippets[name]));
					const toolsText =
						visibleTools.length > 0
							? visibleTools.map((name) => `- ${name}: ${snippets[name]}`).join("\n")
							: "(none)";
					frozen = {
						tools: `${toolsText}\n\nAdditional tools may be available.`,
						rules: buildRulesWithoutDocs(declared, opts.toolGuidelines ?? {}, opts.promptGuidelines ?? []),
					};
				}
				opts.customPrompt = DEFAULT_PI_PREAMBLE;
				opts.sections.tools = frozen.tools;
				opts.sections.rules = frozen.rules;
				return undefined;
			});
		},
	};
}

/** Main-session inline extensions for Phase 1 core (`codemode` QuickJS sandbox + strip `promptSections.docs`). */
export function mainSessionCoreExtensions(): InlineExtension[] {
	return [createCodemodeExtension(), createStripPiDocsExtension()];
}

/**
 * Apply `main.md`'s declared tool allowlist to a newly created main session so that creating a default
 * main session (`initialBotId` omitted or `"main"`) matches `/bot use main` instead of bypassing it.
 */
export async function applyMainBotInitialTools(
	session: Pick<AgentSession, "getAllTools" | "getActiveToolNames" | "setActiveToolsByName">,
	cwd: string,
	bots:
		| {
				readRoster: (input: {
					cwd: string;
					projectTrusted: boolean;
				}) => Promise<readonly { id: string; tools?: readonly string[] }[]>;
		  }
		| undefined,
	projectTrusted: boolean,
): Promise<void> {
	if (!bots) return;
	let mainTools: readonly string[] | undefined;
	try {
		const roster = await bots.readRoster({ cwd, projectTrusted });
		const main = roster.find((entry) => entry.id === MAIN_BOT_ID);
		if (main?.tools?.length && !main.tools.includes("*")) mainTools = main.tools;
	} catch {
		return;
	}
	if (!mainTools?.length) return;
	const allowSet = new Set([...mainTools, ...MAIN_CORE_HARNESS_TOOLS].map((name) => name.toLowerCase()));
	const allNames = session.getAllTools().map((tool) => tool.name);
	const nextActive = [...new Set(allNames.filter((name) => allowSet.has(name.toLowerCase())))];
	if (nextActive.length > 0) session.setActiveToolsByName(nextActive);
}

/**
 * Resolve a main-session `skillsOverride` honoring the main bot's lightweight `removedSkills`
 * overrides (T913) so turning off a skill for `main` excludes it at runtime instead of loading all skills.
 */
export async function resolveMainBotSkillsOverride(
	cwd: string,
	deps: {
		readonly bots?: {
			readRoster: (input: {
				cwd: string;
				projectTrusted: boolean;
			}) => Promise<readonly { id: string; removedSkills?: readonly string[] }[]>;
		};
		readonly projectTrusted?: (cwd: string) => boolean;
	},
	agentDir: string,
): Promise<
	| {
			readonly excludedSkillNames: readonly string[];
			readonly apply: (result: LoadSkillsResult) => LoadSkillsResult;
	  }
	| undefined
> {
	let removed: readonly string[] | undefined;
	if (deps.bots) {
		try {
			const roster = await deps.bots.readRoster({ cwd, projectTrusted: deps.projectTrusted?.(cwd) ?? true });
			const main = roster.find((entry) => entry.id === MAIN_BOT_ID);
			if (main) removed = main.removedSkills;
		} catch {
			// Fall back to direct override file read when roster is unavailable.
		}
	}
	if (removed === undefined) {
		const overrides = readBotCapabilityOverridesSync(agentDir);
		removed = Object.hasOwn(overrides, MAIN_BOT_ID) ? overrides[MAIN_BOT_ID]?.removedSkills : undefined;
	}
	if (!removed?.length) return undefined;
	const excludedSkillNames = [...new Set(removed)];
	const removedSet = new Set(excludedSkillNames);
	return {
		excludedSkillNames,
		apply: (result) => ({
			...result,
			skills: result.skills.filter((skill) => !removedSet.has(skill.name)),
		}),
	};
}
