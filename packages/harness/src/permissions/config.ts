import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	matchPattern,
	type PermissionAction,
	type PermissionOutside,
	type PermissionRule,
	type PermissionRules,
} from "./pattern.ts";

export type PermissionMode = "default" | "fullAccess";

export type PermissionSettingsIssueCode =
	| "shape"
	| "action"
	| "numeric-key"
	| "empty-pattern"
	| "self-protection";

export interface PermissionSettingsIssue {
	code: PermissionSettingsIssueCode;
	path: string;
	message: string;
}

export const PERMISSION_SELF_PROTECTION_PATTERNS: readonly string[] = [
	"*permissions.json*",
	"*workspaces.json*",
	"*auth.json*",
	"*trust.json*",
];

/**
 * 权限配置读取：~/.pi/agent/drone/permissions.json（缺省时回退只读旧路径 ~/.pi/agent/permissions.json），
 * 文件规则按工具粒度替换默认；非法内容回退默认配置。
 */
export interface PermissionConfig {
	enabled: boolean;
	autoApproveProjectEdits: boolean;
	outside: PermissionOutside;
	rules: PermissionRules;
}

const ACTIONS: ReadonlySet<string> = new Set(["allow", "ask", "deny"]);

export const DEFAULT_PERMISSION_CONFIG: PermissionConfig = {
	enabled: true,
	autoApproveProjectEdits: true,
	outside: { read: "allow", write: "ask", temporary: "allow" },
	rules: {
		"*": "allow",
		bash: {
			"*": "allow",
			"sudo *": "ask",
			"*review-policy.json*": "ask",
			"*plugin-grants.json*": "ask",
			"git push*": "ask",
			"npm publish*": "ask",
			"pnpm publish*": "ask",
			"Remove-Item *": "ask",
			"remove-item *": "ask",
			"del *": "ask",
			"rmdir *": "ask",
			"rm -rf *": "ask",
			"rm -fr *": "ask",
			"rm -r *": "ask",
			"rm -r -f *": "ask",
			"rm -f -r *": "ask",
			"rm --recursive *": "ask",
			"mkfs*": "ask",
			"dd *": "ask",
			"shred *": "ask",
			"git push --force*": "ask",
			"git push -f*": "ask",
			"git reset --hard*": "ask",
			"git clean -f*": "ask",
			"git clean --force*": "ask",
			"curl * | sh*": "ask",
			"curl * | bash*": "ask",
			"wget * | sh*": "ask",
			"wget * | bash*": "ask",
			"*permissions.json*": "ask",
			"*workspaces.json*": "ask",
			"*auth.json*": "ask",
			"*trust.json*": "ask",
		},
		edit: "ask",
		write: "ask",
	},
};

/** 配置规则与默认值按工具粒度合并：文件里的单工具规则整体替换默认的同名规则；outside 字段级合并 */
export function mergeWithDefaults(config: Partial<PermissionConfig>): PermissionConfig {
	return {
		enabled: config.enabled ?? true,
		autoApproveProjectEdits:
			config.autoApproveProjectEdits ??
			!(config.rules && ("edit" in config.rules || "write" in config.rules)),
		outside: {
			read: config.outside?.read ?? DEFAULT_PERMISSION_CONFIG.outside.read,
			write: config.outside?.write ?? DEFAULT_PERMISSION_CONFIG.outside.write,
			temporary: config.outside?.temporary ?? DEFAULT_PERMISSION_CONFIG.outside.temporary,
		},
		rules: { ...DEFAULT_PERMISSION_CONFIG.rules, ...(config.rules ?? {}) },
	};
}

function isValidRule(rule: unknown): rule is PermissionRule {
	if (typeof rule === "string") return ACTIONS.has(rule);
	if (typeof rule !== "object" || rule === null || Array.isArray(rule)) return false;
	return Object.values(rule).every((v) => typeof v === "string" && ACTIONS.has(v));
}

