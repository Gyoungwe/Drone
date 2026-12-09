import { spawn } from "node:child_process";
import type {
	GetSubscriptionQuotaOptions,
	SubscriptionQuotaBucket,
	SubscriptionQuotaGroup,
	SubscriptionQuotaProvider,
	SubscriptionQuotaSnapshot,
} from "@drone/shared";
import { createLogger } from "../log";
import { buildDroneAgyEnv, hasDroneAgyLogin } from "../session-engine/antigravity-cli-login";
import { type ExecFailureError, sanitizeUpdateError } from "../session-engine/antigravity-exec";
import { detectAntigravityStatus, resolveLocalAgyBinary } from "../session-engine/antigravity-local";
import { getAgentDir } from "../session-engine/engine";

const log = createLogger("quota");
const ANTIGRAVITY_PROVIDER_ID = "antigravity-acp";
const ANTIGRAVITY_LABEL = "Antigravity";
const AGY_USAGE_TIMEOUT_MS = 25_000;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const KILL_GRACE_MS = 1_500;

export type QuotaExecFile = (
	file: string,
	args: readonly string[],
	options: { timeout: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface SubscriptionQuotaAdapter {
	readonly providerId: string;
	fetch(): Promise<SubscriptionQuotaProvider | null>;
}

export interface SubscriptionQuotaDeps {
	readonly adapters?: readonly SubscriptionQuotaAdapter[];
	readonly cacheTtlMs?: number;
	readonly now?: () => number;
	readonly execFile?: QuotaExecFile;
	readonly resolveAgyBinary?: () => string | null;
	readonly detectAntigravityStatus?: typeof detectAntigravityStatus;
	readonly hasDroneAgyLogin?: (agentDir: string) => boolean;
	readonly buildDroneAgyEnv?: (baseEnv: NodeJS.ProcessEnv, agentDir: string) => NodeJS.ProcessEnv;
	readonly getAgentDir?: () => string;
	readonly env?: NodeJS.ProcessEnv;
}

export interface SubscriptionQuotaService {
	getSubscriptionQuota(options?: GetSubscriptionQuotaOptions): Promise<SubscriptionQuotaSnapshot>;
}

/** 带 env 与超时清理的受限子进程执行器（复用 antigravity-exec 同样边界）。 */
export const execQuotaCommand: QuotaExecFile = (file, args, options) =>
	new Promise((resolveExec, rejectExec) => {
		const child = spawn(file, [...args], {
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			env: options.env,
		});
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const append = (buf: string, chunk: string) =>
			buf.length >= MAX_OUTPUT_BYTES ? buf : (buf + chunk).slice(0, MAX_OUTPUT_BYTES);
		const safeKill = (sig: NodeJS.Signals) => {
			try {
				child.kill(sig);
			} catch {
				// Process already exited.
			}
		};
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout = append(stdout, chunk);
		});
		child.stderr.on("data", (chunk: string) => {
			stderr = append(stderr, chunk);
		});
		const timeoutTimer = setTimeout(() => {
			timedOut = true;
			safeKill("SIGTERM");
			killTimer = setTimeout(() => safeKill("SIGKILL"), KILL_GRACE_MS);
			killTimer.unref?.();
		}, options.timeout);
		timeoutTimer.unref?.();
		const clearTimers = () => {
			clearTimeout(timeoutTimer);
			if (killTimer) clearTimeout(killTimer);
		};
		child.once("error", (err) => {
			clearTimers();
			rejectExec(err);
		});
		child.once("close", (code, signal) => {
			clearTimers();
			if (!timedOut && code === 0) return resolveExec({ stdout, stderr });
			const message = timedOut
				? `Command timed out after ${options.timeout}ms`
				: stderr.trim() || stdout.trim() || `Command exited with ${signal ?? code ?? "error"}`;
			rejectExec(
				Object.assign(new Error(message), {
					killed: timedOut,
					code: timedOut ? "ETIMEDOUT" : code,
					signal,
					stdout,
					stderr,
				}) as ExecFailureError,
			);
		});
	});

function windowLabel(windowName: string): string {
	if (windowName === "weekly") return "7d";
	if (windowName === "5h") return "5h";
	return windowName;
}

function parseBucket(raw: unknown): SubscriptionQuotaBucket | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const id = typeof rec.id === "string" ? rec.id.trim() : "";
	const win = typeof rec.window === "string" ? rec.window.trim() : "";
	const frac = rec.remaining_fraction;
	if (!id || !win || typeof frac !== "number" || !Number.isFinite(frac)) return null;
	const clamped = Math.min(1, Math.max(0, frac));
	const remainingPercent = Math.round(clamped * 100);
	const usedPercent = Math.round((1 - clamped) * 100);
	const rawReset = typeof rec.reset_time === "string" ? rec.reset_time.trim() : "";
	const resetAt = rawReset && Number.isFinite(Date.parse(rawReset)) ? rawReset : undefined;
	return {
		id,
		window: win,
		label: windowLabel(win),
		usedPercent,
		remainingPercent,
		...(resetAt ? { resetAt } : {}),
	};
}

