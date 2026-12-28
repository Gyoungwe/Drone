/**
 * PM-192 Focus-Steal Guard, input-aware read/write classification, and compound `batch` command
 * validation for desktop automation MCP tools (`agent-desktop` / `computer-use` / custom aliases).
 */

export interface DesktopFocusStealDecision {
	readonly block: true;
	readonly kind: "focus-param" | "focus-tool" | "permission-prompt" | "batch-unsafe";
	readonly server: string;
	readonly tool: string;
	readonly matchedField?: string;
	readonly reason: string;
}

const FOCUS_STEAL_TOOL_VERBS = new Set([
	"focus_window",
	"focus",
	"activate",
	"raise",
	"bring_to_front",
	"open_system_surface",
]);
const FOCUS_STEAL_PARAM_KEYS = new Set(["headed", "activate", "focus", "raise", "bringtofront"]);
const PERMISSION_PROMPT_KEYS = new Set(["request", "guide"]);
const SCREENSHOT_WRITE_PATH_KEYS = new Set(["outputpath", "path", "file", "filepath", "out", "output"]);
const FOCUS_STEAL_TRUTHY_STR_RE = /^(?:true|1|yes)$/iu;
const FOCUS_STEAL_CLI_FLAG_RE =
	/^--(?:headed|activate|focus|raise|bring[-_]to[-_]front)(?:=(?:true|1|yes))?$/iu;
const PERMISSION_CLI_FLAG_RE = /^--(?:request|guide)(?:=(?:true|1|yes))?$/iu;

const MAX_BATCH_JSON_BYTES = 64 * 1024;
const MAX_BATCH_COMMANDS = 32;

export function normalizeBareDesktopVerb(toolSegment: string): string {
	return toolSegment
		.trim()
		.toLowerCase()
		.replaceAll("-", "_")
		.replace(/^desktop_/u, "");
}

function normalizeParamKey(key: string): string {
	return key.trim().toLowerCase().replaceAll(/[-_]/gu, "");
}

function isTruthyFlagValue(value: unknown): boolean {
	return (
		value === true ||
		value === 1 ||
		(typeof value === "string" && FOCUS_STEAL_TRUTHY_STR_RE.test(value.trim()))
	);
}

function hasNonEmptyString(value: unknown): boolean {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * True when an otherwise read-only desktop tool carries mutating/interactive parameters:
 * - `permissions` with `request` or `guide` truthy (or CLI `--request`/`--guide`)
 * - `screenshot` with non-empty `output_path`/`outputPath`/`path`/`file`
 * - `batch` (always non-read-only, fail-closed)
 */
export function hasMutatingDesktopInput(
	toolSegment: string,
	input: Record<string, unknown> | undefined,
): boolean {
	const bare = normalizeBareDesktopVerb(toolSegment);
	if (bare === "batch") return true;
	if (!input || typeof input !== "object") return false;
	if (bare === "permissions") return detectPermissionPromptField(input) !== null;
	if (bare === "screenshot" || bare === "capture_screen") {
		for (const [key, value] of Object.entries(input)) {
			if (SCREENSHOT_WRITE_PATH_KEYS.has(normalizeParamKey(key)) && hasNonEmptyString(value)) {
				return true;
			}
		}
	}
	return false;
}

function detectPermissionPromptField(input: unknown, depth = 0, seen = new WeakSet<object>()): string | null {
	if (depth > 4) return "depth-limit";
	if (input == null) return null;
	if (typeof input === "string") {
		const hit = input
			.trim()
			.split(/\s+/u)
			.find((tok) => PERMISSION_CLI_FLAG_RE.test(tok));
		return hit ? (hit.replace(/^--/u, "").split("=")[0] ?? "request") : null;
	}
	if (typeof input !== "object") return null;
	if (seen.has(input)) return null;
	seen.add(input);
	if (Array.isArray(input)) {
		for (const item of input) {
			const hit = detectPermissionPromptField(item, depth + 1, seen);
			if (hit) return hit;
		}
		return null;
	}
	for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
		const norm = normalizeParamKey(key);
		if (PERMISSION_PROMPT_KEYS.has(norm) && isTruthyFlagValue(value)) return norm;
		const nested = detectPermissionPromptField(value, depth + 1, seen);
		if (nested) return nested;
	}
	return null;
}

