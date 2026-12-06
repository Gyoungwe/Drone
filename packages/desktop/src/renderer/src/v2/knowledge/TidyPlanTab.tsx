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
import { FilterPillGroup, InlineBanner, StatusChip, V2Button } from "../primitives";
import { StreamBar } from "../settings/parts";
import { DiffPreviewPane } from "./DiffPreviewPane";

const ALL_CATEGORIES = ["frontmatter", "encoding", "links", "moves", "logseq", "format"] as const;
const DEFAULT_SELECTED = new Set<string>(["frontmatter", "encoding", "links", "moves"]);
const errMsg = (e: unknown) => stripIpcErrorPrefix(e instanceof Error ? e.message : String(e));

export interface TidyPlanTabProps {
	revision: number | null;
	cwd?: string;
	onMutated: () => void;
	autoScan?: boolean;
}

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

function useTidyPlanState(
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

function TidyFileList(props: {
	files: readonly KnowledgeTidyFileChangeView[];
	plan: KnowledgeTidyPlanSummaryView | null;
	selectedPath: string | null;
	excluded: ReadonlySet<string>;
	onSelect: (path: string) => void;
	onToggleExclude: (path: string) => void;
}) {
	const { files, plan, selectedPath, excluded, onSelect, onToggleExclude } = props;
	const t = useT();
	return (
		<div className="v2-kn-tidy-list" data-testid="v2-kn-tidy-file-list">
			<div className="v2-kn-tidy-list-head">
				{t("memoryPage.v2.tidy.affectedFiles", { count: files.length })}
			</div>
			{files.map((file) => (
				<div key={file.path} className={`v2-kn-tidy-file${selectedPath === file.path ? " is-selected" : ""}`}>
					<input
						type="checkbox"
						checked={!excluded.has(file.path)}
						aria-label={file.path}
						onChange={() => onToggleExclude(file.path)}
					/>
					<button type="button" className="v2-kn-tidy-file-btn" onClick={() => onSelect(file.path)}>
						<span className="v2-kn-mono">{file.path}</span>
						<span className="v2-kn-tidy-tags">{file.categories.join(" · ")}</span>
					</button>
				</div>
			))}
			{plan?.moveList && plan.moveList.length > 0 && (
				<div className="v2-kn-moves-box">
					<div className="v2-kn-tidy-list-head">
						{t("memoryPage.v2.tidy.movesTitle", { count: plan.moveList.length })}
					</div>
					{plan.moveList.map((m) => (
						<div key={`${m.from}->${m.to}`} className="v2-kn-move-row">
							<span className="v2-kn-mono">{m.from}</span>
							<span>→</span>
							<span className="v2-kn-mono">{m.to}</span>
						</div>
					))}
				</div>
			)}
		</div>
	);
}

function TidyToolbar(props: {
	busy: boolean;
	revision: number | null;
	categories: Set<string>;
	onToggleCategory: (cat: string) => void;
	onHealthCheck: () => void;
	onGeneratePlan: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-kn-tidy-controls">
			<FilterPillGroup
				mode="multi"
				ariaLabel={t("memoryPage.v2.tidy.catGroupLabel")}
				items={ALL_CATEGORIES.map((cat) => ({
					id: cat,
					label: t(`memoryPage.v2.tidy.cat.${cat}`),
					active: props.categories.has(cat),
				}))}
				onToggle={props.onToggleCategory}
			/>
			<div className="v2-kn-row">
				<V2Button
					size="sm"
					disabled={props.busy}
					onClick={props.onHealthCheck}
					data-testid="v2-kn-health-btn"
				>
					{t("memoryPage.v2.tidy.healthBtn")}
				</V2Button>
				<V2Button
					size="sm"
					variant="primary"
					disabled={props.busy || props.categories.size === 0 || props.revision === null}
					onClick={props.onGeneratePlan}
					data-testid="v2-kn-plan-btn"
				>
					{t("memoryPage.v2.tidy.planBtn")}
				</V2Button>
			</div>
		</div>
	);
}

function TidyHealthBanner({ entries }: { entries: readonly [string, number][] }) {
	const t = useT();
	return (
		<InlineBanner tone={entries.length === 0 ? "ok" : "warn"} testId="v2-kn-health-strip">
			{entries.length === 0 ? (
				<StatusChip tone="ok">{t("memoryPage.v2.tidy.healthClean")}</StatusChip>
			) : (
				<div className="v2-kn-row">
					{entries.map(([key, count]) => (
						<span key={key} className="v2-kn-health-card">
							<span>{key}</span>
							<strong>{count}</strong>
						</span>
					))}
				</div>
			)}
		</InlineBanner>
	);
}

/** 整理预览与体检页签：只读体检计数 + 生成整理方案 + 左侧文件勾选/移动清单 + 右侧实时 Unified Diff 预览 + 原子应用。 */
export function TidyPlanTab({ revision, cwd, onMutated, autoScan = false }: TidyPlanTabProps) {
	const t = useT();
	const s = useTidyPlanState(revision, cwd, onMutated, autoScan);
	const activeFile = s.files.find((f) => f.path === s.selectedPath) ?? s.files[0] ?? null;
	const activeCount = s.files.length - s.excluded.size;
	const healthEntries = Object.entries(s.health?.counts ?? {}).filter(([, count]) => count > 0);
	return (
		<div className="v2-kn-tidy-tab" data-testid="v2-kn-tidy-tab">
			<StreamBar active={s.busy} />
			<TidyToolbar
				busy={s.busy}
				revision={revision}
				categories={s.categories}
				onToggleCategory={s.toggleCategory}
				onHealthCheck={() => void s.runHealthCheck()}
				onGeneratePlan={() => void s.generatePlan()}
			/>
			{s.health && <TidyHealthBanner entries={healthEntries} />}
			{s.error && (
				<p role="alert" className="v2-cap-note">
					{s.error}
				</p>
			)}
			{s.files.length > 0 ? (
				<>
					<div className="v2-kn-tidy-split">
						<TidyFileList
							files={s.files}
							plan={s.plan}
							selectedPath={activeFile?.path ?? null}
							excluded={s.excluded}
							onSelect={s.setSelectedPath}
							onToggleExclude={s.toggleExclude}
						/>
						{activeFile && <DiffPreviewPane {...activeFile} />}
					</div>
					<div className="v2-kn-modal-foot">
						<span className="v2-kn-skel-note">{t("memoryPage.v2.tidy.safeApplyHint")}</span>
						<V2Button
							size="sm"
							variant="primary"
							disabled={s.busy || activeCount <= 0}
							onClick={() => void s.applySelected()}
							data-testid="v2-kn-tidy-apply-btn"
						>
							{t("memoryPage.v2.tidy.applyBtn", { count: activeCount })}
						</V2Button>
					</div>
				</>
			) : (
				<div className="v2-kn-empty">{t("memoryPage.v2.tidy.emptyPlan")}</div>
			)}
		</div>
	);
}
