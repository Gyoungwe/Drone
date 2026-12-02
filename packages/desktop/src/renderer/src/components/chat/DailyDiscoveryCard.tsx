import type { DailyDiscoveryState, KnowledgeOverview } from "@drone/shared";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { type MessageKey, useT } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { StatePanel } from "../ui/StatePanel";

type DailyIdea = DailyDiscoveryState["ideas"][number];
type DailyPaper = DailyDiscoveryState["radar"][number];

export function pickNewDailyIdeas(state: Pick<DailyDiscoveryState, "ideas"> | null): DailyIdea[] {
	return state?.ideas.filter((idea) => idea.status === "new") ?? [];
}

export function pickNewDailyRadar(state: Pick<DailyDiscoveryState, "radar"> | null): DailyPaper[] {
	return state?.radar.filter((paper) => paper.status === "new") ?? [];
}

/** 卡片该显示什么：数据来自知识插件的 daily 路由（每日发现）与 knowledge 路由的 Vault 绑定。 */
export type DailyCardView =
	| { kind: "loading" }
	| { kind: "error"; message: string }
	| { kind: "not-bound" }
	| { kind: "disabled" }
	| { kind: "empty"; reason: MessageKey; lastRunAt: number | null; lastError: string | null }
	| {
			kind: "items";
			ideas: DailyIdea[];
			radar: DailyPaper[];
			lastRunAt: number | null;
			lastError: string | null;
	  };

type Load =
	| { phase: "loading" }
	| { phase: "error"; message: string }
	| { phase: "ready"; bound: boolean; daily: DailyDiscoveryState };

const EMPTY_REASON: Record<string, MessageKey> = {
	"no-new-notes": "home.daily.empty.noNewNotes",
	"radar-no-active-topics": "home.daily.empty.noTopics",
	"radar-connectors-disabled": "home.daily.empty.connectorsOff",
};

