import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { record } from "../prompt/branch.ts";
import { EXPANDED_ENTRY } from "../router/expand.ts";

export const PLAN_WAIVER_ENTRY = "drone:plan-waiver/v1" as const;
export const PLAN_GATE_FOOTER = "[未冻结计划（探索性）]" as const;

const CLUSTER_SUBMIT_RE = /^(?:slurm|hpc|pbs|sge|lsf|cluster|job)_(?:submit|run|dispatch|launch|exec)/u;
const PLAN_OPTION = "先出研究计划";
const EXPLORATORY_OPTION = "直接探索性跑（本会话不再问）";

const NEGATED_ZH_RE =
	/(?:不|不要|禁止|严禁|切勿|无需|不得|免于)\s*(?:修改|写入|编辑|生成|创建|落盘|删除|改动|变更|覆盖|执行|运行|计算|重计算)/gu;

const NEGATED_EN_RE =
	/\b(?:without|no|never|do\s+not|don't)\s+(?:modify(?:ing)?|edit(?:ing)?|writ(?:e|ing)|creat(?:e|ing)|delet(?:e|ing)|mutat(?:e|ing)|chang(?:e|ing)|run(?:ning)?|execut(?:e|ing)|comput(?:e|ing))\b/giu;

const HEAVY_OR_WRITE_TASK_RE =
	/(?<![A-Za-z])(?:run(?:ning)?|exec(?:ut(?:e|ing|ion))?|comput(?:e|ing|ation)|fit(?:ting)?|model(?:ing|ling)?|train(?:ing)?|simul(?:at(?:e|ing|ion))|cluster(?:ing)?|integrat(?:e|ing|ion)|normaliz(?:e|ing|ation)|align(?:ing|ment)?|assembl(?:e|ing|y)|call\s+variants|quantif(?:y|ying|ication)|differential\s+expression|deseq2|edger|limma|seurat|scanpy|scvi|harmony|umap|tsne|pca|gsea|enrichment|regression|anova|cox|survival|pipeline|workflow|snakemake|nextflow|slurm|hpc|sbatch|submit(?:ting)?|benchmark(?:ing)?|preprocess(?:ing)?|filter(?:ing)?|imput(?:e|ing|ation)|infer(?:ence|ring)?|predict(?:ing|ion)?|rscript|python3?|rewrite|modify(?:ing)?|edit(?:ing)?|writ(?:e|ing)|creat(?:e|ing)|generat(?:e|ing)|sav(?:e|ing)|export(?:ing)?|plot(?:ting)?|draw(?:ing)?|render(?:ing)?|install(?:ing)?|migrat(?:e|ing)|refactor(?:ing)?|delet(?:e|ing)|remov(?:e|ing)|analy[sz](?:e|ing)\s+(?:data|cohort|samples?|counts?|expression|reads?|genes?))(?![A-Za-z])|重计算|计算|运行|执行|差异表达|差异分析|差异基因|统计拟合|统计分析|统计检验|拟合|回归|建模|模型|训练|推理|预测|聚类|整合|归一化|标准化|降维|批次校正|预处理|清洗|比对|组装|定量|富集分析|生存分析|单细胞分析|转录组分析|基因组分析|做分析|跑分析|分析一下|分析这批|分析脚本|管线|脚本|跑一遍|重跑|跑个|跑一下|提交作业|提交|写入|写回|修改|改动|编辑|更新|覆盖|重写|生成|创建|落盘|保存|输出|导出|绘图|画图|出图|渲染|安装|删除|迁移|重构/iu;

const READ_ONLY_INSPECTION_RE =
	/(?<![A-Za-z])(?:read[- ]?only|inspect(?:ion|ing)?|inventory|audit(?:ing)?|check(?:ing)?|verif(?:y|ying)|list(?:ing)?|read(?:ing)?|brows(?:e|ing)|scan(?:ning)?|summariz(?:e|ing|ation)|overview|metadata|schema|probe|status|preview|count(?:ing)?|explore\s+files?)(?![A-Za-z])|只读|盘点|核查|检查|排查|查看|读取|列举|列出|浏览|摘要|归纳|总结|探查|元数据|目录结构|状态检查|统计条目/iu;

const FORBIDDEN_EXEC_FIELDS = new Set([
	"command",
	"cmd",
	"script",
	"scripts",
	"code",
	"bash",
	"shell",
	"exec",
	"args",
	"argv",
	"playbook",
	"required_tools",
	"requiredtools",
	"outputpath",
	"outdir",
]);

const SKIP_TEXT_KEYS = new Set([
	"bot",
	"botid",
	"agent",
	"targetbot",
	"ephemeralrole",
	"mode",
	"access",
	"readonly",
	"waitmode",
	"waitms",
	"sessionid",
	"runid",
	"dispatchid",
	"attemptid",
	"planid",
	"ticketid",
	"cwd",
	"continue",
	"resumesessionfile",
	"review_files",
]);

const BATCH_ARRAY_KEYS = [
	"tasks",
	"steps",
	"subtasks",
	"jobs",
	"items",
	"chain",
	"dispatches",
	"calls",
] as const;
const MAX_TASK_TEXT_CHARS = 32_768;
const MAX_SCAN_DEPTH = 6;

function hasNonEmptyValue(value: unknown): boolean {
	if (typeof value === "string") return value.trim().length > 0;
	if (Array.isArray(value)) return value.length > 0;
	if (value && typeof value === "object") return Object.keys(value).length > 0;
	return value !== undefined && value !== null && value !== false;
}

function hasForbiddenExecField(rec: Record<string, unknown>, depth = 0): boolean {
	if (depth > MAX_SCAN_DEPTH) return true;
	for (const [key, value] of Object.entries(rec)) {
		if (FORBIDDEN_EXEC_FIELDS.has(key.toLowerCase()) && hasNonEmptyValue(value)) return true;
		if (value && typeof value === "object" && !Array.isArray(value)) {
			if (hasForbiddenExecField(value as Record<string, unknown>, depth + 1)) return true;
		} else if (Array.isArray(value)) {
			for (const item of value) {
				if (item && typeof item === "object" && !Array.isArray(item)) {
					if (hasForbiddenExecField(item as Record<string, unknown>, depth + 1)) return true;
				}
			}
		}
	}
	return false;
}

function collectDispatchStrings(
	value: unknown,
	out: string[],
	state: { chars: number },
	depth: number,
): boolean {
	if (depth > MAX_SCAN_DEPTH || state.chars > MAX_TASK_TEXT_CHARS) return false;
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed) {
			state.chars += trimmed.length;
			if (state.chars > MAX_TASK_TEXT_CHARS) return false;
			out.push(trimmed);
		}
		return true;
	}
	if (Array.isArray(value)) {
		return value.every((item) => collectDispatchStrings(item, out, state, depth + 1));
	}
	if (value && typeof value === "object") {
		for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
			if (SKIP_TEXT_KEYS.has(key.toLowerCase())) continue;
			if (!collectDispatchStrings(child, out, state, depth + 1)) return false;
		}
	}
	return true;
}