/** 严格解析 `agy usage --json` 输出，提取分组、已用/剩余百分比与合法重置时间。 */
export function parseAgyUsageOutput(stdout: string, fetchedAt: number): SubscriptionQuotaProvider | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object") return null;
	const root = parsed as Record<string, unknown>;
	if (root.status !== "SUCCESS") return null;
	const command = root.command as Record<string, unknown> | undefined;
	const data = command?.data as Record<string, unknown> | undefined;
	if (!data || !Array.isArray(data.groups)) return null;

	const groups: SubscriptionQuotaGroup[] = [];
	for (const rawGroup of data.groups) {
		if (!rawGroup || typeof rawGroup !== "object") continue;
		const rec = rawGroup as Record<string, unknown>;
		const name = typeof rec.name === "string" ? rec.name.trim() : "";
		if (!name || !Array.isArray(rec.buckets)) continue;
		const buckets = rec.buckets
			.map((item) => parseBucket(item))
			.filter((b): b is SubscriptionQuotaBucket => b !== null);
		if (buckets.length > 0) groups.push({ name, buckets });
	}
	if (groups.length === 0) return null;
	return {
		providerId: ANTIGRAVITY_PROVIDER_ID,
		label: ANTIGRAVITY_LABEL,
		groups,
		fetchedAt,
	};
}

function sanitizeQuotaError(error: unknown): string {
	const rec = error as Partial<ExecFailureError> | null | undefined;
	if (rec?.killed === true || rec?.code === "ETIMEDOUT") return "Quota request timed out";
	return sanitizeUpdateError(error);
}

function createAntigravityQuotaAdapter(deps: SubscriptionQuotaDeps): SubscriptionQuotaAdapter {
	const now = deps.now ?? (() => Date.now());
	const execFile = deps.execFile ?? execQuotaCommand;
	const resolveAgy = deps.resolveAgyBinary ?? (() => resolveLocalAgyBinary());
	const detectStatus = deps.detectAntigravityStatus ?? detectAntigravityStatus;
	const hasDroneLogin = deps.hasDroneAgyLogin ?? hasDroneAgyLogin;
	const buildEnv = deps.buildDroneAgyEnv ?? buildDroneAgyEnv;
	const agentDirFn = deps.getAgentDir ?? getAgentDir;
	const baseEnv = deps.env ?? process.env;

	return {
		providerId: ANTIGRAVITY_PROVIDER_ID,
		async fetch(): Promise<SubscriptionQuotaProvider | null> {
			const status = await detectStatus({ includeVersion: false });
			if (!status.loggedIn) return null;
			const agyBin = resolveAgy();
			if (!agyBin) return null;
			const dir = agentDirFn();
			const env: NodeJS.ProcessEnv = hasDroneLogin(dir)
				? { ...buildEnv(baseEnv, dir), AGY_CLI_DISABLE_AUTO_UPDATE: "1" }
				: { ...baseEnv, AGY_CLI_DISABLE_AUTO_UPDATE: "1" };
			const { stdout } = await execFile(agyBin, ["usage", "--json"], {
				timeout: AGY_USAGE_TIMEOUT_MS,
				env,
			});
			const parsed = parseAgyUsageOutput(stdout, now());
			if (!parsed) throw new Error("Invalid agy usage output");
			return parsed;
		},
	};
}

/** 创建带 5 分钟缓存、并发去重与断网 stale 保留策略的多 Provider 订阅额度查询服务。 */
export function createSubscriptionQuotaService(deps: SubscriptionQuotaDeps = {}): SubscriptionQuotaService {
	const adapters = deps.adapters ?? [createAntigravityQuotaAdapter(deps)];
	const cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
	const now = deps.now ?? (() => Date.now());

	const cacheState: {
		snapshot: SubscriptionQuotaSnapshot | null;
		fetchedAt: number;
		inFlight: Promise<SubscriptionQuotaSnapshot> | null;
		lastValidByProvider: Map<string, SubscriptionQuotaProvider>;
	} = {
		snapshot: null,
		fetchedAt: 0,
		inFlight: null,
		lastValidByProvider: new Map(),
	};

	const runFetch = async (): Promise<SubscriptionQuotaSnapshot> => {
		const providers: SubscriptionQuotaProvider[] = [];
		let hadUncachedFailure = false;
		for (const adapter of adapters) {
			try {
				const result = await adapter.fetch();
				if (result) {
					cacheState.lastValidByProvider.set(adapter.providerId, result);
					providers.push(result);
				} else {
					cacheState.lastValidByProvider.delete(adapter.providerId);
				}
			} catch (error) {
				const sanitized = sanitizeQuotaError(error);
				log.warn("subscription quota fetch failed", { providerId: adapter.providerId, error: sanitized });
				const previous = cacheState.lastValidByProvider.get(adapter.providerId);
				if (previous) {
					providers.push({
						...previous,
						stale: true,
						error: sanitized,
					});
				} else {
					hadUncachedFailure = true;
				}
			}
		}
		const snapshot: SubscriptionQuotaSnapshot = { providers };
		if (providers.length > 0 || !hadUncachedFailure) {
			cacheState.snapshot = snapshot;
			cacheState.fetchedAt = now();
		}
		return snapshot;
	};

	return {
		async getSubscriptionQuota(options?: GetSubscriptionQuotaOptions): Promise<SubscriptionQuotaSnapshot> {
			const force = options?.force === true;
			if (!force && cacheState.snapshot && now() - cacheState.fetchedAt < cacheTtlMs) {
				return cacheState.snapshot;
			}
			if (cacheState.inFlight) {
				return cacheState.inFlight;
			}
			const pending = runFetch().finally(() => {
				if (cacheState.inFlight === pending) cacheState.inFlight = null;
			});
			cacheState.inFlight = pending;
			return pending;
		},
	};
}

const defaultQuotaService = createSubscriptionQuotaService();

export function getSubscriptionQuota(
	options?: GetSubscriptionQuotaOptions,
): Promise<SubscriptionQuotaSnapshot> {
	return defaultQuotaService.getSubscriptionQuota(options);
}
