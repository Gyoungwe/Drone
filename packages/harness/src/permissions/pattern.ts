import { homedir } from "node:os";
import { dirname, posix, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { collectBashCandidates, collectBashSegments } from "./bash-chain.ts";

/**
 * 逐工具权限规则求值 + 模式匹配 + 模式键建议（opencode 风格
 * allow/ask/deny × 通配模式，后命中生效；bash 走命令链最严段）。
 */

export type PermissionAction = "allow" | "ask" | "deny";

/** 单工具规则：直接动作，或「模式 → 动作」表（键序即评估序，后命中生效） */
export type PermissionRule = PermissionAction | Record<string, PermissionAction>;

export interface PermissionRules {
	/** 全局兜底动作（未列出的工具） */
	"*"?: PermissionAction;
	[toolName: string]: PermissionRule | undefined;
}

export interface PermissionOutside {
	/** read/ls/show_image 越界动作（默认 allow，与 bash cat 现状对齐；拦读不换安全只损效率） */
	read: PermissionAction;
	/** edit/write 越界动作（默认 ask） */
	write: PermissionAction;
	/** 路径/删除目标落在系统临时区（os.tmpdir() ∪ /tmp）时的动作（缺省 allow：tmp 易失，
	 * agent 的临时工作流不该被弹窗打断；ask/deny 收紧）。层级：可覆盖 ask，永不可覆盖 deny */
	temporary: PermissionAction;
}

const ACTIONS: ReadonlySet<string> = new Set(["allow", "ask", "deny"]);

/** 通配匹配：* 任意字符序列，? 单字符，其余字面；整串匹配，大小写敏感 */
export function matchPattern(pattern: string, text: string): boolean {
	const regex = pattern
		.split("")
		.map((ch) => {
			if (ch === "*") return ".*";
			if (ch === "?") return ".";
			return ch.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
		})
		.join("");
	return new RegExp(`^${regex}$`).test(text);
}

/** 动作严格度：deny > ask > allow（命令链任一段取最严，危险命令无法藏在链里） */
const ACTION_PRIORITY: Record<PermissionAction, number> = { allow: 0, ask: 1, deny: 2 };

/**
 * 单段求值：默认值 → "*" 全局动作 → 工具动作 → 工具模式表（后命中覆盖）。
 * matchText 为 null（自定义工具无结构化匹配文本）时只吃工具名级动作与全局兜底。
 */
function evaluateSingle(
	rules: PermissionRules,
	toolName: string,
	matchText: string | null,
	fallback: PermissionAction,
): PermissionAction {
	let action = fallback;
	const globalRule = rules["*"];
	if (globalRule && ACTIONS.has(globalRule)) {
		action = globalRule;
	}
	const toolRule = rules[toolName];
	if (!toolRule) return action;
	if (ACTIONS.has(toolRule as string)) {
		return toolRule as PermissionAction;
	}
	if (typeof toolRule === "object" && matchText !== null) {
		for (const [pattern, patternAction] of Object.entries(toolRule)) {
			if (ACTIONS.has(patternAction) && matchPattern(pattern, matchText)) {
				action = patternAction;
			}
		}
	}
	return action;
}

/**
 * bash 命令链求值：所有候选（见 collectBashCandidates）分别求值，动作取最严
 * （deny > ask > allow）——`cd x && ls && rm -rf y`、`echo $(rm -rf y)` 均无法绕过。
 * segment 返回命中最终动作的候选（供弹窗标题定位危险命令；无分隔符时即整串）。
 * segmentOverride（可选）：候选求值后的段动作改写钩子（临时区豁免用，spec §5.4）——返回
 * 非 null 且该候选原动作非 deny 时改写为该值（temporary 分区动作层级高于 ask、低于 deny，
 * deny 永不被覆盖；override=deny 则收紧）。无钩子调用行为逐字节不变；有钩子时平级段
 * 追踪改为后命中生效（豁免后残留的等严段定位到真实危险段，如整串与段同为 ask 时取段）。
 */
export function evaluateBashCommand(
	rules: PermissionRules,
	command: string,
	fallback: PermissionAction = "ask",
	segmentOverride?: (segment: string) => PermissionAction | null,
): { action: PermissionAction; segment: string } {
	// 从最松（allow）起步，候选结果各自已含 fallback，取最严者
	let action: PermissionAction = "allow";
	let segment = command;
	for (const candidate of collectBashCandidates(command)) {
		const a = evaluateBashSegment(rules, candidate, fallback, segmentOverride);
		const priority = ACTION_PRIORITY[a];
		if (priority > ACTION_PRIORITY[action] || (segmentOverride && priority === ACTION_PRIORITY[action])) {
			action = a;
			segment = candidate;
		}
	}
	return { action, segment };
}

/** bash 单个候选求值（不切链）+ 段改写钩子；deny 地板：改写只体现 temporary 分区动作，原 deny 永不被覆盖 */
export function evaluateBashSegment(
	rules: PermissionRules,
	segment: string,
	fallback: PermissionAction = "ask",
	segmentOverride?: (segment: string) => PermissionAction | null,
): PermissionAction {
	const action = evaluateSingle(rules, "bash", segment, fallback);
	const override = segmentOverride?.(segment) ?? null;
	return override !== null && action !== "deny" ? override : action;
}

/** 单段求值（不切命令链）：设置页试算逐段展示用；语义与 evaluateSingle 完全一致 */
export function evaluateSegment(
	rules: PermissionRules,
	toolName: string,
	matchText: string | null,
	fallback: PermissionAction = "ask",
): PermissionAction {
	return evaluateSingle(rules, toolName, matchText, fallback);
}

/**
 * 规则求值：bash 走命令链切段（evaluateBashCommand），其余工具单段求值。
 */
export function evaluateRules(
	rules: PermissionRules,
	toolName: string,
	matchText: string | null,
	fallback: PermissionAction = "ask",
): PermissionAction {
	if (toolName === "bash" && matchText !== null) {
		return evaluateBashCommand(rules, matchText, fallback).action;
	}
	return evaluateSingle(rules, toolName, matchText, fallback);
}

/** 从 tool_call 输入提取匹配文本；无法提取（自定义工具）返回 null */
export function matchTextFor(toolName: string, input: Record<string, unknown>): string | null {
	const value = (() => {
		switch (toolName) {
			case "bash":
				return input.command;
			case "read":
			case "edit":
			case "write":
			case "ls":
				return input.path;
			case "show_image": {
				// 多路径参数取首个做边界抽查（数组整体逃逸是已知边角）
				const paths = input.paths;
				return Array.isArray(paths) ? paths[0] : input.path;
			}
			case "grep":
			case "find":
				return input.pattern;
			default:
				return undefined;
		}
	})();
	return typeof value === "string" && value.length > 0 ? value : null;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const WINDOWS_SHELL_DRIVE = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i;

/** Git Bash / MSYS / Cygwin / WSL 的盘符路径（`/c/x`、`/mnt/c/x`）→ `C:\x`，照 Pi 在 Windows 上的规整。 */
function windowsShellPath(path: string): string {
	if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return path;
	const match = WINDOWS_SHELL_DRIVE.exec(path);
	if (!match) return path;
	const [, drive = "", rest = ""] = match;
	return `${drive.toUpperCase()}:\\${rest.replaceAll("/", "\\")}`;
}

/**
 * 路径工具实际落盘的位置：照 Pi 文件工具的 resolveToCwd 规整（特殊空格、开头的 `@`、Windows 上的
 * `/c/x` 盘符写法、`~`、file:// 网址），再整体 resolve（收掉 `..`），免得 `~/x`、`@../x`、`/a/b/../x`
 * 按字面判在项目内或命中记住的目录键、实际却写到别处（T727 评审、复审）。
 * 相对路径没有基准时返回 null。非法 file:// 网址照 Pi 抛错（闸门报错即拦下）。
 */
export function toolTargetPath(raw: string, base: string | undefined): string | null {
	const windows = process.platform === "win32";
	const paths = windows ? win32 : posix;
	let path = raw.replaceAll(UNICODE_SPACES, " ");
	if (path.startsWith("@")) path = path.slice(1);
	if (windows) path = windowsShellPath(path);
	if (path === "~") path = homedir();
	else if (path.startsWith("~/") || (windows && path.startsWith("~\\")))
		path = paths.join(homedir(), path.slice(2));
	if (path.startsWith("file://")) path = fileURLToPath(path);
	if (paths.isAbsolute(path)) return paths.resolve(path);
	return base === undefined ? null : paths.resolve(base, path);
}

/** 目录粒度过宽的守卫：/、home、home 祖先下的直接子文件用精确路径，不做目录模式 */
function tooBroadDir(dir: string, home: string): boolean {
	return dir === "/" || dir === home || home.startsWith(dir + sep) || dir === dirname(home);
}

/**
 * 路径工具的 allowAlways 模式键：父目录前缀（`edit: /dir/*`）。
 * 精确文件粒度太细——换一个文件又弹；目录粒度在用户点过「总是允许」后是合理授权面。
 * 过宽目录（/、home、home 祖先）退回精确路径，绝不因记忆键放大到整个家目录。
 */
function pathToolPattern(toolName: string, path: string, home: string): string {
	const dir = dirname(path);
	if (tooBroadDir(dir, home)) return `${toolName}: ${path}`;
	// Keep the separator style supplied by the path. Windows' `dirname()`
	// preserves POSIX-looking paths as `/x/y`, while `sep` is always `\\`;
	// concatenating the latter produced mixed `/x/y\\*` patterns that could
	// neither be displayed nor matched consistently.
	const slash = path.lastIndexOf("/"),
		backslash = path.lastIndexOf("\\");
	const separator = slash > backslash ? "/" : "\\";
	return `${toolName}: ${dir}${separator}*`;
}

/** matchText 是文件路径的工具（路径目录化记忆；与 permission-extension 的边界检查工具集对应） */
const PATH_PATTERN_TOOLS = new Set(["read", "edit", "write", "ls", "show_image"]);

/**
 * ask 弹窗的模式键（PermissionGate 会话内记忆 + workspaces.json 项目级持久化）。
 * bash 取前两 token（第二 token 须为子命令形态如 `git push` 或 flag 形态如 `rm -rf`），
 * flag 规整让 allowAlways 粒度是「rm -rf*」而非「rm*」；路径工具用父目录前缀（pathToolPattern）。
 */
export function suggestPattern(toolName: string, input: Record<string, unknown>): string {
	const matchText = matchTextFor(toolName, input);
	if (toolName === "bash" && matchText) {
		const tokens = matchText.trim().split(/\s+/);
		const first = tokens[0] ?? "";
		const second = tokens[1] ?? "";
		if (first && /^(?:[a-zA-Z][a-zA-Z0-9-]*|-[a-zA-Z][a-zA-Z0-9-]*)$/.test(second)) {
			return `bash: ${first} ${second}*`;
		}
		return `bash: ${first}*`;
	}
	if (matchText) {
		if (PATH_PATTERN_TOOLS.has(toolName)) {
			return pathToolPattern(toolName, matchText, homedir());
		}
		return `${toolName}: ${matchText}`;
	}
	return toolName;
}

/** 单条记忆键 vs 单段文本（不切链）；键格式同 suggestPattern，无文本部分 = 工具名级记忆 */
function patternMatchesText(pattern: string, toolName: string, text: string | null): boolean {
	const idx = pattern.indexOf(": ");
	const pTool = idx > 0 ? pattern.slice(0, idx) : pattern;
	const pText = idx > 0 ? pattern.slice(idx + 2) : null;
	if (pTool !== toolName) return false;
	if (pText === null) return true;
	return text !== null && matchPattern(pText, text);
}

/**
 * 项目级记忆匹配（workspaces.json 的 allowed[] 模式键 vs 本次工具调用）。
 * 键格式同 suggestPattern："bash: git push*" / "write: /dir/*" / "my_tool"（无匹配文本）。
 * bash 逐段：每个会执行的段（collectBashSegments）都须命中这一条键，切不开不算命中
 * （`npm test && rm x` 不命中 `bash: npm test*`）。与规则、其他记忆的组合判定见 bashMemoryVerdict。
 */
export function patternMatchesToolCall(pattern: string, toolName: string, matchText: string | null): boolean {
	if (toolName !== "bash" || matchText === null) return patternMatchesText(pattern, toolName, matchText);
	const segments = collectBashSegments(matchText);
	return segments?.every((segment) => patternMatchesText(pattern, "bash", segment)) === true;
}

/**
 * 项目记忆判定（allowed = workspaces.json 的模式键）。非 bash：任一键命中（patternMatchesToolCall）。
 * bash 逐段：每个会执行的段都须被规则放行（ruleAllows）或命中某条记忆，且至少一段靠记忆命中
 * （询问只来自整串规则时，记忆不顶替）。pending = 仍需确认的 bash 段，切不开为 null（整条询问）。
 */
export function memoryVerdict(
	toolName: string,
	text: string | null,
	allowed: readonly string[],
	ruleAllows: (segment: string) => boolean,
): { remembered: boolean; pending: string[] | null } {
	if (toolName !== "bash" || text === null) {
		return {
			remembered: allowed.some((pattern) => patternMatchesToolCall(pattern, toolName, text)),
			pending: null,
		};
	}
	const segments = collectBashSegments(text);
	if (segments === null) return { remembered: false, pending: null };
	const byMemory = (segment: string) =>
		allowed.some((pattern) => patternMatchesText(pattern, "bash", segment));
	const pending = segments.filter((segment) => !ruleAllows(segment) && !byMemory(segment));
	return { remembered: pending.length === 0 && segments.some(byMemory), pending };
}

/**
 * bash 询问标题（= 会话「总是允许」与项目记忆的键）：待确认段只对应一个模式键时用它；
 * 多个键或切不开时用整条命令且只在本会话记住，免得一个键顺带放行链里其余的段。
 * 没有待确认段（询问来自整串规则）时沿用命中段的模式键。
 */
export function bashAskTitle(
	command: string,
	pending: readonly string[] | null,
	segment: string,
): { title: string; sessionOnly: boolean } {
	const keys = new Set((pending ?? []).map((text) => suggestPattern("bash", { command: text })));
	if (pending === null || keys.size > 1) return { title: `bash: ${command}`, sessionOnly: true };
	const [key] = keys;
	return { title: key ?? suggestPattern("bash", { command: segment }), sessionOnly: false };
}