function resolveTargetBotId(rec: Record<string, unknown>): string | undefined {
	for (const candidate of [rec.bot, rec.botId, rec.agent, rec.targetBot, rec.ephemeralRole]) {
		if (typeof candidate === "string" && candidate.trim()) return candidate.trim().toLowerCase();
		if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
			const id = (candidate as Record<string, unknown>).id;
			if (typeof id === "string" && id.trim()) return id.trim().toLowerCase();
		}
	}
	return undefined;
}

/** Fail-closed exemption: only explicitly read-only inspection/inventory tasks with zero heavy/write verbs or exec fields skip the gate. */
function isExplicitReadOnlyAnalysisTask(rec: Record<string, unknown>): boolean {
	if (hasForbiddenExecField(rec)) return false;
	const parts: string[] = [];
	if (!collectDispatchStrings(rec, parts, { chars: 0 }, 0)) return false;
	const text = parts.join(" ").trim();
	if (!text) return false;
	const stripped = text.replaceAll(NEGATED_ZH_RE, " ").replaceAll(NEGATED_EN_RE, " ");
	if (HEAVY_OR_WRITE_TASK_RE.test(stripped)) return false;
	return READ_ONLY_INSPECTION_RE.test(stripped);
}

function isHeavyAnalysisDispatch(rec: Record<string, unknown>, inheritedTarget?: string, depth = 0): boolean {
	if (depth > MAX_SCAN_DEPTH) return true;
	const target = resolveTargetBotId(rec) ?? inheritedTarget;
	let hasBatchItems = false;
	for (const key of BATCH_ARRAY_KEYS) {
		const list = rec[key];
		if (!Array.isArray(list) || list.length === 0) continue;
		hasBatchItems = true;
		for (const item of list) {
			if (!item || typeof item !== "object" || Array.isArray(item)) {
				if (target === "analysis") return true;
				continue;
			}
			if (isHeavyAnalysisDispatch(item as Record<string, unknown>, target, depth + 1)) return true;
		}
	}
	if (target !== "analysis") return false;
	if (hasBatchItems && !isExplicitReadOnlyAnalysisTask(rec)) {
		// Parent has batch items already verified safe; still block if parent itself carries exec/heavy fields.
		const withoutBatches = Object.fromEntries(
			Object.entries(rec).filter(([k]) => !(BATCH_ARRAY_KEYS as readonly string[]).includes(k)),
		);
		if (hasForbiddenExecField(withoutBatches)) return true;
		const ownParts: string[] = [];
		if (!collectDispatchStrings(withoutBatches, ownParts, { chars: 0 }, 0)) return true;
		if (ownParts.length === 0) return false;
		return !isExplicitReadOnlyAnalysisTask(withoutBatches);
	}
	return !isExplicitReadOnlyAnalysisTask(rec);
}

