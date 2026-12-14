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

/** True only for heavy compute dispatch tools (`compute_*` except read-only `compute_route`, `analysis_run`, cluster job submitters, or `analysis` subagent). */
export function isHeavyComputeToolCall(toolName: string, input: unknown): boolean {
	const lower = toolName.trim().toLowerCase();
	if (lower === "compute_route") return false;
	if (lower.startsWith("compute_") || lower === "analysis_run") return true;
	if (CLUSTER_SUBMIT_RE.test(lower) || lower === "submit_job" || lower === "cluster_submit") return true;
	if (lower === "subagent" || lower === "bot_dispatch") {
		const args = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
		const target = args?.bot ?? args?.botId ?? args?.agent ?? args?.targetBot;
		if (typeof target === "string" && target.trim().toLowerCase() === "analysis") return true;
		if (Array.isArray(args?.tasks)) {
			return args.tasks.some((item) => {
				if (!item || typeof item !== "object") return false;
				const rec = item as Record<string, unknown>;
				const bot = rec.bot ?? rec.botId ?? rec.agent ?? rec.targetBot;
				return typeof bot === "string" && bot.trim().toLowerCase() === "analysis";
			});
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