function parseOutside(raw: unknown): PermissionOutside | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const input = raw as { read?: unknown; write?: unknown; temporary?: unknown };
	const result: Partial<PermissionOutside> = {};
	if (typeof input.read === "string" && ACTIONS.has(input.read)) {
		result.read = input.read as PermissionAction;
	}
	if (typeof input.write === "string" && ACTIONS.has(input.write)) {
		result.write = input.write as PermissionAction;
	}
	if (typeof input.temporary === "string" && ACTIONS.has(input.temporary)) {
		result.temporary = input.temporary as PermissionAction;
	}
	return result.read || result.write || result.temporary ? (result as PermissionOutside) : undefined;
}

export function parseConfig(raw: unknown): Partial<PermissionConfig> {
	if (typeof raw !== "object" || raw === null) return {};
	const input = raw as {
		enabled?: unknown;
		autoApproveProjectEdits?: unknown;
		outside?: unknown;
		rules?: unknown;
	};
	const result: Partial<PermissionConfig> = {};
	if (typeof input.enabled === "boolean") result.enabled = input.enabled;
	if (typeof input.autoApproveProjectEdits === "boolean") {
		result.autoApproveProjectEdits = input.autoApproveProjectEdits;
	}
	result.outside = parseOutside(input.outside);
	if (typeof input.rules === "object" && input.rules !== null && !Array.isArray(input.rules)) {
		const rules: PermissionRules = {};
		for (const [tool, rule] of Object.entries(input.rules)) {
			if (tool === "*") {
				if (typeof rule === "string" && ACTIONS.has(rule)) rules["*"] = rule as PermissionAction;
				continue;
			}
			if (isValidRule(rule)) rules[tool] = rule;
		}
		result.rules = rules;
	}
	return result;
}

export function permissionConfigPath(agentDir: string): string {
	return join(agentDir, "drone", "permissions.json");
}

function resolveReadableConfigPath(agentDir: string): string {
	const current = permissionConfigPath(agentDir);
	if (existsSync(current)) return current;
	const legacy = join(agentDir, "permissions.json");
	return existsSync(legacy) ? legacy : current;
}

export interface SerializedPermissionConfig {
	enabled?: boolean;
	autoApproveProjectEdits: boolean;
	outside: PermissionOutside;
	rules: PermissionRules;
}

export function serializeConfig(
	config: PermissionConfig,
	options?: { enabled?: boolean },
): SerializedPermissionConfig {
	const rules: PermissionRules = {};
	for (const [tool, rule] of Object.entries(config.rules)) {
		if (rule === undefined) continue;
		rules[tool] = typeof rule === "string" ? rule : { ...rule };
	}
	const out: SerializedPermissionConfig = {
		autoApproveProjectEdits: config.autoApproveProjectEdits,
		outside: { read: config.outside.read, write: config.outside.write, temporary: config.outside.temporary },
		rules,
	};
	return options?.enabled === undefined ? out : { enabled: options.enabled, ...out };
}

const NUMERIC_KEY = /^\d+$/;

function actionIssue(path: string, value: unknown): PermissionSettingsIssue {
	return {
		code: "action",
		path,
		message: `${path}: 动作必须是 allow / ask / deny（收到 ${JSON.stringify(value)}）`,
	};
}

function validateRuleEntries(rules: PermissionRules, issues: PermissionSettingsIssue[]): void {
	for (const [tool, rule] of Object.entries(rules)) {
		if (rule === undefined) continue;
		const path = `rules.${tool}`;
		if (tool.trim() === "") {
			issues.push({ code: "empty-pattern", path, message: "工具名不能为空" });
			continue;
		}
		if (NUMERIC_KEY.test(tool))
			issues.push({ code: "numeric-key", path, message: `${path}: 纯数字键会被引擎重排，不能作为工具名` });
		if (typeof rule === "string") {
			if (!ACTIONS.has(rule)) issues.push(actionIssue(path, rule));
			continue;
		}
		if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
			issues.push({ code: "shape", path, message: `${path}: 规则必须是动作或「模式 → 动作」表` });
			continue;
		}
		for (const [pattern, action] of Object.entries(rule)) {
			const patternPath = `${path}.${pattern}`;
			if (pattern.trim() === "")
				issues.push({ code: "empty-pattern", path: patternPath, message: `${path}: 模式不能为空` });
			if (NUMERIC_KEY.test(pattern))
				issues.push({
					code: "numeric-key",
					path: patternPath,
					message: `${patternPath}: 纯数字模式会被引擎重排`,
				});
			if (typeof action !== "string" || !ACTIONS.has(action)) issues.push(actionIssue(patternPath, action));
		}
	}
}

