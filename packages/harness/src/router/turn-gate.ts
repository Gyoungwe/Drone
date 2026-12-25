import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI, Skill, ToolInfo } from "@earendil-works/pi-coding-agent";
import {
	hasActiveTurnGatePolicy,
	isForbiddenPrototypeKey,
	isMcpServerAllowedByPolicy,
	isToolAllowedByPolicy,
	isToolSearchQueryBlocked,
	normalizeGateName,
	SKILL_POLICY_CHANNEL,
	TURN_GATE_POLICY_CHANNEL,
	type TurnGatePolicy,
	type TurnGatePolicyRequest,
} from "@gyoungwe/drone-contracts";
import { DIRECTORY_SKILL } from "./render.ts";
import { LOAD_TOOL, type RouterState } from "./router.ts";

export {
	hasActiveTurnGatePolicy,
	isForbiddenPrototypeKey,
	isMcpServerAllowedByPolicy,
	isToolAllowedByPolicy,
	isToolSearchQueryBlocked,
	normalizeGateName,
	TURN_GATE_POLICY_CHANNEL,
	type TurnGatePolicy,
	type TurnGatePolicyRequest,
} from "@gyoungwe/drone-contracts";

/** Skill discovery/load tool names removed whenever no real skills are available for the turn. */
export const SKILL_ENTRY_TOOLS: ReadonlySet<string> = new Set([
	LOAD_TOOL,
	`pi_${LOAD_TOOL}`,
	"skill",
	"pi_skill",
]);
const FILE_READ_TOOLS: ReadonlySet<string> = new Set(["read", "pi_read"]);

export interface SearchableCatalogEntry {
	readonly kind?: "skill" | "tool" | "mcp" | "connector";
	readonly name: string;
	readonly tools?: readonly string[];
	readonly exposure?: string;
}

export interface TurnGateRuntimeState {
	policy?: TurnGatePolicy;
	availableSkillCount: number;
	blockedSkillNames: Set<string>;
	blockedSkillPaths: Map<string, string>;
}

const runtimeByPi = new WeakMap<ExtensionAPI, TurnGateRuntimeState>();

function toNormalizedSet(values: readonly string[] | undefined): ReadonlySet<string> | undefined {
	if (values === undefined) return undefined;
	const set = new Set<string>();
	for (const raw of values) {
		const norm = normalizeGateName(raw);
		if (norm) set.add(norm);
	}
	return set;
}

/** Checks whether a skill name is allowed under `policy` (fail-closed on invalid/prototype keys). */
export function isSkillAllowedByPolicy(skillName: string, policy?: TurnGatePolicy): boolean {
	const normalized = normalizeGateName(skillName);
	if (!normalized) return false;
	if (!policy) return true;
	if (policy.skillsEnabled === false) return false;
	if (toNormalizedSet(policy.disabledSkills)?.has(normalized)) return false;
	const allowed = toNormalizedSet(policy.allowedSkills);
	return allowed === undefined || allowed.has(normalized);
}

/** Filters active/candidate tool names strictly by `policy`, rejecting invalid/prototype keys fail-closed. */
export function gateChosenTools(allTools: readonly string[], policy?: TurnGatePolicy): string[] {
	const seen = new Set<string>();
	const kept: string[] = [];
	for (const raw of allTools) {
		const normalized = normalizeGateName(raw);
		if (!normalized || seen.has(normalized) || !isToolAllowedByPolicy(raw, policy)) continue;
		seen.add(normalized);
		kept.push(raw.trim());
	}
	return kept;
}

/** Filters skills according to per-session/per-turn skill policy (`allowedSkills`, `disabledSkills`, `skillsEnabled`). */
export function turnSkillAllow<T extends { readonly name: string }>(
	skills: readonly T[],
	policy?: TurnGatePolicy,
): T[] {
	if (policy?.skillsEnabled === false) return [];
	const seen = new Set<string>();
	const kept: T[] = [];
	for (const skill of skills) {
		const normalized = normalizeGateName(skill.name);
		if (!normalized || seen.has(normalized) || !isSkillAllowedByPolicy(skill.name, policy)) continue;
		seen.add(normalized);
		kept.push(skill);
	}
	return kept;
}