/** True only for heavy compute dispatch tools (`compute_*` except read-only `compute_route`, `analysis_run`, cluster job submitters, or non-read-only `analysis` subagent). */
export function isHeavyComputeToolCall(toolName: string, input: unknown): boolean {
	const lower = toolName.trim().toLowerCase();
	if (lower === "compute_route") return false;
	if (lower.startsWith("compute_") || lower === "analysis_run") return true;
	if (CLUSTER_SUBMIT_RE.test(lower) || lower === "submit_job" || lower === "cluster_submit") return true;
	if (lower === "subagent" || lower === "bot_dispatch") {
		const args =
			input && typeof input === "object" && !Array.isArray(input)
				? (input as Record<string, unknown>)
				: undefined;
		if (!args) return false;
		return isHeavyAnalysisDispatch(args);
	}
	return false;
}

export function hasPlanWaiver(branch: readonly unknown[]): boolean {
	return branch.some((raw) => {
		const entry = record(raw);
		return entry?.type === "custom" && entry.customType === PLAN_WAIVER_ENTRY;
	});
}

function hasWorkspaceFrozenPlan(cwd: string | undefined): boolean {
	if (!cwd) return false;
	const candidates = [
		join(cwd, "analysis-plan.json"),
		join(cwd, ".drone", "analysis-plan.json"),
		join(cwd, "plans", "analysis-plan.json"),
	];
	const piPlansDir = join(cwd, ".pi", "plans");
	if (existsSync(piPlansDir)) {
		try {
			for (const name of readdirSync(piPlansDir)) {
				if (name.endsWith(".analysis-plan.json")) candidates.push(join(piPlansDir, name));
			}
		} catch {
			// Ignore unreadable .pi/plans directory.
		}
	}
	for (const filePath of candidates) {
		if (!existsSync(filePath)) continue;
		try {
			const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
				return true;
			}
		} catch {
			// Ignore malformed or unreadable plan files.
		}
	}
	return false;
}

export function hasFrozenPlan(branch: readonly unknown[], cwd?: string): boolean {
	for (const raw of branch) {
		const entry = record(raw);
		if (
			entry?.type === "custom" &&
			(entry.customType === "pi-evidence.plan-frozen.v1" || entry.customType === "drone:plan-frozen/v1")
		) {
			return true;
		}
		const msg = record(entry?.message) as
			| { role?: unknown; toolName?: unknown; isError?: unknown; details?: unknown }
			| undefined;
		const details =
			msg?.details && typeof msg.details === "object" ? (msg.details as Record<string, unknown>) : undefined;
		if (
			entry?.type === "message" &&
			msg?.role === "toolResult" &&
			msg.toolName === "evidence_freeze_plan" &&
			msg.isError !== true &&
			details?.preview !== true
		) {
			return true;
		}
	}
	return hasWorkspaceFrozenPlan(cwd);
}

