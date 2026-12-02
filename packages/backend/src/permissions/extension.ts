import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { PermissionMode } from "@drone/shared";
import type { ExtensionContext, InlineExtension, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { ToolRiskReview } from "../decisions/tool-risk";
import { createLogger } from "../log";
import { createWorkspacesLoader } from "../project/workspace-store";
import {
	bashAskTitle,
	createPermissionConfigLoader,
	evaluateBashCommand,
	evaluateBashSegment,
	evaluateRules,
	matchTextFor,
	memoryVerdict,
	type PermissionAction,
	suggestPattern,
} from ".";
import { type PermissionAuditEntry, PermissionAuditLog, permissionAuditPath } from "./audit";
import { type BotGuardOptions, guardBotToolCall } from "./bot-guard";
import type { PermissionRequestMeta } from "./gate";
import { irreversibleCommand, irreversibleMessage } from "./irreversible";
import { taskWriteAllowed } from "./task-consent";
import { isRmSegment, isTemporaryPath, rmSegmentExempt } from "./tmp-zone";

const log = createLogger("permission-gate");

/** 观察类路径工具：越界默认放行（outside.read） */
const READ_TOOLS = new Set(["read", "ls", "show_image", "deliver_files"]);
/** 变更类路径工具：越界默认确认（outside.write） */
const WRITE_TOOLS = new Set(["edit", "write"]);
const PATH_TOOLS = new Set([...READ_TOOLS, ...WRITE_TOOLS]);

/** 确认通道：携带 kind/sessionOnly 元数据（PiBackend 桥到 PermissionGate.confirm） */
export type PermissionConfirm = (
	title: string,
	message: string,
	meta?: PermissionRequestMeta,
) => Promise<boolean>;

export interface PermissionGateOptions extends BotGuardOptions {
	/** 会话项目根：路径工具解析后落在全部工作区根之外时，读写分离处置 */
	projectRoot?: string;
	/** 直接确认通道（携带元数据）；缺省回退 ctx.ui.confirm（无元数据） */
	confirm?: PermissionConfirm;
	/** 会话权限模式实时读取（每次 tool_call 调，切换即时生效）；缺省恒 default（与现状行为一致） */
	getMode?: () => PermissionMode;
	/** 本会话关掉项目内编辑自动放行（旧「严格」档的兼容；设置页开关 autoApproveProjectEdits 管全局） */
	manualProjectEdits?: () => boolean;
	/** Host task grant (task-grants.ts): directories the user approved for this session's task. */
	taskWriteRoots?: (sessionId: string | undefined) => readonly string[] | undefined;
	/**
	 * Publish this session's read decision (the same evaluation as a model `read` call, including
	 * any confirmation) for host capabilities that read workspace files on a plugin's behalf.
	 */
	registerReadCheck?: (sessionId: string, check: (path: string) => Promise<boolean>) => () => void;
	/** Extra bot definition folders (the bundled one) whose writes are always asked. */
	botDefinitionDirs?: () => readonly string[];
	/** Decision-model review of allowed side-effect calls; may only turn allow into ask (never in fullAccess). */
	reviewRisk?: ToolRiskReview;
	/** Mode that switches the fixed irreversible-command list off (fullAccess); defaults to getMode. Child gates pass the parent's. */
	irreversibleMode?: () => PermissionMode;
}

/** 按会话权限模式的可变引用（PiBackend 持有 map，随扩展工厂闭包注入求值链） */
export type PermissionModeRef = { current: PermissionMode; manualProjectEdits?: boolean };

/**
 * 门控与链尾复核：同一会话的两个扩展共用一份求值。
 * finalCheck 必须是最后加载的扩展（placeFinalPermissionCheckLast 保证），见下文。
 */
export interface PermissionGateExtensions {
	gate: InlineExtension;
	finalCheck: InlineExtension;
}

const finalChecks = new WeakSet<InlineExtension>();

/**
 * 把复核扩展移到列表末尾（其余顺序不变）。SDK 先加载路径扩展，再按此顺序加载内联扩展，
 * 所以列表末尾即整条 tool_call 链的末尾。
 */
export function placeFinalPermissionCheckLast(factories: InlineExtension[]): InlineExtension[] {
	return [
		...factories.filter((factory) => !finalChecks.has(factory)),
		...factories.filter((factory) => finalChecks.has(factory)),
	];
}

/** 门控求值所依据的文本：有匹配文本的工具只看它；没有的（自定义工具）用户看到的是整份输入 */
function evaluatedText(toolName: string, input: Record<string, unknown>): string {
	return matchTextFor(toolName, input) ?? JSON.stringify(input);
}

/**
 * 内置权限门控扩展：只用 pi 公开扩展 API（tool_call 钩子 + 确认通道）。
 * 求值顺序（设计见 .local/docs/design/phase2/permission-workspace.md、spec permission-tmp-zone）：
 *  ① 全局规则 permissions.json —— deny 直接 block
 *  ②' 系统临时区（os.tmpdir() ∪ /tmp，绝对地理概念，不依赖 projectRoot）：路径工具与
 *      rm 段目标全落临时区时按 outside.temporary 处置（默认 allow：agent 临时工作流免打断；
 *      可覆盖 ask，永不可覆盖 deny；仅改写 allow，不放松显式 ask）
 *  ② 路径边界（多根：projectRoot ∪ workspaces.json roots）—— 界外读放行/界外写确认（读写分离）
 *  ③ 项目记忆 workspaces.json allowed[]（allowAlways 持久化）—— 命中放行（可覆盖 ask，不可覆盖 deny）
 *  ④ ask → confirm（带 kind/sessionOnly 元数据 → 审批栏：只这一次 / 本会话 / 本项目总是）
 * enabled=false 时整体放行（用户换用自己的扩展时关闭本扩展）。
 * mode=fullAccess（spec permission-mode D2/D4）：求值链照跑，default 档下会被 deny/ask
 * 的调用降级为「写审计 + 放行」（项目记忆命中的不记，与 default 档口径一致）；deny 与
 * ask 同样降级——一切放行，含自保护规则（用户明示接受的语义）。
 * 边界检查只覆盖路径工具：bash 无法用路径模式约束（cd 任意跳），符号链接逃逸不在范围。
 */
export function makePermissionGateExtensions(
	agentDir: string,
	options?: PermissionGateOptions,
): PermissionGateExtensions {
	const projectRoot = options?.projectRoot ? resolve(options.projectRoot) : null;
	// 门控放行的调用：SDK 把同一个参数对象依次交给每个 tool_call 处理器、再交给 execute，
	// 后加载的扩展可以就地改写它。记录被放行的那个对象及当时求值的文本，链尾按实际执行的参数复核。
	const approvals = new Map<string, { input: Record<string, unknown>; evaluated: string }>();
	let evaluate:
		| ((
				event: ToolCallEvent,
				ctx: ExtensionContext,
		  ) => Promise<{ block: boolean; reason: string } | undefined>)
		| undefined;
	const gate: InlineExtension = {
		name: "permission-gate",
		factory: (pi) => {
			const loadConfig = createPermissionConfigLoader(agentDir);
			const loadWorkspaces = createWorkspacesLoader(agentDir);
			const audit = new PermissionAuditLog(permissionAuditPath(agentDir));
			const check = async (event: ToolCallEvent, ctx: ExtensionContext) => {
				// Bot definitions: asked in every mode (fullAccess included); the approval record is never writable.
				const bot = await guardBotToolCall(event, ctx, agentDir, projectRoot, options);
				if (bot) return bot === "allowed" ? undefined : bot;
				const config = loadConfig();
				if (!config.enabled) return;
				// fullAccess：一切放行 + 高危留痕（每次 tool_call 实时读，切换即时生效）
				const fullAccess = options?.getMode?.() === "fullAccess";
				const input = (event.input ?? {}) as Record<string, unknown>;
				const matchText = matchTextFor(event.toolName, input);
				// 相对路径 resolve 基准：projectRoot ?? ctx.cwd（皆缺时 tmp 豁免仅绝对路径可判，fail-safe）
				const base: string | undefined = projectRoot ?? ctx.cwd;
				// bash 单次求值同时拿到命中段（弹窗标题定位用）；段豁免钩子（②'）：rm 家族且
				// 全目标在临时区 → outside.temporary（默认 allow 跳过 rm 兜底；deny 永不被覆盖，在钩子内保证）
				const rmExempt = (segment: string): PermissionAction | null =>
					isRmSegment(segment) && rmSegmentExempt(segment, base) ? config.outside.temporary : null;
				const bashResult =
					event.toolName === "bash" && matchText
						? { ...evaluateBashCommand(config.rules, matchText, "ask", rmExempt), command: matchText }
						: null;
				let action: PermissionAction = bashResult
					? bashResult.action
					: evaluateRules(config.rules, event.toolName, matchText);
				// Fixed list (irreversible.ts): asked outside full access whatever the rules or the temp-zone exemption say
				const irreversible =
					bashResult &&
					matchText &&
					action !== "deny" &&
					(options?.irreversibleMode ?? options?.getMode)?.() !== "fullAccess"
						? irreversibleCommand(matchText)
						: undefined;
				if (irreversible) action = "ask";

				if (action === "deny") {
					if (fullAccess) {
						// D2：deny 同样降级为记录 + 放行（含自保护规则）；审计口径 = 规则命中段/文本
						audit.record({
							t: new Date().toISOString(),
							sessionId: ctx.sessionManager?.getSessionId(),
							tool: event.toolName,
							action: "deny",
							text: (bashResult?.segment ?? matchText ?? JSON.stringify(input)).slice(0, 500),
							cwd: ctx.cwd,
						});
						return;
					}
					log.info("tool blocked by rule", event.toolName, { matchText });
					return {
						block: true,
						reason: `Blocked by permission rule (${event.toolName}). The user can change this in permissions.json.`,
					};
				}

				// 路径边界（多根）+ 临时区（②'）：路径工具的匹配文本统一用 resolve 后的绝对路径
				// （记忆键/弹窗标题跨相对绝对写法稳定）
				const isPath = PATH_TOOLS.has(event.toolName);
				let patternText: string | null = matchText;
				let outside = false;
				// 边界类审计来源标注（仅边界改写触发时非空；规则 ask/deny 无此字段）
				let boundary: PermissionAuditEntry["boundary"];
				if (isPath && matchText) {
					// 绝对路径直接用；相对按 base resolve；无 base 无从判定（保持原样，不进任一地理分支）
					const abs = isAbsolute(matchText)
						? /^[A-Za-z]:[\\/]/.test(matchText)
							? resolve(matchText)
							: matchText
						: base !== undefined
							? resolve(base, matchText)
							: null;
					// ②' 临时区优先：绝对地理概念（projectRoot 在临时区内也按 tmp 语义，spec §2 边界澄清）；
					// 沿用守卫——只在 action=allow 时改写（deny ① 已返回，显式 ask 规则不被放松）
					if (abs !== null && isTemporaryPath(abs)) {
						patternText = abs;
						if (action === "allow") {
							action = config.outside.temporary;
							if (action !== "allow") boundary = "temporary";
						}
					} else if (projectRoot && abs !== null) {
						const roots = [projectRoot, ...(loadWorkspaces().projects[projectRoot]?.roots ?? [])];
						const inside = roots.some((root) => {
							const rel = relative(root, abs);
							return !rel.startsWith("..") && !isAbsolute(rel);
						});
						patternText = abs;
						if (!inside) {
							outside = true;
							// 读写分离：界外读默认放行（拦读不换安全只损效率），界外写确认。
							// write/edit 默认已是 ask 时仍标注 boundary，便于 fullAccess 审计区分规则 ask 与越界。
							if (action === "allow") {
								action = READ_TOOLS.has(event.toolName) ? config.outside.read : config.outside.write;
							}
							if (action !== "allow")
								boundary = READ_TOOLS.has(event.toolName) ? "outside-read" : "outside-write";
						}
					}
				}

				if (
					action === "ask" &&
					config.autoApproveProjectEdits &&
					!options?.manualProjectEdits?.() &&
					(options?.getMode?.() as string) !== "strict" &&
					projectRoot &&
					!outside &&
					WRITE_TOOLS.has(event.toolName) &&
					patternText &&
					(!isTemporaryPath(patternText) || config.outside.temporary === "allow") &&
					config.rules[event.toolName] === "ask" &&
					// Windows project roots may use an 8.3 alias; compare both sides canonically.
					(await realpath(projectRoot).then(
						(root) => taskWriteAllowed([root], patternText),
						() => false,
					))
				) {
					audit.record({
						t: new Date().toISOString(),
						sessionId: ctx.sessionManager?.getSessionId(),
						tool: event.toolName,
						action: "ask",
						text: `[automatic-project-edit] ${patternText}`.slice(0, 500),
						cwd: ctx.cwd,
					});
					return;
				}
				const risk =
					action === "allow" && !fullAccess ? await options?.reviewRisk?.(event.toolName, input) : undefined;
				if (action === "allow" && !risk) return;

				// 项目级记忆（allowAlways 持久化，判定见 memoryVerdict）：ask 可被覆盖，deny 已在上面返回；风险复核时
				// 规则放行的 bash 段不算。The fixed list never matches remembered patterns (exact command only)
				const remembered =
					(projectRoot && !irreversible && loadWorkspaces().projects[projectRoot]?.allowed) || [];
				const ruleAllows = (s: string) =>
					!risk && evaluateBashSegment(config.rules, s, "ask", rmExempt) === "allow";
				const verdict = memoryVerdict(event.toolName, patternText, remembered, ruleAllows);
				if (verdict.remembered) return;

				// 「本会话（限该目录）」：宿主颁发的任务目录授权，随任务、会话结束失效。
				// Only replace the default whole-tool write/edit ask with an explicit task directory grant.
				// Pattern-specific asks, denies, commands, credentials and other tools retain their existing gates.
				if (
					action === "ask" &&
					["write", "edit"].includes(event.toolName) &&
					patternText &&
					config.rules[event.toolName] === "ask"
				) {
					// Only the host-issued task grant covers writes; a plugin cannot answer for it.
					const roots = options?.taskWriteRoots?.(ctx.sessionManager?.getSessionId());
					if (await taskWriteAllowed(roots, patternText)) {
						audit.record({
							t: new Date().toISOString(),
							sessionId: ctx.sessionManager?.getSessionId(),
							tool: event.toolName,
							action: "ask",
							text: `[task-directory-consent] ${patternText}`.slice(0, 500),
							cwd: ctx.cwd,
						});
						return;
					}
				}

				// fullAccess：走到这里 = default 档下会弹 confirm 的调用（ask/outside 覆盖），审计后放行。
				// 记忆命中的已提前 return（不记才与 default 档口径一致）；text = 命中段/resolve 后路径
				if (fullAccess) {
					audit.record({
						t: new Date().toISOString(),
						sessionId: ctx.sessionManager?.getSessionId(),
						tool: event.toolName,
						action: "ask",
						text: (bashResult?.segment ?? (isPath ? patternText : matchText) ?? JSON.stringify(input)).slice(
							0,
							500,
						),
						cwd: ctx.cwd,
						...(boundary ? { boundary } : {}),
					});
					return;
				}

				// 标题 = 记忆模式键。bash 用待确认段的键（bashAskTitle；整串前缀如 cd* 入白名单会顺带放行链式命令）
				const bashAsk = bashResult && bashAskTitle(bashResult.command, verdict.pending, bashResult.segment);
				const title = irreversible
					? `bash: ${matchText}`
					: bashAsk
						? `${risk ? "risk-review " : ""}${bashAsk.title}`
						: isPath && patternText
							? suggestPattern(event.toolName, { path: patternText })
							: suggestPattern(event.toolName, input);
				const detail = [
					irreversible && irreversibleMessage(irreversible.kind),
					risk,
					matchText ?? JSON.stringify(input).slice(0, 500),
				]
					.filter(Boolean)
					.join("\n\n");
				const meta = {
					kind: isPath ? ("path" as const) : ("command" as const),
					...(irreversible || bashAsk?.sessionOnly ? { sessionOnly: true } : {}),
				};
				let allowed = false;
				try {
					const confirm = options?.confirm ?? ((t, m) => ctx.ui.confirm(t, m));
					allowed = await confirm(title, detail, meta);
				} catch (err) {
					log.warn("confirm failed, blocking tool call", event.toolName, err);
				}
				if (allowed) return;
				log.info("tool blocked by user", event.toolName, { matchText });
				return {
					block: true,
					reason: `User denied this ${event.toolName} call (${title}). Do not retry the same action; ask the user or find another approach.`,
				};
			};
			evaluate = check;
			pi.on("tool_call", async (event, ctx) => {
				const result = await check(event, ctx);
				if (!result) {
					const input = (event.input ?? {}) as Record<string, unknown>;
					approvals.set(event.toolCallId, { input, evaluated: evaluatedText(event.toolName, input) });
				}
				return result;
			});
			pi.on("session_shutdown", () => approvals.clear());
			let unregisterReadCheck: (() => void) | undefined;
			const readAllowed = async (path: string, ctx: ExtensionContext) =>
				!(
					await check(
						{
							type: "tool_call",
							toolName: "read",
							toolCallId: "host-task-read",
							input: { path },
						} as ToolCallEvent,
						ctx,
					)
				)?.block;
			pi.on("session_start", (_event, ctx) => {
				unregisterReadCheck?.();
				const sessionId = ctx.sessionManager?.getSessionId();
				unregisterReadCheck =
					sessionId && options?.registerReadCheck
						? options.registerReadCheck(sessionId, (path) => readAllowed(path, ctx))
						: undefined;
			});
			pi.on("session_shutdown", () => {
				unregisterReadCheck?.();
				unregisterReadCheck = undefined;
			});
		},
	};
	// 链尾复核：参数未改变时沿用门控的决定（不重复弹窗）；被后续扩展改写时，对即将执行的
	// 参数重跑同一求值（deny/ask/越界/任务目录授权/fullAccess 审计全部适用）。普通调用与
	// ctx.executeTool 的嵌套调用经过同一条 tool_call 链，因此都在这里复核。
	const finalCheck: InlineExtension = {
		name: "permission-final-check",
		factory: (pi) => {
			pi.on("tool_call", async (event, ctx) => {
				const approval = approvals.get(event.toolCallId);
				approvals.delete(event.toolCallId);
				if (!approval || !evaluate)
					return { block: true, reason: `Permission gate did not evaluate this ${event.toolName} call.` };
				if (evaluatedText(event.toolName, approval.input) === approval.evaluated) return;
				log.info("tool arguments changed after approval; re-evaluating", event.toolName);
				return evaluate({ ...event, input: approval.input }, ctx);
			});
		},
	};
	finalChecks.add(finalCheck);
	return { gate, finalCheck };
}