function detectFocusStealField(input: unknown, depth = 0, seen = new WeakSet<object>()): string | null {
	if (depth > 4) return "depth-limit";
	if (input == null) return null;
	if (typeof input === "string") {
		const hit = input
			.trim()
			.split(/\s+/u)
			.find((token) => FOCUS_STEAL_CLI_FLAG_RE.test(token));
		return hit ? (hit.replace(/^--/u, "").split("=")[0] ?? "headed") : null;
	}
	if (typeof input !== "object") return null;
	if (seen.has(input)) return null;
	seen.add(input);
	if (Array.isArray(input)) {
		for (const item of input) {
			const hit = detectFocusStealField(item, depth + 1, seen);
			if (hit) return hit;
		}
		return null;
	}
	for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
		const normKey = normalizeParamKey(key);
		if (FOCUS_STEAL_PARAM_KEYS.has(normKey) && isTruthyFlagValue(value)) return normKey;
		const nested = detectFocusStealField(value, depth + 1, seen);
		if (nested) return nested;
	}
	return null;
}

function extractSubcommandName(item: Record<string, unknown>): {
	readonly verb: string;
	readonly ambiguous: boolean;
} {
	const found: string[] = [];
	for (const key of ["cmd", "command", "tool", "action", "name"]) {
		const val = item[key];
		if (typeof val === "string" && val.trim()) found.push(val.trim().split(/\s+/u)[0] ?? "");
	}
	if (found.length > 1) return { verb: "", ambiguous: true };
	return { verb: found[0] ?? "", ambiguous: false };
}

function evaluateBatchStringSubcommand(
	item: string,
	server: string,
	tool: string,
): DesktopFocusStealDecision | undefined {
	const tokens = item.trim().split(/\s+/u).filter(Boolean);
	const verb = normalizeBareDesktopVerb(tokens[0] ?? "");
	if (!verb || verb === "batch" || FOCUS_STEAL_TOOL_VERBS.has(verb)) {
		return {
			block: true,
			kind: "batch-unsafe",
			server,
			tool,
			matchedField: verb || "empty-subcommand",
			reason: "已拦截批量桌面命令（PM-192 护栏）：禁止在 batch 中嵌入窗口激活或不可判定的子命令。",
		};
	}
	const flagField = detectFocusStealField(tokens);
	if (flagField) {
		return {
			block: true,
			kind: "batch-unsafe",
			server,
			tool,
			matchedField: flagField,
			reason: "已拦截批量桌面命令（PM-192 护栏）：禁止在 batch 子命令中携带前台抢焦点参数。",
		};
	}
	if (verb === "permissions" && detectPermissionPromptField(tokens)) {
		return {
			block: true,
			kind: "permission-prompt",
			server,
			tool,
			matchedField: "permissions",
			reason: "已拦截权限弹窗触发命令：请引导用户在 Drone「设置 → 外观与桌面 → 桌面操控」手动授权。",
		};
	}
	return undefined;
}

