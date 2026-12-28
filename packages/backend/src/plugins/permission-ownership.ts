import type {
	PluginLocalizedText,
	PluginPermissionBucket,
	PluginPermissionRuleDto,
	PluginsClearPermissionsResult,
	PluginsListPermissionsResult,
	PluginsRevokePermissionResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	PERMISSION_SELF_PROTECTION_PATTERNS,
	type PermissionConfig,
	type PermissionRules,
} from "@gyoungwe/drone-contracts/permissions";
import { NshHostError } from "../nsh-host/types";
import { readPermissionSettings, writePermissionSettings } from "../permissions/settings";
import { type InstalledPluginRecord, PluginRegistryStore } from "./registry";

const SYSTEM_PROTECTED_PATTERNS = new Set([
	...PERMISSION_SELF_PROTECTION_PATTERNS,
	"*plugin-grants.json*",
	"*review-policy.json*",
]);

interface ClassifiedRule {
	readonly dto: PluginPermissionRuleDto;
	readonly tool: string;
	readonly pattern: string | null;
}

const makeRuleId = (tool: string, pattern: string | null) =>
	pattern === null ? `perm:${tool}` : `perm:${tool}:${pattern}`;
const mcpPrefix = (serverId: string) => `mcp__${serverId.replaceAll("-", "_")}__`;

const SYSTEM_PROTECTED_SUBSTRINGS = [...SYSTEM_PROTECTED_PATTERNS].map((p) =>
	p.replaceAll("*", "").toLowerCase(),
);

function isSystemProtected(tool: string, pattern: string | null, action: string): boolean {
	if (pattern) {
		if (SYSTEM_PROTECTED_PATTERNS.has(pattern)) return true;
		const lower = pattern.toLowerCase();
		for (const sub of SYSTEM_PROTECTED_SUBSTRINGS) {
			if (sub && lower.includes(sub)) return true;
		}
	}
	return action === "deny" && (tool === "*" || pattern === "*");
}