/** Removes skill discovery/load tools from `activeTools` when skills are disabled or 0 real skills remain. */
export function gateSkillTool(
	activeTools: readonly string[],
	availableSkills: readonly { readonly name: string }[],
	policy?: TurnGatePolicy,
): string[] {
	const realAllowed = turnSkillAllow(
		availableSkills.filter((skill) => normalizeGateName(skill.name) !== DIRECTORY_SKILL),
		policy,
	);
	const gated = gateChosenTools(activeTools, policy);
	if (policy?.skillsEnabled !== false && realAllowed.length > 0) return gated;
	return gated.filter((name) => !SKILL_ENTRY_TOOLS.has(name.toLowerCase()));
}

function isMcpEntryAllowed(entry: SearchableCatalogEntry, policy?: TurnGatePolicy): boolean {
	return isMcpServerAllowedByPolicy(entry.name, policy);
}

/** Filters searchable catalog entries (`IndexedEntry` or `ToolInfo`) for `tool_search` and `capability_load`. */
export function gateSearchableCatalog<T extends SearchableCatalogEntry | ToolInfo>(
	entries: readonly T[],
	policy?: TurnGatePolicy,
): T[] {
	const result: T[] = [];
	for (const entry of entries) {
		if (!normalizeGateName(entry.name)) continue;
		const kind = "kind" in entry ? entry.kind : undefined;
		if (kind === "skill") {
			if (isSkillAllowedByPolicy(entry.name, policy)) result.push(entry);
			continue;
		}
		if (kind === "mcp" || kind === "connector") {
			if (!isMcpEntryAllowed(entry, policy)) continue;
			const tools = "tools" in entry && Array.isArray(entry.tools) ? entry.tools : undefined;
			if (tools?.length) {
				const allowedSubTools = gateChosenTools(tools, policy);
				if (!allowedSubTools.length) continue;
				result.push(allowedSubTools.length !== tools.length ? { ...entry, tools: allowedSubTools } : entry);
				continue;
			}
			result.push(entry);
			continue;
		}
		if (isToolAllowedByPolicy(entry.name, policy)) result.push(entry);
	}
	return result;
}

function mergeUnique(base?: readonly string[], extra?: readonly string[]): readonly string[] | undefined {
	if (!base?.length && !extra?.length) return base;
	return [...new Set([...(base ?? []), ...(extra ?? [])])];
}

/** Resolves the effective `TurnGatePolicy` for a session by combining turn-gate and skill-policy events. */
export function resolveTurnGatePolicy(
	pi: Pick<ExtensionAPI, "events">,
	sessionId: string,
	extraDisabledSkills?: readonly string[],
): TurnGatePolicy | undefined {
	const gateReq: TurnGatePolicyRequest = { v: 1, sessionId };
	pi.events.emit(TURN_GATE_POLICY_CHANNEL, gateReq);
	const skillReq = { v: 1 as const, sessionId, excludedSkills: [] as string[] };
	pi.events.emit(SKILL_POLICY_CHANNEL, skillReq);
	const excluded = skillReq.excludedSkills.filter(
		(name): name is string => typeof name === "string" && name.trim().length > 0,
	);
	const policy = gateReq.policy;
	const disabledSkills = mergeUnique(policy?.disabledSkills, mergeUnique(excluded, extraDisabledSkills));
	const merged: TurnGatePolicy = {
		...(policy?.allowedTools !== undefined ? { allowedTools: policy.allowedTools } : {}),
		...(policy?.disabledTools !== undefined ? { disabledTools: policy.disabledTools } : {}),
		...(policy?.allowedSkills !== undefined ? { allowedSkills: policy.allowedSkills } : {}),
		...(disabledSkills !== undefined ? { disabledSkills } : {}),
		...(policy?.skillsEnabled !== undefined ? { skillsEnabled: policy.skillsEnabled } : {}),
	};
	return hasActiveTurnGatePolicy(merged) ? merged : undefined;
}

