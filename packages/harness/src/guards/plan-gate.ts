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

const NEGATED_WRITE_OR_RUN_RE =
	/(?:不|不要|禁止|严禁|切勿|无需|不得|without|no|never|do\s+not|don't)\s*(?:修改|写入|编辑|生成|创建|落盘|删除|执行|运行|计算|重计算|modify|edit|write|create|delete|run|execute|compute)/giu;

const HEAVY_OR_WRITE_TASK_RE =
	/\b(?:run|exec(?:ute)?|compute|fit|model(?:ing|ling)?|train|simul(?:ate|ation)|cluster|integrat(?:e|ion)|normaliz(?:e|ation)|align|assemble|call\s+variants|quantify|differential\s+expression|deseq2|edger|limma|seurat|scanpy|scvi|harmony|umap|tsne|pca|gsea|enrichment|regression|anova|cox|survival|pipeline|workflow|snakemake|nextflow|slurm|hpc|submit|benchmark|rewrite|modify|edit|write|create|generate|save|export|plot|draw|render|install|migrate|refactor|delete|remove)\b|重计算|差异表达|统计拟合|拟合|回归|建模|训练|聚类|整合|归一化|标准化|比对|组装|定量|富集分析|生存分析|跑管线|运行管线|执行管线|运行脚本|执行脚本|跑脚本|跑一遍|重跑|提交作业|写入|修改|编辑|生成|创建|落盘|导出|绘图|画图|出图|渲染|安装|删除/iu;

const READ_ONLY_INSPECTION_RE =
	/\b(?:read[- ]?only|inspect(?:ion)?|inventory|audit|check|verify|list|read|browse|scan|summariz(?:e|ation)|overview|metadata|probe|status|explore\s+files?)\b|只读|盘点|核查|检查|排查|查看|读取|列举|列出|浏览|摘要|归纳|总结|探查|元数据|目录结构|状态检查/iu;

function extractDispatchTaskText(rec: Record<string, unknown>): string {
	const fields = [rec.task, rec.prompt, rec.instruction, rec.goal, rec.description, rec.objective, rec.title];
	return fields
		.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
		.join(" ")
		.trim();
}

function hasExplicitReadOnlyFlag(rec: Record<string, unknown>): boolean {
	if (rec.readOnly === true || rec.readonly === true) return true;
	const mode = typeof rec.mode === "string" ? rec.mode.trim().toLowerCase() : "";
	const access = typeof rec.access === "string" ? rec.access.trim().toLowerCase() : "";
	return mode === "readonly" || mode === "read-only" || access === "readonly" || access === "read-only";
}

/** Fail-closed exemption: only explicitly read-only inspection/inventory tasks with zero heavy/write verbs skip the gate. */
function isExplicitReadOnlyAnalysisTask(rec: Record<string, unknown>): boolean {
	const text = extractDispatchTaskText(rec);
	const stripped = text.replaceAll(NEGATED_WRITE_OR_RUN_RE, " ");
	if (HEAVY_OR_WRITE_TASK_RE.test(stripped)) return false;
	if (hasExplicitReadOnlyFlag(rec)) return true;
	if (!text) return false;
	return READ_ONLY_INSPECTION_RE.test(stripped);
}

function isHeavyAnalysisDispatchItem(rec: Record<string, unknown>): boolean {
	const target = rec.bot ?? rec.botId ?? rec.agent ?? rec.targetBot;
	if (typeof target !== "string" || target.trim().toLowerCase() !== "analysis") return false;
	return !isExplicitReadOnlyAnalysisTask(rec);
}

/** True only for heavy compute dispatch tools (`compute_*` except read-only `compute_route`, `analysis_run`, cluster job submitters, or non-read-only `analysis` subagent). */
export function isHeavyComputeToolCall(toolName: string, input: unknown): boolean {
	const lower = toolName.trim().toLowerCase();
	if (lower === "compute_route") return false;
	if (lower.startsWith("compute_") || lower === "analysis_run") return true;
	if (CLUSTER_SUBMIT_RE.test(lower) || lower === "submit_job" || lower === "cluster_submit") return true;
	if (lower === "subagent" || lower === "bot_dispatch") {
		const args = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
		if (!args) return false;
		if (isHeavyAnalysisDispatchItem(args)) return true;
		if (Array.isArray(args.tasks)) {
			return args.tasks.some(
				(item) =>
					Boolean(item && typeof item === "object") &&
					isHeavyAnalysisDispatchItem(item as Record<string, unknown>),
			);
		}
		return false;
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
