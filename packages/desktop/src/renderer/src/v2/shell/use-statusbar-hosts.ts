import type { ComputeHost } from "@drone/shared";
import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { useProjectMeta } from "../projects/use-project-meta";
import {
	extractBaseUrlHostPort,
	isPrivateOrHostProvider,
	mergeComputeHosts,
	mergeModelHosts,
	type StatusBarHostsSnapshot,
	type StatusBarModelHost,
} from "./statusbar-hosts-model";

export { extractBaseUrlHostPort, isPrivateOrHostProvider, type StatusBarModelHost };

const DEFAULT_INITIAL_DELAY_MS = 2_500;
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface UseStatusBarHostsOptions {
	readonly enabled?: boolean;
	readonly cwd?: string | null;
	readonly initialDelayMs?: number;
}

export interface UseStatusBarHostsResult extends StatusBarHostsSnapshot {
	readonly refreshList: () => Promise<void>;
	readonly probeComputeHost: (hostId: string) => Promise<void>;
	readonly testModelHost: (providerId: string) => Promise<void>;
	readonly probeAll: () => Promise<void>;
}

interface HostCtx {
	mounted: boolean;
	listing: boolean;
	probingAll: boolean;
	probing: Set<string>;
	testing: Set<string>;
	compute: readonly ComputeHost[];
	models: readonly StatusBarModelHost[];
	setHosts: Dispatch<SetStateAction<readonly ComputeHost[]>>;
	setModels: Dispatch<SetStateAction<readonly StatusBarModelHost[]>>;
	setProbing: Dispatch<SetStateAction<ReadonlySet<string>>>;
	setTesting: Dispatch<SetStateAction<ReadonlySet<string>>>;
}

async function execRefreshList(ctx: HostCtx): Promise<void> {
	const pi = getPi();
	const hasH = typeof pi?.listHosts === "function";
	const hasP = typeof pi?.listProviders === "function";
	if ((!hasH && !hasP) || ctx.listing) return;
	ctx.listing = true;
	try {
		const [hosts, providers] = await Promise.all([
			hasH ? pi.listHosts().catch(() => null) : Promise.resolve(null),
			hasP ? pi.listProviders().catch(() => null) : Promise.resolve(null),
		]);
		if (!ctx.mounted) return;
		if (hosts) ctx.setHosts((prev) => mergeComputeHosts(hosts, prev, ctx.probing));
		if (providers) ctx.setModels((prev) => mergeModelHosts(providers, prev, ctx.testing));
	} finally {
		ctx.listing = false;
	}
}

async function execHostProbe(hostId: string, ctx: HostCtx): Promise<void> {
	const pi = getPi();
	if (typeof pi?.probeHost !== "function" || ctx.probing.has(hostId)) return;
	ctx.probing.add(hostId);
	if (ctx.mounted) ctx.setProbing(new Set(ctx.probing));
	try {
		const next = await pi.probeHost(hostId);
		if (ctx.mounted) ctx.setHosts((p) => p.map((h) => (h.id === hostId ? next : h)));
	} catch (e) {
		const details = errMsg(e);
		if (ctx.mounted) {
			ctx.setHosts((p) =>
				p.map((h) => (h.id === hostId ? { ...h, health: { ...h.health, status: "offline", details } } : h)),
			);
		}
	} finally {
		ctx.probing.delete(hostId);
		if (ctx.mounted) ctx.setProbing(new Set(ctx.probing));
	}
}

async function execProviderTest(providerId: string, ctx: HostCtx): Promise<void> {
	const pi = getPi();
	if (typeof pi?.testProvider !== "function" || ctx.testing.has(providerId)) return;
	ctx.testing.add(providerId);
	if (ctx.mounted) {
		ctx.setTesting(new Set(ctx.testing));
		ctx.setModels((p) => p.map((m) => (m.id === providerId ? { ...m, status: "checking" } : m)));
	}
	try {
		const r = await pi.testProvider(providerId);
		const patch: Partial<StatusBarModelHost> = {
			status: r.ok ? "ok" : "err",
			error: r.ok ? undefined : r.error,
		};
		if (ctx.mounted) ctx.setModels((p) => p.map((m) => (m.id === providerId ? { ...m, ...patch } : m)));
	} catch (e) {
		const error = errMsg(e);
		if (ctx.mounted)
			ctx.setModels((p) => p.map((m) => (m.id === providerId ? { ...m, status: "err", error } : m)));
	} finally {
		ctx.testing.delete(providerId);
		if (ctx.mounted) ctx.setTesting(new Set(ctx.testing));
	}
}

/** 底边栏主机连接状态聚合 Hook：低噪音延迟首拉 + 窗口聚焦轻量同步 + 按需单台/全部实测。 */
export function useStatusBarHosts(options: UseStatusBarHostsOptions = {}): UseStatusBarHostsResult {
	const enabled = options.enabled ?? true;
	const delayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
	const [computeHosts, setComputeHosts] = useState<readonly ComputeHost[]>([]);
	const [modelHosts, setModelHosts] = useState<readonly StatusBarModelHost[]>([]);
	const [probingHostIds, setProbingHostIds] = useState<ReadonlySet<string>>(() => new Set());
	const [testingProviderIds, setTestingProviderIds] = useState<ReadonlySet<string>>(() => new Set());
	const [probingAll, setProbingAll] = useState(false);
	const projectMeta = useProjectMeta(enabled && computeHosts.length > 0 ? (options.cwd ?? null) : null);

	const ctxRef = useRef<HostCtx>({
		mounted: enabled,
		listing: false,
		probingAll: false,
		probing: new Set(),
		testing: new Set(),
		compute: computeHosts,
		models: modelHosts,
		setHosts: setComputeHosts,
		setModels: setModelHosts,
		setProbing: setProbingHostIds,
		setTesting: setTestingProviderIds,
	});
	ctxRef.current.compute = computeHosts;
	ctxRef.current.models = modelHosts;

	const refreshList = useCallback(() => execRefreshList(ctxRef.current), []);
	const probeComputeHost = useCallback((id: string) => execHostProbe(id, ctxRef.current), []);
	const testModelHost = useCallback((id: string) => execProviderTest(id, ctxRef.current), []);
	const probeAll = useCallback(async () => {
		if (ctxRef.current.probingAll || !ctxRef.current.mounted) return;
		ctxRef.current.probingAll = true;
		setProbingAll(true);
		try {
			await Promise.all([
				...ctxRef.current.compute.map((h) => probeComputeHost(h.id)),
				...ctxRef.current.models.map((m) => testModelHost(m.id)),
			]);
		} finally {
			ctxRef.current.probingAll = false;
			if (ctxRef.current.mounted) setProbingAll(false);
		}
	}, [probeComputeHost, testModelHost]);

	useEffect(() => {
		ctxRef.current.mounted = enabled;
		if (!enabled)
			return () => {
				ctxRef.current.mounted = false;
			};
		const timer = setTimeout(() => ctxRef.current.mounted && void refreshList(), delayMs);
		const onFocus = () => ctxRef.current.mounted && void refreshList();
		window.addEventListener("focus", onFocus);
		return () => {
			ctxRef.current.mounted = false;
			clearTimeout(timer);
			window.removeEventListener("focus", onFocus);
		};
	}, [enabled, delayMs, refreshList]);

	return {
		computeHosts,
		modelHosts,
		defaultHostId: projectMeta.defaultHost,
		probingHostIds,
		testingProviderIds,
		probingAll,
		refreshList,
		probeComputeHost,
		testModelHost,
		probeAll,
	};
}