function readStringField(input: unknown, keys: readonly string[]): string | undefined {
	if (!input || typeof input !== "object") return undefined;
	const rec = input as Record<string, unknown>;
	for (const key of keys) if (typeof rec[key] === "string" && rec[key].trim()) return rec[key].trim();
	return undefined;
}

function resolveCandidatePath(rawPath: string, cwd?: string): string {
	const expanded =
		rawPath === "~" ? homedir() : rawPath.startsWith("~/") ? resolve(homedir(), rawPath.slice(2)) : rawPath;
	return cwd ? resolve(cwd, expanded) : resolve(expanded);
}

function safeRealpath(filePath: string): string | undefined {
	try {
		return realpathSync(filePath);
	} catch {
		return undefined;
	}
}

const blockCall = (reason: string): { block: true; reason: string } => ({ block: true, reason });

function checkBlockedSkillInput(
	input: unknown,
	policy: TurnGatePolicy | undefined,
	runtime?: Pick<TurnGateRuntimeState, "blockedSkillNames">,
): { block: true; reason: string } | undefined {
	if (!input || typeof input !== "object") return undefined;
	const rec = input as Record<string, unknown>;
	const requested = [
		...(typeof rec.skill === "string" ? [rec.skill] : []),
		...(typeof rec.name === "string" ? [rec.name] : []),
		...(Array.isArray(rec.skills) ? rec.skills.filter((s): s is string => typeof s === "string") : []),
	];
	for (const rawSkill of requested) {
		const stripped = rawSkill.trim().replace(/^\/skill:/iu, "");
		const norm = normalizeGateName(stripped);
		if (!norm || !isSkillAllowedByPolicy(stripped, policy) || runtime?.blockedSkillNames.has(norm)) {
			return blockCall(`技能门控已拦截加载（${rawSkill}）：该技能已被禁用或未列入当前会话允许集。`);
		}
	}
	return undefined;
}

/** Fail-closed `tool_call` gate preventing direct calls, disabled skill reads, or disabled `tool_search` bypasses. */
export function evaluateToolCallGate(
	toolName: string,
	input: unknown,
	policy: TurnGatePolicy | undefined,
	runtime?: Pick<TurnGateRuntimeState, "availableSkillCount" | "blockedSkillNames" | "blockedSkillPaths">,
	cwd?: string,
): { block: true; reason: string } | undefined {
	const normalized = normalizeGateName(toolName);
	if (!normalized)
		return blockCall(
			`工具门控已拦截非法工具名调用（${JSON.stringify(toolName)}）：名称为空或命中保留原型键。`,
		);
	if (!isToolAllowedByPolicy(toolName, policy))
		return blockCall(
			`工具门控已拦截（${toolName}）：该工具已在当前会话/回合策略中禁用或未列入允许集，不可绕过调用。`,
		);
	if (SKILL_ENTRY_TOOLS.has(normalized)) {
		if (policy?.skillsEnabled === false || (runtime !== undefined && runtime.availableSkillCount === 0)) {
			return blockCall(
				`技能门控已拦截（${toolName}）：当前会话已关闭或清空全部可用技能，技能发现/加载入口不可用。`,
			);
		}
		return checkBlockedSkillInput(input, policy, runtime);
	}
	if (normalized === "tool_search" || normalized === "pi_tool_search") {
		const query = readStringField(input, ["query"]);
		if (query && isToolSearchQueryBlocked(query, policy))
			return blockCall(
				`工具门控已拦截 tool_search（${query}）：目标工具已被当前会话策略禁用，禁止搜索或唤醒。`,
			);
	}
	if (FILE_READ_TOOLS.has(normalized) && runtime?.blockedSkillPaths.size) {
		const rawPath = readStringField(input, ["path", "file_path", "filePath"]);
		if (rawPath) {
			const resolved = resolveCandidatePath(rawPath, cwd);
			const real = safeRealpath(resolved);
			const blockedSkill =
				runtime.blockedSkillPaths.get(resolved) ?? (real ? runtime.blockedSkillPaths.get(real) : undefined);
			if (blockedSkill)
				return blockCall(
					`技能门控已拦截读取（${blockedSkill}）：该技能已在当前会话中禁用，禁止按路径直接读入。`,
				);
		}
	}
	return undefined;
}

