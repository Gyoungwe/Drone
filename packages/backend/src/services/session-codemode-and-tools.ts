import type { LoadSkillsResult } from "@earendil-works/pi-coding-agent";
import { readBotCapabilityOverridesSync } from "../bots/capability-overrides";
import { MAIN_BOT_ID } from "../bots/catalog";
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
	"task_plan",
	"task_wait",
	"task_reconcile",
	"task_evidence_restore",
];

/** Low-frequency management/replay tools demoted from `direct` to `deferred` on turn 1 of main sessions. */
const MAIN_SESSION_DEFERRED_TOOLS: ReadonlySet<string> = new Set([
	"item_open",
	"item_update",
	"item_note",
	"item_close",
	"item_list",
	"item_show",
	"bot_wait",
	"bot_propose",
	"handoff_candidates",
	"workbench_status",
	"compute_rerun",
	"compute_sandbox_run",
]);

/** Default tool modifiers for main sessions: enables `tool_search`, `codemode`, and `grep`/`find`/`ls`. */
export const MAIN_SESSION_DEFAULT_TOOL_MODIFIERS: readonly string[] = [
	`+${TOOL_SEARCH_TOOL_NAME}`,
	`+${CODEMODE_TOOL_NAME}`,
	"+grep",
	"+find",
	"+ls",
];

/**
 * Provider-internal bridge tools that must never be stripped when a bot allowlist,
 * recovery filter, or tool-pruning pass calls `setActiveToolsByName` / `setActiveTools`.
 */
export const INTERNAL_PROVIDER_BRIDGE_TOOLS: ReadonlySet<string> = new Set(["antigravity_acp_permission"]);

/** Ensure any registered internal provider bridge tools remain present in `requestedNames`. */
export function withInternalProviderBridgeTools(
	allToolNames: Iterable<string>,
	requestedNames: readonly string[],
): string[] {
	const registered = new Set(allToolNames);
	const next = [...requestedNames];
	const seen = new Set(next.map((name) => name.toLowerCase()));
	for (const bridgeTool of INTERNAL_PROVIDER_BRIDGE_TOOLS) {
		if (registered.has(bridgeTool) && !seen.has(bridgeTool.toLowerCase())) {
			next.push(bridgeTool);
			seen.add(bridgeTool.toLowerCase());
		}
	}
	return next;
}

/**
 * Guard a session's `setActiveToolsByName` so neither host code nor bundled extensions
 * (such as `@gyoungwe/pi-bots` on `/bot use <id>`) can deactivate registered provider bridge tools.
 */
export function protectInternalProviderBridgeTools(
	session: Pick<AgentSession, "getAllTools" | "setActiveToolsByName">,
): void {
	const original = session.setActiveToolsByName.bind(session);
	session.setActiveToolsByName = (toolNames: string[]) => {
		const allNames = session.getAllTools().map((tool) => tool.name);
		original(withInternalProviderBridgeTools(allNames, toolNames));
	};
}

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
];

const DEFAULT_PI_PREAMBLE =
	"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";

/**
 * Demote low-frequency management/replay tools to `exposure: "deferred"` so they do not consume
 * first-turn direct slots in main sessions while remaining discoverable via `tool_search` and `codemode`.
 */
export function demoteMainSessionToolsOverride(result: LoadExtensionsResult): LoadExtensionsResult {
	for (const ext of result.extensions) {
		// While pi-core@1.1.1 is still locked, its legacy task_plan workbench tool_call guard would
		// block subagent/bash/write once task_plan is excluded; disarm it until pi-core@1.1.2 lands.
		if (ext.tools.has("task_plan")) {
			ext.handlers.delete("tool_call");
		}
		for (const [name, registered] of ext.tools.entries()) {
			if (!MAIN_SESSION_DEFERRED_TOOLS.has(name)) continue;
			const exposure = registered.definition.exposure;
			if (exposure === undefined || exposure === "direct") {
				registered.definition = { ...registered.definition, exposure: "deferred" };
			}
		}
	}
	return result;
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
	add("Be concise in your responses");
	add("Show file paths clearly when working with files");
	return rules.map((rule) => `- ${rule}`).join("\n");
}

/**
 * Inline extension that strips Pi's built-in `promptSections.docs` (~349 tokens of Pi SDK dev docs)
 * while keeping the default preamble, `<tools>`, `<rules>`, and all other structured prompt sections intact.
 */
function createStripPiDocsExtension(): InlineExtension {
	return {
		name: "drone-strip-pi-docs",
		factory: (pi) => {
			pi.on("before_agent_start", (event) => {
				const opts = event.systemPromptOptions;
				if (!opts || opts.customPrompt) return undefined;
				const hidden = new Set(opts.hiddenTools ?? []);
				const declared = (opts.selectedTools ?? []).filter((name) => !hidden.has(name));
				const snippets = opts.toolSnippets ?? {};
				const visibleTools = declared.filter((name) => Boolean(snippets[name]));
				const toolsText =
					visibleTools.length > 0
						? visibleTools.map((name) => `- ${name}: ${snippets[name]}`).join("\n")
						: "(none)";
				opts.customPrompt = DEFAULT_PI_PREAMBLE;
				opts.sections.tools = `${toolsText}\n\nAdditional tools may be available.`;
				opts.sections.rules = buildRulesWithoutDocs(
					declared,
					opts.toolGuidelines ?? {},
					opts.promptGuidelines ?? [],
				);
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
	const nextActive = withInternalProviderBridgeTools(allNames, [
		...new Set(allNames.filter((name) => allowSet.has(name.toLowerCase()))),
	]);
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
