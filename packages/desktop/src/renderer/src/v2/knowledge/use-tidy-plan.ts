import type {
	KnowledgeHealthView,
	KnowledgeTidyFileChangeView,
	KnowledgeTidyFilesPageView,
	KnowledgeTidyPlanSummaryView,
} from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { pushToast } from "../../stores/toasts";

export const ALL_TIDY_CATEGORIES = ["frontmatter", "encoding", "links", "moves", "logseq", "format"] as const;
const DEFAULT_SELECTED = new Set<string>(["frontmatter", "encoding", "links", "moves"]);
const errMsg = (e: unknown) => stripIpcErrorPrefix(e instanceof Error ? e.message : String(e));

function toggleInSet(prev: Set<string>, key: string): Set<string> {
	const next = new Set(prev);
	next.has(key) ? next.delete(key) : next.add(key);
	return next;
}

async function executeTidyApply(
	planId: string,
	revision: number,
	exclude: readonly string[],
	scope: { cwd?: string },
	fallbackCount: number,
): Promise<number> {
	const res = (await getPi().knowledgeAct({
		action: "tidyApply",
		input: { revision, planId, exclude },
		...scope,
	})) as { items?: Array<{ status: string }> };
	return res?.items?.filter((i) => i.status === "applied" || i.status === "written").length ?? fallbackCount;
}

function useLoadInitialPlan(
	revision: number | null,
	cwd: string | undefined,
	setPlan: (p: KnowledgeTidyPlanSummaryView) => void,
	loadPlanFiles: (planId: string, rev: number) => Promise<void>,
) {
	useEffect(() => {
		if (revision === null) return;
		let live = true;
		void getPi()
			.knowledgeRead({ query: "tidyPlans", input: { revision }, ...(cwd ? { cwd } : {}) })
			.then(async (plans) => {
				const latest = Array.isArray(plans)
					? (plans[0] as KnowledgeTidyPlanSummaryView | undefined)
					: undefined;
				if (!live || !latest?.id) return;
				setPlan(latest);
				await loadPlanFiles(latest.id, revision);
			})
			.catch(() => undefined);
		return () => {
			live = false;
		};
	}, [revision, cwd, setPlan, loadPlanFiles]);
}

interface TidyUiState {
	health: KnowledgeHealthView | null;
	categories: Set<string>;
	plan: KnowledgeTidyPlanSummaryView | null;
	files: KnowledgeTidyFileChangeView[];
	selectedPath: string | null;
	excluded: Set<string>;
	busy: boolean;
	error: string | null;
}

function useTidyActions(
	st: TidyUiState,
	patch: (p: Partial<TidyUiState>) => void,
	revision: number | null,
	scope: { cwd?: string },
	loadPlanFiles: (planId: string, rev: number) => Promise<void>,
	onMutated: () => void,
) {
	const t = useT();
	const run = async (work: () => Promise<void>) => {
		patch({ busy: true, error: null });
		try {
			await work();
		} catch (e) {
			patch({ error: errMsg(e) });
		} finally {
			patch({ busy: false });
		}
	};
	const runHealthCheck = () =>
		run(async () => {
			const res = await getPi().knowledgeAct({ action: "healthCheck", input: { limit: 50 }, ...scope });
			patch({ health: res as KnowledgeHealthView });
		});
	const generatePlan = () =>
		revision === null || st.categories.size === 0
			? Promise.resolve()
			: run(async () => {
					const res = (await getPi().knowledgeAct({
						action: "createTidyPlan",
						input: { categories: [...st.categories] },
						...scope,
					})) as KnowledgeTidyPlanSummaryView;
					patch({ plan: res });
					if (res?.id) await loadPlanFiles(res.id, revision);
				});
	const applySelected = () =>
		!st.plan?.id || revision === null
			? Promise.resolve()
			: run(async () => {
					const fallback = st.files.length - st.excluded.size;
					const count = await executeTidyApply(
						st.plan?.id ?? "",
						revision,
						[...st.excluded],
						scope,
						fallback,
					);
					pushToast(
						"info",
						"memoryPage.v2.tidy.appliedToast",
						t("memoryPage.v2.tidy.appliedDetail", { count }),
					);
					patch({ plan: null, files: [], selectedPath: null });
					onMutated();
				});
	return { runHealthCheck, generatePlan, applySelected };
}