export function dailyCardView(load: Load): DailyCardView {
	if (load.phase === "loading") return { kind: "loading" };
	if (load.phase === "error") return { kind: "error", message: load.message };
	const { daily } = load;
	if (!load.bound || daily.lastOutcome?.kind === "not-bound") return { kind: "not-bound" };
	const ideas = pickNewDailyIdeas(daily);
	const radar = pickNewDailyRadar(daily);
	const meta = { lastRunAt: daily.lastRunAt, lastError: daily.lastError ?? null };
	if (ideas.length > 0 || radar.length > 0) return { kind: "items", ideas, radar, ...meta };
	if (!daily.enabled) return { kind: "disabled" };
	const reason =
		daily.lastRunAt == null
			? "home.daily.empty.neverRan"
			: (EMPTY_REASON[daily.lastOutcome?.kind ?? ""] ?? "home.daily.empty.nothingNew");
	return { kind: "empty", reason, ...meta };
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function useDailyDiscovery(cwd: string | null) {
	const [load, setLoad] = useState<Load>({ phase: "loading" });
	const [attempt, setAttempt] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: attempt is the retry trigger
	useEffect(() => {
		let live = true;
		setLoad({ phase: "loading" });
		const pi = getPi();
		void Promise.all([
			pi.invokeKnowledge({ operation: "overview", input: { cwd } }),
			pi.invokeDaily({ operation: "state" }),
		])
			.then(([overview, daily]) => {
				if (!live) return;
				const bound = Boolean((overview as KnowledgeOverview).binding);
				setLoad({ phase: "ready", bound, daily: daily as DailyDiscoveryState });
			})
			.catch((error: unknown) => {
				if (live) setLoad({ phase: "error", message: errorText(error) });
			});
		return () => {
			live = false;
		};
	}, [cwd, attempt]);
	const retry = useCallback(() => setAttempt((value) => value + 1), []);
	return { view: dailyCardView(load), retry };
}

function formatRunTime(at: number, language: "zh" | "en"): string {
	return new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en-US", {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	}).format(at);
}

function ItemList({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="min-w-0">
			<h3 className="text-[11px] font-medium text-ink-faint">{title}</h3>
			<ul className="mt-2 space-y-3">{children}</ul>
		</section>
	);
}

function IdeaItem({ idea }: { idea: DailyIdea }) {
	return (
		<li className="min-w-0">
			<p className="text-[13px] leading-5 font-medium text-ink">{idea.title}</p>
			{idea.idea && <p className="mt-1 line-clamp-2 text-[12px] leading-[18px] text-ink-dim">{idea.idea}</p>}
		</li>
	);
}

function PaperItem({ paper }: { paper: DailyPaper }) {
	const byline = [paper.authors.slice(0, 2).join(", "), paper.year ?? ""].filter(Boolean).join(" · ");
	return (
		<li className="min-w-0">
			<p className="text-[13px] leading-5 font-medium text-ink">{paper.title}</p>
			{(byline || paper.matchedTopicTitles.length > 0) && (
				<p className="mt-1 truncate text-[12px] leading-[18px] text-ink-dim">
					{[byline, paper.matchedTopicTitles.slice(0, 2).join("、")].filter(Boolean).join(" — ")}
				</p>
			)}
		</li>
	);
}

function Items({ view }: { view: Extract<DailyCardView, { kind: "items" }> }) {
	const t = useT();
	const columns = view.ideas.length > 0 && view.radar.length > 0 ? "sm:grid-cols-2" : "";
	return (
		<div className={`grid grid-cols-1 gap-6 ${columns}`}>
			{view.ideas.length > 0 && (
				<ItemList title={t("home.daily.ideas", { count: view.ideas.length })}>
					{view.ideas.slice(0, 3).map((idea) => (
						<IdeaItem key={idea.id} idea={idea} />
					))}
				</ItemList>
			)}
			{view.radar.length > 0 && (
				<ItemList title={t("home.daily.radar", { count: view.radar.length })}>
					{view.radar.slice(0, 3).map((paper) => (
						<PaperItem key={paper.id} paper={paper} />
					))}
				</ItemList>
			)}
		</div>
	);
}

function LinkButton({ label, onClick }: { label: string; onClick: () => void }) {
	return (
		<button
			type="button"
			className="rounded-md px-2 py-1 text-[12px] font-medium text-ink-2 hover:bg-hover hover:text-ink"
			onClick={onClick}
		>
			{label}
		</button>
	);
}

function Body({
	view,
	retry,
	openKnowledge,
}: {
	view: DailyCardView;
	retry: () => void;
	openKnowledge: () => void;
}) {
	const t = useT();
	if (view.kind === "items") return <Items view={view} />;
	if (view.kind === "loading") return <StatePanel compact kind="loading" title={t("home.daily.loading")} />;
	if (view.kind === "error")
		return (
			<StatePanel
				compact
				kind="error"
				title={t("home.daily.error")}
				hint={view.message}
				action={<LinkButton label={t("home.daily.retry")} onClick={retry} />}
			/>
		);
	if (view.kind === "not-bound")
		return (
			<StatePanel
				compact
				title={t("home.daily.notBound")}
				hint={t("home.daily.notBoundHint")}
				action={
					<LinkButton
						label={t("home.daily.bind")}
						onClick={() => useSettingsStore.getState().openWith("knowledge")}
					/>
				}
			/>
		);
	if (view.kind === "disabled")
		return (
			<StatePanel
				compact
				title={t("home.daily.disabled")}
				hint={t("home.daily.disabledHint")}
				action={<LinkButton label={t("home.daily.open")} onClick={openKnowledge} />}
			/>
		);
	return <StatePanel compact title={t("home.daily.empty.title")} hint={t(view.reason)} />;
}

/** #33：首页「今日发现」卡片，放在时间区上方；数据只读，处理（保存 / 忽略）在知识库里做。 */
export function DailyDiscoveryCard({ language }: { language: "zh" | "en" }) {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd);
	const { view, retry } = useDailyDiscovery(cwd);
	const openKnowledge = () => useKnowledgeStore.getState().open({ cwd, sessionId: null, tab: "overview" });
	const meta = view.kind === "items" || view.kind === "empty" ? view : null;
	return (
		<article
			className="w-full max-w-[720px] rounded-[14px] border border-border bg-surface px-5 py-4 text-left shadow-soft"
			data-testid="home-daily-discovery"
			data-state={view.kind}
			aria-labelledby="home-daily-title"
		>
			<header className="mb-3 flex items-center gap-3">
				<div className="min-w-0 flex-1">
					<h2 id="home-daily-title" className="text-[15px] leading-[22px] font-semibold text-ink">
						{t("home.daily.title")}
					</h2>
					<p className="text-[11px] leading-4 text-ink-faint tabular-nums">
						{meta?.lastRunAt
							? t("home.daily.lastRun", { time: formatRunTime(meta.lastRunAt, language) })
							: t("home.daily.subtitle")}
					</p>
				</div>
				{view.kind === "items" && <LinkButton label={t("home.daily.open")} onClick={openKnowledge} />}
			</header>
			{meta?.lastError && (
				<p className="mb-3 rounded-md bg-warn-bg px-3 py-2 text-[12px] text-warn" role="status">
					{t("home.daily.lastError", { error: meta.lastError })}
				</p>
			)}
			<Body view={view} retry={retry} openKnowledge={openKnowledge} />
		</article>
	);
}