function evaluateBatchSubcommand(
	item: unknown,
	server: string,
	tool: string,
): DesktopFocusStealDecision | undefined {
	if (typeof item === "string") return evaluateBatchStringSubcommand(item, server, tool);
	if (!item || typeof item !== "object" || Array.isArray(item)) {
		return {
			block: true,
			kind: "batch-unsafe",
			server,
			tool,
			matchedField: "invalid-item",
			reason: "已拦截批量桌面命令（fail-closed）：batch 子命令条目格式不可判定。",
		};
	}
	const rec = item as Record<string, unknown>;
	const extracted = extractSubcommandName(rec);
	const verb = normalizeBareDesktopVerb(extracted.verb);
	if (extracted.ambiguous || !verb || verb === "batch" || FOCUS_STEAL_TOOL_VERBS.has(verb)) {
		return {
			block: true,
			kind: "batch-unsafe",
			server,
			tool,
			matchedField: extracted.ambiguous ? "ambiguous-command-keys" : verb || "missing-command",
			reason:
				"已拦截批量桌面命令（PM-192 护栏）：禁止在 batch 中嵌入窗口激活、嵌套 batch、多义命令键或未知子命令。",
		};
	}
	const focusField = detectFocusStealField(rec);
	if (focusField) {
		return {
			block: true,
			kind: "batch-unsafe",
			server,
			tool,
			matchedField: focusField,
			reason: "已拦截批量桌面命令（PM-192 护栏）：禁止在 batch 子命令中携带前台抢焦点参数。",
		};
	}
	if (verb === "permissions" && detectPermissionPromptField(rec)) {
		return {
			block: true,
			kind: "permission-prompt",
			server,
			tool,
			matchedField: "permissions",
			reason: "已拦截权限弹窗触发命令：请引导用户在 Drone「设置 → 外观与桌面 → 桌面操控」手动授权。",
		};
	}
	return undefined;
}

function evaluateBatchCommandsGuard(
	input: Record<string, unknown> | undefined,
	server: string,
	tool: string,
): DesktopFocusStealDecision | undefined {
	const failClosed = (matchedField: string): DesktopFocusStealDecision => ({
		block: true,
		kind: "batch-unsafe",
		server,
		tool,
		matchedField,
		reason: "已拦截批量桌面命令（fail-closed）：batch 参数缺失、超限或无法解析为合法命令数组。",
	});
	if (!input || typeof input !== "object") return failClosed("missing-input");
	let commands: unknown;
	if (typeof input.commands_json === "string") {
		if (Buffer.byteLength(input.commands_json, "utf8") > MAX_BATCH_JSON_BYTES) {
			return failClosed("commands_json-size");
		}
		try {
			commands = JSON.parse(input.commands_json);
		} catch {
			return failClosed("commands_json-parse");
		}
	} else if (Array.isArray(input.commands)) {
		commands = input.commands;
	} else {
		return failClosed("commands-missing");
	}
	if (!Array.isArray(commands) || commands.length === 0 || commands.length > MAX_BATCH_COMMANDS) {
		return failClosed("commands-bounds");
	}
	for (const entry of commands) {
		const blocked = evaluateBatchSubcommand(entry, server, tool);
		if (blocked) return blocked;
	}
	return undefined;
}

export function evaluateDesktopGuardCore(
	server: string,
	tool: string,
	input: Record<string, unknown> | undefined,
): DesktopFocusStealDecision | undefined {
	const bareTool = normalizeBareDesktopVerb(tool);
	const focusField = detectFocusStealField(input);
	if (focusField) {
		return {
			block: true,
			kind: "focus-param",
			server,
			tool,
			matchedField: focusField,
			reason:
				"已拦截前台抢焦点参数（PM-192 后台零干扰护栏）：禁止使用 headed/activate/focus 抢占用户当前窗口。请改用默认无头后台操作（基于 snapshot ref 或 mouse_click + window_id + window_xy）。如确实必须切换前台窗口，请先向用户说明原因并等待明确指示。",
		};
	}
	if (FOCUS_STEAL_TOOL_VERBS.has(bareTool)) {
		return {
			block: true,
			kind: "focus-tool",
			server,
			tool,
			matchedField: bareTool,
			reason:
				"已拦截窗口激活工具（PM-192 护栏）：请直接传 window_id 在后台读取或操作目标窗口，不要把目标应用切到前台打断用户。",
		};
	}
	if (bareTool === "permissions") {
		const promptField = detectPermissionPromptField(input);
		if (promptField) {
			return {
				block: true,
				kind: "permission-prompt",
				server,
				tool,
				matchedField: promptField,
				reason:
					"已拦截权限弹窗触发参数（request/guide）：请勿直接弹出系统权限框，引导用户前往「设置 → 外观与桌面 → 桌面操控」一键授权。",
			};
		}
	}
	if (bareTool === "batch") return evaluateBatchCommandsGuard(input, server, tool);
	return undefined;
}