function validateBashSelfProtection(bash: PermissionRules["bash"], issues: PermissionSettingsIssue[]): void {
	if (typeof bash !== "object" || bash === null) {
		issues.push({
			code: "self-protection",
			path: "rules.bash",
			message: "bash 必须是模式表并包含自保护模式（*permissions.json* 等 = ask）",
		});
		return;
	}
	for (const pattern of PERMISSION_SELF_PROTECTION_PATTERNS) {
		const action = bash[pattern];
		if (action === undefined || action === "allow") {
			issues.push({
				code: "self-protection",
				path: `rules.bash.${pattern}`,
				message: `自保护模式 ${pattern} 必须存在且不能为 allow`,
			});
			continue;
		}
		const sample = pattern.replaceAll("*", "x");
		let effective: string | undefined;
		for (const [candidate, candidateAction] of Object.entries(bash)) {
			if (matchPattern(candidate, sample)) effective = candidateAction;
		}
		if (effective === "allow") {
			issues.push({
				code: "self-protection",
				path: `rules.bash.${pattern}`,
				message: `自保护模式 ${pattern} 被其后的 allow 模式覆盖（后命中生效），请把它移到表尾`,
			});
		}
	}
}

export function validateConfig(config: PermissionConfig): PermissionSettingsIssue[] {
	const issues: PermissionSettingsIssue[] = [];
	if (typeof config !== "object" || config === null) {
		return [{ code: "shape", path: "", message: "配置必须是对象" }];
	}
	if (typeof config.autoApproveProjectEdits !== "boolean") {
		issues.push({
			code: "shape",
			path: "autoApproveProjectEdits",
			message: "autoApproveProjectEdits 必须是布尔值",
		});
	}
	const outside = config.outside as Partial<PermissionOutside> | undefined;
	for (const key of ["read", "write", "temporary"] as const) {
		const value = outside?.[key];
		if (typeof value !== "string" || !ACTIONS.has(value)) issues.push(actionIssue(`outside.${key}`, value));
	}
	const rules = config.rules as PermissionRules | undefined;
	if (typeof rules !== "object" || rules === null || Array.isArray(rules)) {
		issues.push({ code: "shape", path: "rules", message: "rules 必须是对象" });
		return issues;
	}
	validateRuleEntries(rules, issues);
	validateBashSelfProtection(rules.bash, issues);
	return issues;
}

/** 读取权限配置；文件不存在或非法时回退默认配置 */
export function loadPermissionConfig(agentDir: string): PermissionConfig {
	const path = resolveReadableConfigPath(agentDir);
	if (!existsSync(path)) return mergeWithDefaults({});
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8"));
		return mergeWithDefaults(parseConfig(raw));
	} catch {
		return mergeWithDefaults({});
	}
}

/** mtime+size 缓存的配置读取：扩展在每次 tool_call 前调用，开关/规则修改即时生效。 */
export function createPermissionConfigLoader(agentDir: string): () => PermissionConfig {
	let cached:
		| { path: string; mtimeMs: number | null; size: number | null; config: PermissionConfig }
		| undefined;
	return () => {
		const path = resolveReadableConfigPath(agentDir);
		let mtimeMs: number | null = null;
		let size: number | null = null;
		try {
			const st = statSync(path);
			mtimeMs = st.mtimeMs;
			size = st.size;
		} catch {
			mtimeMs = null;
			size = null;
		}
		if (cached && cached.path === path && cached.mtimeMs === mtimeMs && cached.size === size)
			return cached.config;
		const config = loadPermissionConfig(agentDir);
		cached = { path, mtimeMs, size, config };
		return config;
	};
}
