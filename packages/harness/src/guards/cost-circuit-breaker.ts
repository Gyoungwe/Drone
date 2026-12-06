import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { latestCustom, record } from "../prompt/branch.ts";

export const COST_GUARD_ENTRY = "drone-cost-guard-v1" as const;
export const DEFAULT_WARN_USD = 15;
export const DEFAULT_MAX_USD = 50;
export const DEFAULT_STEP_USD = 25;

const EXEMPT_TOOLS = new Set(["task_status", "harness_recall"]);

export interface CostBudgetConfig {
	readonly warnUsd: number;
	readonly maxUsd: number;
	readonly stepUsd: number;
}

export interface CostGuardState {
	version: 1;
	totalUsd: number;
	warnNotified: boolean;
	currentMaxUsd: number;
	halted: boolean;
	haltReason: string;
}

export interface CostCircuitBreakerOptions {
	readonly warnUsd?: number;
	readonly maxUsd?: number;
	readonly stepUsd?: number;
	readonly env?: Readonly<Record<string, string | undefined>>;
}

function parsePositiveUsd(raw: string | undefined, fallback: number): number {
	if (!raw) return fallback;
	const parsed = Number.parseFloat(raw.trim());
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveCostBudgetConfig(options?: CostCircuitBreakerOptions): CostBudgetConfig {
	const env = options?.env ?? process.env;
	const warnUsd =
		typeof options?.warnUsd === "number" && Number.isFinite(options.warnUsd) && options.warnUsd > 0
			? options.warnUsd
			: parsePositiveUsd(env.DRONE_SESSION_WARN_USD, DEFAULT_WARN_USD);
	const maxUsd =
		typeof options?.maxUsd === "number" && Number.isFinite(options.maxUsd) && options.maxUsd > 0
			? options.maxUsd
			: parsePositiveUsd(env.DRONE_SESSION_MAX_USD, DEFAULT_MAX_USD);
	const stepUsd =
		typeof options?.stepUsd === "number" && Number.isFinite(options.stepUsd) && options.stepUsd > 0
			? options.stepUsd
			: parsePositiveUsd(env.DRONE_SESSION_STEP_USD, DEFAULT_STEP_USD);
	return { warnUsd, maxUsd, stepUsd };
}

export function createCostGuardState(config: CostBudgetConfig): CostGuardState {
	return {
		version: 1,
		totalUsd: 0,
		warnNotified: false,
		currentMaxUsd: config.maxUsd,
		halted: false,
		haltReason: "",
	};
}

function asPositiveNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function extractCostFromUsage(usage: unknown): number {
	const rec = record(usage) as { cost?: unknown } | undefined;
	if (!rec) return 0;
	if (typeof rec.cost === "number") return asPositiveNumber(rec.cost);
	const costRec = record(rec.cost) as { total?: unknown } | undefined;
	return asPositiveNumber(costRec?.total);
}

export function extractCostFromMessage(message: unknown): number {
	const msg = record(message) as { role?: unknown; usage?: unknown } | undefined;
	if (msg?.role !== "assistant") return 0;
	return extractCostFromUsage(msg.usage);
}

export function extractCostFromToolResult(event: { usage?: unknown; details?: unknown }): number {
	const direct = extractCostFromUsage(event.usage);
	if (direct > 0) return direct;
	const details = record(event.details) as { usage?: unknown; cost?: unknown; costUsd?: unknown } | undefined;
	if (!details) return 0;
	const fromUsage = extractCostFromUsage(details.usage);
	if (fromUsage > 0) return fromUsage;
	const fromCost = extractCostFromUsage({ cost: details.cost });
	if (fromCost > 0) return fromCost;
	return asPositiveNumber(details.costUsd);
}

export function computeBranchCostUsd(branch: readonly unknown[]): number {
	let total = 0;
	for (const raw of branch) {
		const entry = record(raw) as { type?: unknown; message?: unknown; usage?: unknown } | undefined;
		if (!entry) continue;
		if (entry.type === "message") total += extractCostFromMessage(entry.message);
		else if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
			total += extractCostFromUsage(entry.usage);
		}
	}
	return total;
}

function formatUsd(amount: number): string {
	return `$${amount.toFixed(2)}`;
}

function restoreCostGuardState(ctx: ExtensionContext, config: CostBudgetConfig): CostGuardState {
	const branch = ctx.sessionManager.getBranch();
	const branchTotal = computeBranchCostUsd(branch);
	const saved = latestCustom(branch, COST_GUARD_ENTRY)?.data as Partial<CostGuardState> | undefined;
	if (
		saved?.version === 1 &&
		typeof saved.currentMaxUsd === "number" &&
		Number.isFinite(saved.currentMaxUsd)
	) {
		return {
			version: 1,
			totalUsd: Math.max(branchTotal, asPositiveNumber(saved.totalUsd)),
			warnNotified: saved.warnNotified === true,
			currentMaxUsd: Math.max(config.maxUsd, saved.currentMaxUsd),
			halted: saved.halted === true,
			haltReason: typeof saved.haltReason === "string" ? saved.haltReason.slice(0, 400) : "",
		};
	}
	return { ...createCostGuardState(config), totalUsd: branchTotal };
}

function notifySoftWarning(state: CostGuardState, config: CostBudgetConfig, ctx: ExtensionContext): void {
	if (state.warnNotified || state.totalUsd < config.warnUsd) return;
	state.warnNotified = true;
	const message = `当前课题累计模型成本已达 ${formatUsd(state.totalUsd)}（软提醒阈值 ${formatUsd(config.warnUsd)}，硬暂停上限 ${formatUsd(state.currentMaxUsd)}）。当前轮次将继续运行。`;
	ctx.ui?.notify?.(message, "warning");
}