/** Applies turn-level tool and skill gates to active tools, `systemPromptOptions`, and router runtime state. */
export function applyTurnGate(
	pi: ExtensionAPI,
	state: RouterState,
	options: { skills?: Skill[]; selectedTools?: string[] },
	allowedSkills: readonly Skill[],
	allSkillsBeforeGate: readonly Skill[],
	sessionId: string,
): TurnGatePolicy | undefined {
	const policy = resolveTurnGatePolicy(pi, sessionId);
	const allowedRealSkills = allowedSkills.filter((s) => normalizeGateName(s.name) !== DIRECTORY_SKILL);
	const allowedNameSet = new Set(
		allowedRealSkills.map((s) => normalizeGateName(s.name)).filter((v): v is string => Boolean(v)),
	);
	const blockedSkillNames = new Set<string>();
	const blockedSkillPaths = new Map<string, string>();
	for (const skill of allSkillsBeforeGate) {
		const norm = normalizeGateName(skill.name);
		if (!norm || norm === DIRECTORY_SKILL || allowedNameSet.has(norm)) continue;
		if (!isSkillAllowedByPolicy(skill.name, policy)) {
			blockedSkillNames.add(norm);
			if (skill.filePath) {
				const abs = resolve(skill.filePath);
				blockedSkillPaths.set(abs, skill.name);
				const real = safeRealpath(abs);
				if (real) blockedSkillPaths.set(real, skill.name);
			}
		}
	}
	runtimeByPi.set(pi, {
		policy,
		availableSkillCount: allowedRealSkills.length,
		blockedSkillNames,
		blockedSkillPaths,
	});
	if (policy) state.entries = gateSearchableCatalog(state.entries, policy);
	const shouldGateTools = Boolean(policy) || allowedRealSkills.length === 0;
	if (shouldGateTools && typeof pi.getActiveTools === "function" && typeof pi.setActiveTools === "function") {
		const current = pi.getActiveTools();
		const next = gateSkillTool(current, allowedRealSkills, policy);
		if (next.length !== current.length || next.some((name, idx) => name !== current[idx]))
			pi.setActiveTools(next);
	}
	if (shouldGateTools && Array.isArray(options.selectedTools)) {
		options.selectedTools = gateSkillTool(options.selectedTools, allowedRealSkills, policy);
	}
	if (policy && allowedRealSkills.length === 0) options.skills = [];
	return policy;
}

/** Registers the fail-closed `tool_call` gate and cleanup hook on a Pi extension instance. */
export function registerTurnGateHook(pi: ExtensionAPI): void {
	pi.on("tool_call", (event, ctx) => {
		const runtime = runtimeByPi.get(pi);
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
		const policy = (sessionId ? resolveTurnGatePolicy(pi, sessionId) : undefined) ?? runtime?.policy;
		if (!policy && !runtime && !isForbiddenPrototypeKey(event.toolName) && event.toolName.trim().length > 0) {
			return undefined;
		}
		return evaluateToolCallGate(event.toolName, event.input, policy, runtime, ctx.cwd);
	});
	pi.on("session_shutdown", () => {
		runtimeByPi.delete(pi);
	});
}
