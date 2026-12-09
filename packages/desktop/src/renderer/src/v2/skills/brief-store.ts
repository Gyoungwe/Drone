import {
	RESOURCE_BRIEF_BATCH,
	type ResourceBriefInput,
	type ResourceBriefResult,
	type ResourceBriefView,
	resourceBriefKey,
} from "@drone/shared";
import { useEffect, useMemo, useRef } from "react";
import { create } from "zustand";
import { getPi } from "../../api";
import { useCatalogStore } from "../../stores/catalog";
import { pushToast } from "../../stores/toasts";
import { pluginBriefInput, pluginName } from "./brief-inputs";

const reportFailure = (error: unknown) =>
	pushToast("error", "skillsConnections.v2.failed", String((error as Error)?.message ?? error));

interface BriefState {
	/** 键（= 行 id）→ 已有简介（含过期的，显示时只用 fresh 的）。 */
	briefs: Record<string, ResourceBriefView>;
	/** 后台补齐进度；null = 没在生成。 */
	progress: { done: number; total: number } | null;
	/** 页面打开：清掉本次「已经试过」的记录，读已有简介并把缺的、过期的排进后台。 */
	open(inputs: readonly ResourceBriefInput[]): Promise<void>;
	/** 列表变了（装了新资源）：读已有简介，只把还没试过的排进后台。 */
	load(inputs: readonly ResourceBriefInput[]): Promise<void>;
	/** 安装流程：刚进库的资源直接排进后台。 */
	enqueue(inputs: readonly ResourceBriefInput[]): void;
	/** 用户改写；空串 = 清掉，交回模型重新生成。 */
	save(input: ResourceBriefInput, zh: string): Promise<void>;
	/** 清空会话内尝试记录（仅测试隔离使用）。 */
	resetAttempts(): void;
}

const needsBrief = (brief: ResourceBriefView | undefined) => !brief?.fresh;
const attemptFingerprint = (input: ResourceBriefInput) =>
	`${resourceBriefKey(input)}\u0000${input.description}`;

/**
 * 资源简介薄层（渲染端）：已有简介 + 逐批调用 generateResourceBriefs 的后台队列。
 * 没有轻量摘要模型（unavailable）就整队清空、什么也不做；一整批都失败（模型不可用）也停下，不反复重试。
 */
export const useBriefStore = create<BriefState>((set, get) => {
	const queue = new Map<string, ResourceBriefInput>();
	const attempted = new Set<string>();
	const running = { active: false };

	const merge = (results: readonly ResourceBriefResult[]) => {
		const next = { ...get().briefs };
		for (const result of results) if (result.brief) next[result.key] = result.brief;
		set({ briefs: next });
	};

	async function runBatch(): Promise<boolean> {
		const batch = [...queue.values()].slice(0, RESOURCE_BRIEF_BATCH);
		for (const item of batch) queue.delete(resourceBriefKey(item));
		const outcome = await getPi().generateResourceBriefs(batch);
		if (outcome.status === "unavailable") return false;
		merge(outcome.results);
		const progress = get().progress;
		if (progress) set({ progress: { ...progress, done: progress.done + batch.length } });
		return outcome.results.some((result) => result.brief);
	}

	async function drain(): Promise<void> {
		if (running.active) return;
		running.active = true;
		try {
			while (queue.size > 0) {
				if (!(await runBatch())) queue.clear();
			}
		} finally {
			queue.clear();
			running.active = false;
			set({ progress: null });
		}
	}

	const enqueue = (inputs: readonly ResourceBriefInput[]) => {
		const fresh = inputs.filter((input) => {
			const key = resourceBriefKey(input);
			const fp = attemptFingerprint(input);
			if (attempted.has(fp) || queue.has(key)) return false;
			attempted.add(fp);
			queue.set(key, input);
			return true;
		});
		if (fresh.length === 0) return;
		const progress = get().progress ?? { done: 0, total: 0 };
		set({ progress: { ...progress, total: progress.total + fresh.length } });
		void drain().catch(reportFailure);
	};

	const load = async (inputs: readonly ResourceBriefInput[]) => {
		const briefs = { ...get().briefs, ...(await getPi().getResourceBriefs([...inputs])) };
		set({ briefs });
		enqueue(inputs.filter((input) => needsBrief(briefs[resourceBriefKey(input)])));
	};

	return {
		briefs: {},
		progress: null,
		// 保留按内容指纹记录的 attempted 冷却，切页重挂不再无脑重跑失败项；原文描述变化时自动重试
		open: (inputs) => load(inputs),
		load,
		enqueue,
		save: async (input, zh) => {
			const key = resourceBriefKey(input);
			const brief = await getPi().setResourceBrief(key, zh);
			const briefs = { ...get().briefs };
			if (brief) briefs[key] = brief;
			else delete briefs[key];
			set({ briefs });
			if (brief) return;
			for (const fp of attempted) {
				if (fp.startsWith(`${key}\u0000`)) attempted.delete(fp);
			}
			enqueue([input]);
		},
		resetAttempts: () => {
			attempted.clear();
		},
	};
});

/** 列表行合上简介：只用未过期的。 */
export function withBriefs<I extends { id: string; brief?: string }>(
	items: readonly I[],
	briefs: Record<string, ResourceBriefView>,
): I[] {
	return items.map((item) => {
		const brief = briefs[item.id];
		return brief?.fresh ? { ...item, brief: brief.zh } : item;
	});
}

/**
 * 列表用：第一次拿到完整资源表时 open（缺的、过期的进后台补齐），之后列表变了（装了新资源）再 load；返回合上简介的行。
 */
export function useResourceBriefs<I extends { id: string; brief?: string; briefInput?: ResourceBriefInput }>(
	items: readonly I[],
	/** 列表各来源都读完了才开始（免得先拿半张表排一批、再补一批）。 */
	ready: boolean,
): I[] {
	const inputs = items.flatMap((item) => (item.briefInput ? [item.briefInput] : []));
	const signature = inputs
		.map((input) => `${resourceBriefKey(input)}\u0000${input.description}`)
		.join("\u0001");
	const latest = useRef(inputs);
	latest.current = inputs;
	const opened = useRef(false);
	useEffect(() => {
		if (!ready || !signature) return;
		const store = useBriefStore.getState();
		const work = opened.current ? store.load(latest.current) : store.open(latest.current);
		opened.current = true;
		void work.catch(reportFailure);
	}, [ready, signature]);
	const briefs = useBriefStore((s) => s.briefs);
	return useMemo(() => withBriefs(items, briefs), [items, briefs]);
}

/** 刚装好的插件（npm / Git / 本地）按包名找到列表里的那一行，进后台补简介。 */
export async function enqueueInstalledPlugin(packageName: string): Promise<void> {
	await useCatalogStore.getState().refreshConfiguredPackages();
	const records = await getPi().listPluginSources();
	const inputs = (useCatalogStore.getState().configuredPackages ?? []).flatMap((pkg) => {
		const record = records.find((r) => r.installPath === pkg.source);
		return pluginName(pkg, record) === packageName ? [pluginBriefInput(pkg, record)] : [];
	});
	useBriefStore.getState().enqueue(inputs);
}