function buildHaltReason(totalUsd: number, limitUsd: number, interactive: boolean): string {
	return interactive
		? `课题费用熔断已触发：累计模型成本已达 ${formatUsd(totalUsd)}（上限 ${formatUsd(limitUsd)}），用户选择停止继续运行以防预算失控。`
		: `课题费用熔断已触发（非交互安全中止）：累计模型成本已达 ${formatUsd(totalUsd)}，超过上限 ${formatUsd(limitUsd)}。请调高 DRONE_SESSION_MAX_USD 或在交互界面确认后继续。`;
}

function syncBranchFloor(state: CostGuardState, ctx: ExtensionContext): void {
	try {
		const branchTotal = computeBranchCostUsd(ctx.sessionManager.getBranch());
		if (branchTotal > state.totalUsd) state.totalUsd = branchTotal;
	} catch {
		// ignore read-only branch unavailable in minimal test contexts
	}
}

function applyBudgetDecision(
	state: CostGuardState,
	config: CostBudgetConfig,
	ctx: ExtensionContext,
	approved: boolean,
	interactive: boolean,
	persist: () => void,
): string | undefined {
	if (approved) {
		state.currentMaxUsd = Math.max(state.currentMaxUsd, state.totalUsd) + config.stepUsd;
		state.halted = false;
		state.haltReason = "";
		persist();
		ctx.ui?.notify?.(
			`已提高本轮课题费用上限至 ${formatUsd(state.currentMaxUsd)}（当前累计 ${formatUsd(state.totalUsd)}）。`,
			"info",
		);
		return undefined;
	}
	state.halted = true;
	state.haltReason = buildHaltReason(state.totalUsd, state.currentMaxUsd, interactive);
	persist();
	ctx.ui?.notify?.(state.haltReason, "error");
	return state.haltReason;
}

function createCostTracker(pi: ExtensionAPI, config: CostBudgetConfig) {
	let state = createCostGuardState(config);
	let pendingDecision: Promise<string | undefined> | null = null;
	const persist = (): void => {
		pi.appendEntry(COST_GUARD_ENTRY, { ...state });
	};
	const recordDelta = (deltaUsd: number, ctx: ExtensionContext): void => {
		if (deltaUsd > 0) state.totalUsd += deltaUsd;
		syncBranchFloor(state, ctx);
		const wasWarned = state.warnNotified;
		notifySoftWarning(state, config, ctx);
		if (deltaUsd > 0 || state.warnNotified !== wasWarned) persist();
	};
	const enforceHardLimit = async (ctx: ExtensionContext): Promise<string | undefined> => {
		syncBranchFloor(state, ctx);
		if (state.totalUsd < state.currentMaxUsd) return undefined;
		if (state.halted) return state.haltReason || buildHaltReason(state.totalUsd, state.currentMaxUsd, false);
		const interactive = ctx.hasUI !== false && typeof ctx.ui?.confirm === "function";
		if (!interactive) return applyBudgetDecision(state, config, ctx, false, false, persist);
		if (!pendingDecision) {
			const prompt = `当前课题累计模型成本已达 ${formatUsd(state.totalUsd)}，是否提高本轮上限（+${formatUsd(config.stepUsd)}）继续运行？`;
			pendingDecision = Promise.resolve(ctx.ui.confirm("课题费用熔断提醒", prompt))
				.catch(() => false)
				.then((approved) => applyBudgetDecision(state, config, ctx, approved, true, persist))
				.finally(() => {
					pendingDecision = null;
				});
		}
		return pendingDecision;
	};
	return {
		restore: (_event: unknown, ctx: ExtensionContext): void => {
			try {
				state = restoreCostGuardState(ctx, config);
			} catch {
				state = createCostGuardState(config);
			}
		},
		shutdown: (): void => {
			state = createCostGuardState(config);
			pendingDecision = null;
		},
		resetHaltForNewUserTurn: (): void => {
			state.halted = false;
			state.haltReason = "";
		},
		recordDelta,
		enforceHardLimit,
	};
}

/**
 * Registers the tiered session cost circuit breaker:
 * - Soft warning once at `$15` (`DRONE_SESSION_WARN_USD`) without interrupting.
 * - Hard pause confirmation at `$50` (`DRONE_SESSION_MAX_USD`) extending by `+$25` on approval,
 *   or fail-closed halt on rejection / non-interactive execution.
 */
export function registerCostCircuitBreaker(pi: ExtensionAPI, options?: CostCircuitBreakerOptions): void {
	const config = resolveCostBudgetConfig(options);
	const tracker = createCostTracker(pi, config);
	pi.on("session_start", tracker.restore);
	pi.on("session_tree", tracker.restore);
	pi.on("session_shutdown", tracker.shutdown);
	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType === "user") tracker.resetHaltForNewUserTurn();
		const blocked = await tracker.enforceHardLimit(ctx);
		if (!blocked) return undefined;
		ctx.abort?.();
		return {
			message: {
				customType: COST_GUARD_ENTRY,
				content: blocked,
				display: true,
			},
		};
	});
	pi.on("message_end", (event, ctx) => {
		tracker.recordDelta(extractCostFromMessage(event.message), ctx);
	});
	pi.on("tool_result", (event, ctx) => {
		tracker.recordDelta(extractCostFromToolResult(event), ctx);
	});
	pi.on("tool_call", async (event, ctx) => {
		if (EXEMPT_TOOLS.has(event.toolName)) return undefined;
		const blocked = await tracker.enforceHardLimit(ctx);
		if (!blocked) return undefined;
		return { block: true, terminate: true, reason: blocked };
	});
}