function escapeRegExp(s: string): string {
	return s.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function matchesScriptToken(pattern: string, token: string): boolean {
	if (token.endsWith("/")) return pattern.includes(token);
	const re = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(token)}(?:$|[^A-Za-z0-9_-])`, "u");
	return re.test(pattern);
}

function pluginScriptTokens(record: InstalledPluginRecord): readonly string[] {
	return [
		`plugins/${record.installId}/`,
		`plugin:${record.installId}`,
		...record.manifest.skills.map((s) => `plugin-skill:${record.installId}:${s.id}`),
	];
}

function collectSignals(record: InstalledPluginRecord, all: readonly InstalledPluginRecord[]) {
	const owners = new Map<string, Set<string>>();
	for (const p of all) {
		for (const s of p.manifest.mcpServers) {
			const prefix = mcpPrefix(s.id);
			const set = owners.get(prefix) ?? new Set<string>();
			set.add(p.installId);
			owners.set(prefix, set);
		}
	}
	const exclusiveMcp: string[] = [];
	const sharedMcp: string[] = [];
	for (const s of record.manifest.mcpServers) {
		const prefix = mcpPrefix(s.id);
		((owners.get(prefix)?.size ?? 0) > 1 ? sharedMcp : exclusiveMcp).push(prefix);
	}
	const scriptTokens = pluginScriptTokens(record);
	const otherScriptTokens = all
		.filter((p) => p.installId !== record.installId)
		.flatMap((p) => pluginScriptTokens(p));
	return { exclusiveMcp, sharedMcp, scriptTokens, otherScriptTokens };
}

function classifyEntry(
	tool: string,
	pattern: string | null,
	action: string,
	signals: ReturnType<typeof collectSignals>,
	isUserDefined: boolean,
): { readonly bucket: PluginPermissionBucket; readonly relevant: boolean; readonly revocable: boolean } {
	if (isSystemProtected(tool, pattern, action)) return { bucket: "system", relevant: true, revocable: false };
	if (tool === "*" || tool === "mcp__*" || (pattern === "*" && tool === "bash")) {
		return { bucket: "shared", relevant: true, revocable: false };
	}
	if (signals.sharedMcp.some((p) => tool.startsWith(p)))
		return { bucket: "shared", relevant: true, revocable: false };
	const ownMcp = signals.exclusiveMcp.some((p) => tool.startsWith(p));
	const ownScript =
		tool === "bash" && Boolean(pattern && signals.scriptTokens.some((t) => matchesScriptToken(pattern, t)));
	if (ownMcp || ownScript) {
		const mentionsOther =
			ownScript && Boolean(pattern && signals.otherScriptTokens.some((t) => matchesScriptToken(pattern, t)));
		const isExclusiveAllow = action === "allow" && isUserDefined && !mentionsOther;
		return { bucket: isExclusiveAllow ? "exclusive" : "shared", relevant: true, revocable: isExclusiveAllow };
	}
	return { bucket: "shared", relevant: false, revocable: false };
}

function buildLabel(
	bucket: PluginPermissionBucket,
	tool: string,
	pattern: string | null,
): PluginLocalizedText {
	const target = pattern ? `${tool} (${pattern})` : tool;
	if (bucket === "system") return [`系统保护 · ${target}`, `System protected · ${target}`];
	if (bucket === "exclusive") return [`本包独占 · ${target}`, `Plugin exclusive · ${target}`];
	return [`共享规则 · ${target}`, `Shared rule · ${target}`];
}

function parseUserRules(raw: string | null): PermissionRules {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as Partial<PermissionConfig>;
		return parsed?.rules && typeof parsed.rules === "object" ? parsed.rules : {};
	} catch {
		return {};
	}
}

function isUserRule(userRules: PermissionRules, tool: string, pattern: string | null): boolean {
	const entry = userRules[tool];
	if (entry === undefined) return false;
	return pattern === null
		? typeof entry === "string"
		: typeof entry === "object" && entry !== null && Object.hasOwn(entry, pattern);
}

function resolvePlugin(
	agentDir: string,
	query: { readonly installId?: string; readonly pluginKey?: string },
) {
	const reg = new PluginRegistryStore(agentDir).read();
	const record = query.installId
		? reg.plugins.find((p) => p.installId === query.installId)
		: query.pluginKey
			? reg.plugins.find((p) => p.pluginKey === query.pluginKey)
			: undefined;
	return { record, all: reg.plugins };
}

function classifyAllRules(
	agentDir: string,
	record: InstalledPluginRecord | undefined,
	all: readonly InstalledPluginRecord[],
) {
	const snapshot = readPermissionSettings(agentDir);
	const userRules = parseUserRules(snapshot.raw);
	const signals = record
		? collectSignals(record, all)
		: { exclusiveMcp: [], sharedMcp: [], scriptTokens: [], otherScriptTokens: [] };
	const classified: ClassifiedRule[] = [];

	const push = (tool: string, pattern: string | null, action: string) => {
		const res = classifyEntry(tool, pattern, action, signals, isUserRule(userRules, tool, pattern));
		if (!res.relevant) return;
		classified.push({
			tool,
			pattern,
			dto: {
				ruleId: makeRuleId(tool, pattern),
				label: buildLabel(res.bucket, tool, pattern),
				scope: res.bucket,
				action,
				subject: pattern ? `${tool}:${pattern}` : tool,
				source: res.bucket === "system" ? "system_protected" : "permissions.json",
				revocable: res.revocable,
			},
		});
	};

	for (const [tool, rule] of Object.entries(snapshot.effective.rules)) {
		if (typeof rule === "string") push(tool, null, rule);
		else if (rule && typeof rule === "object") {
			for (const [pattern, action] of Object.entries(rule)) push(tool, pattern, action);
		}
	}
	const order: Record<PluginPermissionBucket, number> = { exclusive: 0, shared: 1, system: 2 };
	classified.sort(
		(a, b) => order[a.dto.scope] - order[b.dto.scope] || a.dto.ruleId.localeCompare(b.dto.ruleId),
	);
	return { mtimeMs: snapshot.mtimeMs ?? 0, rules: classified, snapshot };
}

function removeRules(base: PermissionConfig, targets: readonly ClassifiedRule[]): PermissionConfig {
	const nextRules: Record<string, PermissionRules[string]> = {};
	for (const [tool, rule] of Object.entries(base.rules)) {
		nextRules[tool] = typeof rule === "string" ? rule : { ...rule };
	}
	for (const t of targets) {
		const cur = nextRules[t.tool];
		if (t.pattern === null) delete nextRules[t.tool];
		else if (cur && typeof cur === "object") {
			const updated = { ...cur };
			delete updated[t.pattern];
			if (Object.keys(updated).length > 0) nextRules[t.tool] = updated;
			else delete nextRules[t.tool];
		}
	}
	return { ...base, rules: nextRules as PermissionRules };
}

function persistWithoutForce(
	agentDir: string,
	settings: PermissionConfig,
	expectedMtimeMs: number | null,
): number {
	const res = writePermissionSettings(agentDir, { settings, expectedMtimeMs, force: false });
	if (!res.ok) {
		if (res.reason === "conflict")
			throw new NshHostError("CONFLICT", "permissions.json modified concurrently");
		throw new NshHostError("WRITE_FAILED", "Failed to persist updated permissions.json");
	}
	return res.snapshot.mtimeMs ?? 0;
}

export function listPluginPermissions(
	agentDir: string,
	query: { readonly installId?: string; readonly pluginKey?: string },
): PluginsListPermissionsResult {
	const { record, all } = resolvePlugin(agentDir, query);
	const { mtimeMs, rules } = classifyAllRules(agentDir, record, all);
	return { mtimeMs, rules: rules.map((r) => r.dto) };
}

export function revokePluginPermission(
	agentDir: string,
	input: { readonly installId: string; readonly ruleId: string; readonly expectedMtimeMs: number },
): PluginsRevokePermissionResult {
	const { record, all } = resolvePlugin(agentDir, { installId: input.installId });
	if (!record) throw new NshHostError("NOT_FOUND", `Installed plugin not found: ${input.installId}`);
	const { mtimeMs, rules, snapshot } = classifyAllRules(agentDir, record, all);
	if (snapshot.parseError) {
		throw new NshHostError("CORRUPT_PERMISSIONS", "permissions.json is malformed; refusing to overwrite");
	}
	if (mtimeMs !== input.expectedMtimeMs) {
		throw new NshHostError(
			"CONFLICT",
			`permissions.json changed on disk (expected ${input.expectedMtimeMs}, got ${mtimeMs})`,
		);
	}
	const target = rules.find((r) => r.dto.ruleId === input.ruleId);
	if (!target) throw new NshHostError("NOT_FOUND", `Permission rule not found: ${input.ruleId}`);
	if (target.dto.scope !== "exclusive" || !target.dto.revocable) {
		throw new NshHostError("FORBIDDEN", `Only exclusive plugin rules can be revoked: ${input.ruleId}`);
	}
	const nextMtime = persistWithoutForce(
		agentDir,
		removeRules(snapshot.effective as PermissionConfig, [target]),
		snapshot.mtimeMs,
	);
	return { ok: true, ruleId: input.ruleId, mtimeMs: nextMtime };
}

export function clearPluginPermissions(
	agentDir: string,
	input: { readonly installId: string; readonly expectedMtimeMs: number },
): PluginsClearPermissionsResult {
	const { record, all } = resolvePlugin(agentDir, { installId: input.installId });
	if (!record) throw new NshHostError("NOT_FOUND", `Installed plugin not found: ${input.installId}`);
	const { mtimeMs, rules, snapshot } = classifyAllRules(agentDir, record, all);
	if (snapshot.parseError) {
		throw new NshHostError("CORRUPT_PERMISSIONS", "permissions.json is malformed; refusing to overwrite");
	}
	if (mtimeMs !== input.expectedMtimeMs) {
		throw new NshHostError(
			"CONFLICT",
			`permissions.json changed on disk (expected ${input.expectedMtimeMs}, got ${mtimeMs})`,
		);
	}
	const exclusive = rules.filter((r) => r.dto.scope === "exclusive" && r.dto.revocable);
	if (exclusive.length === 0) return { ok: true, clearedCount: 0, mtimeMs };
	const nextMtime = persistWithoutForce(
		agentDir,
		removeRules(snapshot.effective as PermissionConfig, exclusive),
		snapshot.mtimeMs,
	);
	return { ok: true, clearedCount: exclusive.length, mtimeMs: nextMtime };
}
