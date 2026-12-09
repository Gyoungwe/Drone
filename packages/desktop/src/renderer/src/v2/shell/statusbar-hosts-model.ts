import type { ComputeHost, ProviderInfo } from "@drone/shared";
import type { Language, useT } from "../../i18n";
import { localizeRuntimeMessage } from "../../i18n/localize-runtime-message";
import { endpointLine, hostTone, resourceLine } from "../hosts/host-model";
import type { ChipTone } from "../primitives";

const LOCAL_PROVIDER_IDS = new Set(["strata", "ollama", "vllm", "lmstudio", "llamacpp"]);
const PRIVATE_HOST_RE =
	/^(?:localhost|127\.0\.0\.1|::1|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)|\.local$/i;

export type ModelHostStatus = "idle" | "checking" | "ok" | "err";
export type TranslateFn = ReturnType<typeof useT>;

export interface StatusBarModelHost {
	readonly id: string;
	readonly name: string;
	readonly hostPort: string;
	readonly modelCount: number;
	readonly status: ModelHostStatus;
	readonly error?: string;
}

export interface StatusBarHostsSnapshot {
	readonly computeHosts: readonly ComputeHost[];
	readonly modelHosts: readonly StatusBarModelHost[];
	readonly defaultHostId: string | undefined;
	readonly probingHostIds: ReadonlySet<string>;
	readonly testingProviderIds: ReadonlySet<string>;
	readonly probingAll: boolean;
}

export interface HostRowViewModel {
	readonly testId: string;
	readonly name: string;
	readonly badge?: string;
	readonly tone: ChipTone;
	readonly statusLabel: string;
	readonly actionLabel: string;
	readonly actionTestId: string;
	readonly busy: boolean;
	readonly meta?: string;
	readonly subText?: string;
	readonly subTitle?: string;
	readonly subError?: boolean;
	readonly extraError?: string;
	readonly extraErrorTitle?: string;
}

const COMPUTE_STATUS_KEY = {
	healthy: "workbench.statusBar.hostsStatusOnline",
	degraded: "workbench.statusBar.hostsStatusDegraded",
	offline: "workbench.statusBar.hostsStatusOffline",
	blocked: "workbench.statusBar.hostsStatusBlocked",
	checking: "workbench.statusBar.hostsStatusChecking",
	unknown: "workbench.statusBar.hostsStatusUnknown",
} as const;

const MODEL_CHIP: Record<ModelHostStatus, { tone: ChipTone; key: Parameters<TranslateFn>[0] }> = {
	ok: { tone: "ok", key: "workbench.statusBar.hostsModelConnected" },
	err: { tone: "err", key: "workbench.statusBar.hostsModelFailed" },
	checking: { tone: "working", key: "workbench.statusBar.hostsStatusChecking" },
	idle: { tone: "idle", key: "workbench.statusBar.hostsModelIdle" },
};

/** 从 baseUrl 提取脱敏后的 host:port（绝不泄露凭据或查询串）。 */
export function extractBaseUrlHostPort(baseUrl: string | undefined): string {
	if (!baseUrl) return "";
	try {
		return new URL(baseUrl.trim()).host;
	} catch {
		return "";
	}
}

