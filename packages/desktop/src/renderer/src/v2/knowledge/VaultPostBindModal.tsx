import type { KnowledgeHealthView, KnowledgeSkeletonResult, VaultOverviewView } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { startBotSession } from "../bot-session";
import { V2Button } from "../primitives";
import { StatusChip, StreamBar } from "../settings/parts";

export type PostBindStrategy = "skeleton" | "tidy" | "mode-b" | "ant";

export interface VaultPostBindModalProps {
	vaultPath: string;
	onClose: () => void;
	onMutated: () => void;
	onEnterTidy: () => void;
	onEnterModeB?: () => void;
}

interface QuickSummary {
	label: string;
	noteCount: number;
	missingSkeleton: number;
	issueCount: number;
	pendingReviews: number;
	loading: boolean;
}

const errMsg = (e: unknown) => stripIpcErrorPrefix(e instanceof Error ? e.message : String(e));
const tailName = (p: string) =>
	p
		.replace(/[\\/]+$/, "")
		.split(/[\\/]/)
		.at(-1) || p;
const countIssues = (h: KnowledgeHealthView | null) =>
	!h
		? 0
		: typeof h.total === "number"
			? h.total
			: Object.values(h.counts ?? {}).reduce((a, n) => a + (typeof n === "number" ? n : 0), 0);

const INITIAL_SUMMARY: Omit<QuickSummary, "label"> = {
	noteCount: 0,
	missingSkeleton: 0,
	issueCount: 0,
	pendingReviews: 0,
	loading: true,
};

async function fetchQuickSummary(vaultPath: string, cwd?: string): Promise<Omit<QuickSummary, "loading">> {
	const pi = getPi();
	const scope = cwd ? { cwd } : {};
	const act = typeof pi.knowledgeAct === "function" ? pi.knowledgeAct.bind(pi) : null;
	const [ovRes, skelRes, healthRes] = await Promise.allSettled([
		pi.knowledgeRead({ query: "overview", ...scope }),
		act ? act({ action: "initSkeleton", input: { vaultRoot: vaultPath, dryRun: true }, ...scope }) : null,
		act ? act({ action: "healthCheck", input: { limit: 50 }, ...scope }) : null,
	]);
	const ov = ovRes.status === "fulfilled" ? (ovRes.value as VaultOverviewView | null) : null;
	const skel = skelRes.status === "fulfilled" ? (skelRes.value as KnowledgeSkeletonResult | null) : null;
	const health = healthRes.status === "fulfilled" ? (healthRes.value as KnowledgeHealthView | null) : null;
	const rev = ov?.binding?.revision;
	const r =
		typeof rev === "number"
			? ((await pi
					.knowledgeRead({ query: "reviews", input: { revision: rev, limit: 20 }, ...scope })
					.catch(() => null)) as { items?: unknown[] } | null)
			: null;
	return {
		label: ov?.binding?.label || tailName(vaultPath),
		noteCount: ov?.index?.noteCount ?? 0,
		missingSkeleton: skel?.items?.filter((i) => i.status === "will-create").length ?? skel?.createdCount ?? 0,
		issueCount: countIssues(health),
		pendingReviews: Array.isArray(r?.items) ? r.items.length : 0,
	};
}

function useQuickSummary(vaultPath: string, cwd?: string): QuickSummary {
	const [summary, setSummary] = useState<QuickSummary>(() => ({
		label: tailName(vaultPath),
		...INITIAL_SUMMARY,
	}));
	useEffect(() => {
		let live = true;
		setSummary((prev) => ({ ...prev, loading: true }));
		void fetchQuickSummary(vaultPath, cwd).then((next) => {
			if (live) setSummary({ ...next, loading: false });
		});
		return () => {
			live = false;
		};
	}, [vaultPath, cwd]);
	return summary;
}

function SummaryStrip({ summary }: { summary: QuickSummary }) {
	const t = useT();
	const stats = [
		[t("memoryPage.v2.postBind.statNotes"), summary.noteCount],
		[t("memoryPage.v2.postBind.statSkeleton"), summary.missingSkeleton],
		[t("memoryPage.v2.postBind.statIssues"), summary.issueCount],
		[t("memoryPage.v2.postBind.statReviews"), summary.pendingReviews],
	] as const;
	return (
		<div className="v2-kn-post-bind-summary" data-testid="v2-kn-post-bind-summary">
			<div className="v2-kn-post-bind-vault">
				<span className="v2-kn-mono">{summary.label}</span>
				{summary.loading && <span className="v2-kn-skel-note">{t("memoryPage.v2.postBind.scanning")}</span>}
			</div>
			<div className="v2-kn-post-bind-stats">
				{stats.map(([label, val]) => (
					<span key={label} className="v2-kn-post-bind-stat">
						<span>{label}</span>
						<strong>{val}</strong>
					</span>
				))}
			</div>
		</div>
	);
}