function buildPlanBlockReason(toolName: string): string {
	return [
		`Research plan gate paused heavy compute tool "${toolName}" because no frozen analysis-plan.json was found.`,
		"The `research-planning` domain (`bio-study-design`) has been expanded.",
		"Check `experiment_ledger_read` and existing knowledge, then present a concise research plan card (hypothesis, groups/n, batch/covariates, controls, statistical model, expected outputs) and freeze it via `evidence_freeze_plan` after user confirmation.",
		"Keep research plan confirmation strictly separate from extension/MCP or compute installation authorization.",
	].join(" ");
}

async function askPlanChoice(ctx: ExtensionContext, toolName: string): Promise<"plan" | "exploratory"> {
	const prompt = `即将执行重计算（${toolName}），当前尚未冻结研究计划：`;
	if (typeof ctx.ui?.select === "function") {
		const choice = await ctx.ui.select(prompt, [PLAN_OPTION, EXPLORATORY_OPTION]);
		return choice === EXPLORATORY_OPTION ? "exploratory" : "plan";
	}
	if (typeof ctx.ui?.confirm === "function") {
		const makePlan = await ctx.ui.confirm(
			"研究规划确认",
			`${prompt}\n确认：${PLAN_OPTION}；取消：${EXPLORATORY_OPTION}。`,
		);
		return makePlan ? "plan" : "exploratory";
	}
	return "exploratory";
}

function appendExploratoryFooter(content: unknown): unknown {
	if (!Array.isArray(content)) return content;
	const alreadyTagged = content.some(
		(block) =>
			block &&
			typeof block === "object" &&
			(block as { type?: unknown }).type === "text" &&
			typeof (block as { text?: unknown }).text === "string" &&
			((block as { text: string }).text.includes(PLAN_GATE_FOOTER) ||
				(block as { text: string }).text.includes("探索性运行")),
	);
	if (alreadyTagged) return content;
	return [...content, { type: "text", text: `\n\n${PLAN_GATE_FOOTER}` }];
}

/**
 * Registers the heavy-compute research plan gate:
 * - Light tasks (`bash`, `write`, `edit`, literature, plotting, QA) are never intercepted.
 * - Heavy compute without a frozen plan prompts at most once per interactive session.
 * - Non-interactive sessions (`!ctx.hasUI`) never block and only attach an exploratory footer.
 */
export function registerPlanGate(pi: ExtensionAPI): void {
	const askedSessions = new Set<string>();
	pi.on("session_shutdown", () => {
		askedSessions.clear();
	});
	pi.on("tool_call", async (event, ctx) => {
		if (!isHeavyComputeToolCall(event.toolName, event.input)) return undefined;
		const branch = ctx.sessionManager.getBranch();
		if (hasPlanWaiver(branch) || hasFrozenPlan(branch, ctx.cwd)) return undefined;
		if (!ctx.hasUI) return undefined;
		const sid = ctx.sessionManager.getSessionId();
		if (askedSessions.has(sid)) {
			return { block: true, reason: buildPlanBlockReason(event.toolName) };
		}
		askedSessions.add(sid);
		const choice = await askPlanChoice(ctx, event.toolName);
		if (choice === "exploratory") {
			pi.appendEntry(PLAN_WAIVER_ENTRY, {
				v: 1,
				mode: "exploratory",
				tool: event.toolName,
				at: new Date().toISOString(),
			});
			return undefined;
		}
		pi.appendEntry(EXPANDED_ENTRY, {
			v: 1,
			action: "load",
			domains: ["research-planning"],
			skills: ["bio-study-design"],
			via: "auto",
			activated: [],
		});
		return { block: true, reason: buildPlanBlockReason(event.toolName) };
	});
	pi.on("tool_result", (event, ctx) => {
		if (!isHeavyComputeToolCall(event.toolName, event.input)) return undefined;
		if (hasFrozenPlan(ctx.sessionManager.getBranch(), ctx.cwd)) return undefined;
		const nextContent = appendExploratoryFooter(event.content) as typeof event.content;
		const nextDetails =
			event.details && typeof event.details === "object" && !Array.isArray(event.details)
				? { ...(event.details as Record<string, unknown>), exploratoryRun: true }
				: event.details;
		return { content: nextContent, ...(nextDetails !== undefined ? { details: nextDetails } : {}) };
	});
}