/** 脱敏报错原文中的 URL userinfo/查询串与常见凭据片段，防止 tooltip/文案泄露密钥。 */
export function sanitizeHostError(raw: string): string {
	const scrubbedUrls = raw.replaceAll(/https?:\/\/[^\s)\]"'<>]+/gi, (match) => {
		const trimmed = match.replace(/[.,;:!?]+$/u, "");
		const suffix = match.slice(trimmed.length);
		try {
			const u = new URL(trimmed);
			return `${u.protocol}//${u.host}${suffix}`;
		} catch {
			return "[redacted-url]";
		}
	});
	return scrubbedUrls
		.replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
		.replaceAll(/\b(api[_-]?key|token|password|secret)\s*[:=]\s*[^\s&;,"']+/gi, "$1=[redacted]");
}

/** 识别已配置的私有网络/本机地址或自定义主机模型提供商。 */
export function isPrivateOrHostProvider(provider: ProviderInfo): boolean {
	if (!provider.configured) return false;
	if (provider.custom || LOCAL_PROVIDER_IDS.has(provider.id.toLowerCase())) return true;
	if (!provider.baseUrl) return false;
	try {
		const host = new URL(provider.baseUrl.trim()).hostname.replaceAll(/^\[|\]$/g, "");
		return PRIVATE_HOST_RE.test(host);
	} catch {
		return false;
	}
}

export function mergeModelHosts(
	providers: readonly ProviderInfo[],
	prev: readonly StatusBarModelHost[],
	testing: ReadonlySet<string> = new Set(),
): StatusBarModelHost[] {
	const prevMap = new Map(prev.map((item) => [item.id, item]));
	return providers.filter(isPrivateOrHostProvider).map((p) => {
		const hostPort = extractBaseUrlHostPort(p.baseUrl);
		const old = prevMap.get(p.id);
		const keepStatus = old && (testing.has(p.id) || old.hostPort === hostPort);
		return {
			id: p.id,
			name: p.name || p.id,
			hostPort,
			modelCount: p.models.length,
			status: keepStatus ? old.status : "idle",
			error: keepStatus ? old.error : undefined,
		};
	});
}

export function mergeComputeHosts(
	incoming: readonly ComputeHost[],
	prev: readonly ComputeHost[],
	probing: ReadonlySet<string>,
): ComputeHost[] {
	const prevMap = new Map(prev.map((h) => [h.id, h]));
	return incoming
		.filter((h) => h.kind !== "local")
		.map((h) => {
			const old = prevMap.get(h.id);
			if (!old) return h;
			if (probing.has(h.id)) return old;
			if (old.health.checkedAt && (!h.health.checkedAt || old.health.checkedAt > h.health.checkedAt)) {
				return old;
			}
			return h;
		});
}

export function summarizeStatusBarHosts(state: StatusBarHostsSnapshot, t: TranslateFn) {
	const total = state.computeHosts.length + state.modelHosts.length;
	let online = 0;
	let offline = 0;
	let degraded = 0;
	let checking = state.probingAll || state.probingHostIds.size > 0 || state.testingProviderIds.size > 0;
	for (const h of state.computeHosts) {
		const s = h.health.status;
		if (s === "healthy") online += 1;
		else if (s === "offline" || s === "blocked") offline += 1;
		else if (s === "degraded") degraded += 1;
		else if (s === "checking") checking = true;
	}
	for (const m of state.modelHosts) {
		if (m.status === "ok") online += 1;
		else if (m.status === "err") offline += 1;
		else if (m.status === "checking") checking = true;
	}
	const tone: ChipTone = checking
		? "working"
		: offline > 0
			? "err"
			: degraded > 0
				? "warn"
				: online > 0
					? "ok"
					: "idle";
	const only =
		state.computeHosts[0]?.displayName || state.computeHosts[0]?.alias || state.modelHosts[0]?.name || "";
	const detail =
		offline > 0
			? t("workbench.statusBar.hostsOfflineSummary", { count: offline })
			: checking
				? t("workbench.statusBar.hostsChecking")
				: online > 0
					? t("workbench.statusBar.hostsOnlineSummary", { online, total })
					: total === 1
						? only
						: t("workbench.statusBar.hostsTotalCount", { count: total });
	return { tone, triggerText: `${t("workbench.statusBar.hostsPrefix")} · ${detail}`, headSub: detail };
}

export function buildComputeRowModel(
	host: ComputeHost,
	state: StatusBarHostsSnapshot,
	lang: Language,
	t: TranslateFn,
): HostRowViewModel {
	const probing = state.probingHostIds.has(host.id);
	const status = probing ? "checking" : host.health.status;
	const isProblem = status === "offline" || status === "blocked" || status === "degraded";
	const raw = isProblem ? host.health.details : resourceLine(host);
	const safeRaw = raw && isProblem ? sanitizeHostError(raw) : raw;
	return {
		testId: `statusbar-host-compute-${host.id}`,
		name: host.displayName || host.alias,
		badge:
			state.defaultHostId === host.id || state.defaultHostId === host.alias
				? t("workbench.statusBar.hostsDefaultTag")
				: undefined,
		tone: hostTone(status),
		statusLabel: t(COMPUTE_STATUS_KEY[status]),
		actionLabel: t("workbench.statusBar.hostsProbe"),
		actionTestId: `statusbar-host-probe-${host.id}`,
		busy: probing,
		meta: endpointLine(host),
		subText: safeRaw ? (isProblem ? localizeRuntimeMessage(safeRaw, lang) : safeRaw) : undefined,
		subTitle: safeRaw,
		subError: isProblem,
	};
}

export function buildModelRowModel(
	item: StatusBarModelHost,
	state: StatusBarHostsSnapshot,
	lang: Language,
	t: TranslateFn,
): HostRowViewModel {
	const testing = state.testingProviderIds.has(item.id);
	const chip = MODEL_CHIP[testing ? "checking" : item.status];
	const safeError = item.error ? sanitizeHostError(item.error) : undefined;
	return {
		testId: `statusbar-host-model-${item.id}`,
		name: item.name,
		tone: chip.tone,
		statusLabel: t(chip.key),
		actionLabel: t("workbench.statusBar.hostsTest"),
		actionTestId: `statusbar-host-test-${item.id}`,
		busy: testing,
		meta: item.hostPort || undefined,
		subText: t("workbench.statusBar.hostsModelCount", { count: item.modelCount }),
		extraError: item.status === "err" && safeError ? localizeRuntimeMessage(safeError, lang) : undefined,
		extraErrorTitle: safeError,
	};
}