function StrategyCardGroup({
	value,
	missingSkeleton,
	onChange,
}: {
	value: PostBindStrategy;
	missingSkeleton: number;
	onChange: (next: PostBindStrategy) => void;
}) {
	const t = useT();
	const skelBadge =
		missingSkeleton > 0
			? t("memoryPage.v2.postBind.optSkeletonMissing", { count: missingSkeleton })
			: t("memoryPage.v2.postBind.optSkeletonReady");
	const options: Array<[PostBindStrategy, string, string, string?, ("ok" | "idle")?]> = [
		[
			"skeleton",
			t("memoryPage.v2.postBind.optSkeletonTitle"),
			t("memoryPage.v2.postBind.optSkeletonDesc"),
			skelBadge,
			missingSkeleton > 0 ? "ok" : "idle",
		],
		[
			"tidy",
			t("memoryPage.v2.postBind.optTidyTitle"),
			t("memoryPage.v2.postBind.optTidyDesc"),
			t("memoryPage.v2.postBind.recommendedBadge"),
			"ok",
		],
		[
			"mode-b",
			t("memoryPage.v2.postBind.optModeBTitle"),
			t("memoryPage.v2.postBind.optModeBDesc"),
			t("memoryPage.v2.postBind.modeBBadge"),
			"ok",
		],
		["ant", t("memoryPage.v2.postBind.optAntTitle"), t("memoryPage.v2.postBind.optAntDesc")],
	];
	return (
		<fieldset className="v2-kn-strategy-group">
			<legend className="v2-kn-strategy-legend">{t("memoryPage.v2.postBind.legend")}</legend>
			<div className="v2-kn-strategy-list">
				{options.map(([id, title, desc, badge, tone]) => (
					<label
						key={id}
						className={`v2-kn-strategy-card${value === id ? " is-selected" : ""}`}
						data-testid={`v2-kn-post-bind-opt-${id}`}
					>
						<input
							type="radio"
							name="vault-post-bind-strategy"
							value={id}
							checked={value === id}
							onChange={() => onChange(id)}
						/>
						<span className="v2-kn-strategy-copy">
							<span className="v2-kn-strategy-head">
								<span className="v2-kn-strategy-title">{title}</span>
								{badge && <StatusChip tone={tone ?? "idle"}>{badge}</StatusChip>}
							</span>
							<span className="v2-kn-strategy-desc">{desc}</span>
						</span>
					</label>
				))}
			</div>
		</fieldset>
	);
}

async function executePostBindStrategy(
	strategy: Exclude<PostBindStrategy, "tidy" | "mode-b">,
	vaultPath: string,
	cwd: string | undefined,
	t: ReturnType<typeof useT>,
	onMutated: () => void,
): Promise<void> {
	if (strategy === "skeleton") {
		const res = (await getPi().knowledgeAct({
			action: "initSkeleton",
			input: { vaultRoot: vaultPath, dryRun: false },
			...(cwd ? { cwd } : {}),
		})) as KnowledgeSkeletonResult;
		pushToast(
			"info",
			"memoryPage.v2.vaultUi.skeletonDoneToast",
			t("memoryPage.v2.vaultUi.skeletonDoneDetail", {
				created: res?.createdCount ?? 0,
				kept: res?.keptCount ?? 0,
			}),
		);
		onMutated();
		return;
	}
	await startBotSession("knowledge", cwd ?? null);
}

/** 绑定知识库后立即弹出的「体检与整理方式」向导弹窗。 */
export function VaultPostBindModal({
	vaultPath,
	onClose,
	onMutated,
	onEnterTidy,
	onEnterModeB,
}: VaultPostBindModalProps) {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd) || undefined;
	const summary = useQuickSummary(vaultPath, cwd);
	const [strategy, setStrategy] = useState<PostBindStrategy>("tidy");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const handleConfirm = async () => {
		if (strategy === "tidy") return onEnterTidy();
		if (strategy === "mode-b") return (onEnterModeB ?? onEnterTidy)();
		setBusy(true);
		setError(null);
		try {
			await executePostBindStrategy(strategy, vaultPath, cwd, t, onMutated);
			onClose();
		} catch (e) {
			setError(errMsg(e));
		} finally {
			setBusy(false);
		}
	};

	const confirmKey =
		strategy === "skeleton"
			? "memoryPage.v2.postBind.confirmSkeleton"
			: strategy === "mode-b"
				? "memoryPage.v2.postBind.confirmModeB"
				: strategy === "ant"
					? "memoryPage.v2.postBind.confirmAnt"
					: "memoryPage.v2.postBind.confirmTidy";

	return (
		<EditorialModal
			open
			size="lg"
			tone="ok"
			showTopAccentBar
			title={t("memoryPage.v2.postBind.title")}
			subtitle={t("memoryPage.v2.postBind.subtitle")}
			onClose={onClose}
			onSubmit={() => void handleConfirm()}
			testId="v2-kn-post-bind-modal"
		>
			<div className="v2-kn-post-bind-body">
				<StreamBar active={summary.loading || busy} />
				<SummaryStrip summary={summary} />
				<StrategyCardGroup
					value={strategy}
					missingSkeleton={summary.missingSkeleton}
					onChange={setStrategy}
				/>
				{error && (
					<p role="alert" className="v2-cap-note">
						{error}
					</p>
				)}
				<div className="v2-kn-modal-foot">
					<V2Button size="sm" disabled={busy} onClick={onClose} data-testid="v2-kn-post-bind-later">
						{t("memoryPage.v2.postBind.laterBtn")}
					</V2Button>
					<V2Button
						type="submit"
						size="sm"
						variant="primary"
						disabled={busy}
						data-testid="v2-kn-post-bind-confirm"
					>
						{busy ? t("memoryPage.v2.postBind.runningBtn") : t(confirmKey)}
					</V2Button>
				</div>
			</div>
		</EditorialModal>
	);
}