function useAutoScanPlan(
	autoScan: boolean,
	revision: number | null,
	cwd: string | undefined,
	patch: (p: Partial<TidyUiState>) => void,
	loadPlanFiles: (planId: string, rev: number) => Promise<void>,
) {
	const triggered = useRef(false);
	useEffect(() => {
		if (!autoScan || revision === null || triggered.current) return;
		triggered.current = true;
		let live = true;
		const scope = cwd ? { cwd } : {};
		patch({ busy: true, error: null });
		void Promise.allSettled([
			getPi().knowledgeAct({ action: "healthCheck", input: { limit: 50 }, ...scope }),
			getPi().knowledgeAct({
				action: "createTidyPlan",
				input: { categories: [...DEFAULT_SELECTED] },
				...scope,
			}),
		])
			.then(async ([healthRes, planRes]) => {
				if (!live) return;
				if (healthRes.status === "fulfilled" && healthRes.value) {
					patch({ health: healthRes.value as KnowledgeHealthView });
				}
				if (planRes.status === "fulfilled" && planRes.value) {
					const plan = planRes.value as KnowledgeTidyPlanSummaryView;
					patch({ plan });
					if (plan?.id) await loadPlanFiles(plan.id, revision);
				} else if (planRes.status === "rejected") {
					patch({ error: errMsg(planRes.reason) });
				}
			})
			.finally(() => {
				if (live) patch({ busy: false });
			});
		return () => {
			live = false;
		};
	}, [autoScan, revision, cwd, patch, loadPlanFiles]);
}

export function useTidyPlanState(
	revision: number | null,
	cwd: string | undefined,
	onMutated: () => void,
	autoScan = false,
) {
	const [st, setSt] = useState<TidyUiState>(() => ({
		health: null,
		categories: new Set(DEFAULT_SELECTED),
		plan: null,
		files: [],
		selectedPath: null,
		excluded: new Set(),
		busy: false,
		error: null,
	}));
	const patch = useCallback((p: Partial<TidyUiState>) => setSt((prev) => ({ ...prev, ...p })), []);
	const scope = cwd ? { cwd } : {};
	const loadPlanFiles = useCallback(
		async (planId: string, rev: number) => {
			const page = (await getPi().knowledgeRead({
				query: "tidyFiles",
				input: { revision: rev, planId, offset: 0, limit: 50 },
				...(cwd ? { cwd } : {}),
			})) as KnowledgeTidyFilesPageView;
			const items = Array.isArray(page?.items) ? page.items : [];
			patch({ files: items, selectedPath: items[0]?.path ?? null, excluded: new Set() });
		},
		[cwd, patch],
	);
	const setPlan = useCallback((plan: KnowledgeTidyPlanSummaryView) => patch({ plan }), [patch]);
	useLoadInitialPlan(autoScan ? null : revision, cwd, setPlan, loadPlanFiles);
	useAutoScanPlan(autoScan, revision, cwd, patch, loadPlanFiles);
	const actions = useTidyActions(st, patch, revision, scope, loadPlanFiles, onMutated);
	return {
		...st,
		...actions,
		setSelectedPath: (selectedPath: string | null) => patch({ selectedPath }),
		toggleCategory: (cat: string) => setSt((p) => ({ ...p, categories: toggleInSet(p.categories, cat) })),
		toggleExclude: (path: string) => setSt((p) => ({ ...p, excluded: toggleInSet(p.excluded, path) })),
	};
}
