import type { DecisionModelSettings, VaultCategoryView } from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useI18nStore } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { startBotSession } from "../bot-session";
import { V2Button } from "../primitives";
import { DeepTidyFormBody } from "./DeepTidyFormSections";
import {
	buildClusterPreview,
	buildDeepTidyPrompt,
	type DeepTidyEngine,
	type DeepTidyGoalKey,
	type DeepTidyScope,
	estimateVaultScale,
	resolveDecisionEngineInfo,
} from "./deep-tidy-helpers";
import type { KbDocument } from "./types";

export interface VaultDeepContentTidyModalProps {
	docs: readonly KbDocument[];
	categories?: readonly VaultCategoryView[];
	cwd: string | null;
	onClose: () => void;
}

const DEFAULT_GOALS: DeepTidyGoalKey[] = ["merge-fragments", "extract-overview", "unify-terms"];

function useJevSettings() {
	const [jev, setJev] = useState<DecisionModelSettings | null>(null);
	const [jevLoading, setJevLoading] = useState(true);
	useEffect(() => {
		let live = true;
		const pi = getPi() as Partial<ReturnType<typeof getPi>> & {
			getJevSettings?: () => Promise<DecisionModelSettings>;
		};
		const loader = pi.getDecisionModelSettings ?? pi.getJevSettings;
		if (typeof loader !== "function") return setJevLoading(false);
		void loader()
			.then((res) => live && setJev(res))
			.catch(() => live && setJev(null))
			.finally(() => live && setJevLoading(false));
		return () => {
			live = false;
		};
	}, []);
	return { jev, jevLoading };
}

function DeepTidyDialogFooter(props: {
	isEn: boolean;
	showPreview: boolean;
	busy: boolean;
	canSubmit: boolean;
	onTogglePreview: () => void;
	onClose: () => void;
	onDispatch: () => void;
}) {
	return (
		<>
			<V2Button
				size="sm"
				variant="secondary"
				onClick={props.onTogglePreview}
				data-testid="v2-kn-deep-tidy-preview-btn"
			>
				{props.showPreview
					? props.isEn
						? "Hide Preflight"
						: "收起预检清单"
					: props.isEn
						? "Run Preflight Clusters"
						: "生成分簇预检"}
			</V2Button>
			<V2Button size="sm" variant="secondary" onClick={props.onClose}>
				{props.isEn ? "Cancel" : "取消"}
			</V2Button>
			<V2Button
				size="sm"
				variant="primary"
				disabled={props.busy || !props.canSubmit}
				onClick={props.onDispatch}
				data-testid="v2-kn-deep-tidy-submit"
			>
				{props.busy
					? props.isEn
						? "Dispatching…"
						: "正在派发…"
					: props.isEn
						? "Start Deep Consolidation"
						: "派发深度整理任务"}
			</V2Button>
		</>
	);
}

function useDeepTidyState(
	docs: VaultDeepContentTidyModalProps["docs"],
	categories: VaultDeepContentTidyModalProps["categories"],
	cwd: string | null,
	isEn: boolean,
	onClose: () => void,
) {
	const [engine, setEngine] = useState<DeepTidyEngine>("jev-cluster");
	const [scope, setScope] = useState<DeepTidyScope>("all");
	const [subdir, setSubdir] = useState("");
	const [goals, setGoals] = useState<ReadonlySet<DeepTidyGoalKey>>(() => new Set(DEFAULT_GOALS));
	const { jev, jevLoading } = useJevSettings();
	const [showPreview, setShowPreview] = useState(false);
	const [busy, setBusy] = useState(false);

	const scopedDocs = useMemo(() => {
		const prefix = subdir.trim().replaceAll(/^\/+|\/+$/gu, "");
		if (scope !== "subdir" || !prefix) return docs;
		return docs.filter((d) => d.id.startsWith(`${prefix}/`) || d.title.includes(prefix));
	}, [docs, scope, subdir]);
	const estimate = useMemo(() => estimateVaultScale(scopedDocs), [scopedDocs]);
	const clusters = useMemo(() => buildClusterPreview(scopedDocs), [scopedDocs]);
	const decisionEngine = useMemo(() => resolveDecisionEngineInfo(jev, isEn), [jev, isEn]);
	const toggleGoal = (key: DeepTidyGoalKey) =>
		setGoals((prev) => {
			const next = new Set(prev);
			next.has(key) ? next.delete(key) : next.add(key);
			return next;
		});
	const dispatchTidy = async () => {
		if (busy || goals.size === 0) return;
		setBusy(true);
		try {
			const prompt = buildDeepTidyPrompt({
				engine,
				scope,
				subdir,
				goals,
				estimate,
				clusters,
				categories,
				decisionEngine,
				isEn,
			});
			const sessionId = await startBotSession("knowledge", cwd);
			if (sessionId) {
				await getPi().prompt(sessionId, prompt);
				onClose();
			}
		} catch (e) {
			pushToast("error", "memoryPage.errors.unknown", e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};
	return {
		engine,
		setEngine,
		scope,
		setScope,
		subdir,
		setSubdir,
		goals,
		toggleGoal,
		estimate,
		clusters,
		decisionEngine,
		decisionLoading: jevLoading,
		showPreview,
		setShowPreview,
		busy,
		dispatchTidy,
	};
}

/** 深度内容整理弹窗：评估 Token 规模、Jev 聚类预检与 SOP 派发（统一 EditorialModal）。 */
export function VaultDeepContentTidyModal({
	docs,
	categories,
	cwd,
	onClose,
}: VaultDeepContentTidyModalProps) {
	const isEn = useI18nStore((s) => s.language === "en");
	const s = useDeepTidyState(docs, categories, cwd, isEn, onClose);
	return (
		<EditorialModal
			open
			size="lg"
			title={isEn ? "Deep Content Consolidation" : "深度内容整理（精读重组）"}
			subtitle={
				isEn
					? "Deep-reads full note bodies to merge fragmented topics, deduplicate notes, and draft structured chapters (consumes significant model tokens)."
					: "深度内容整理会逐篇通读正文以识别重复笔记、合并碎片主题并提炼结构化章节（将消耗较多模型 Token）。"
			}
			onClose={s.busy ? undefined : onClose}
			testId="v2-kn-deep-tidy-modal"
			footer={
				<DeepTidyDialogFooter
					isEn={isEn}
					showPreview={s.showPreview}
					busy={s.busy}
					canSubmit={s.goals.size > 0}
					onTogglePreview={() => s.setShowPreview((v) => !v)}
					onClose={onClose}
					onDispatch={() => void s.dispatchTidy()}
				/>
			}
		>
			<DeepTidyFormBody
				isEn={isEn}
				engine={s.engine}
				setEngine={s.setEngine}
				scope={s.scope}
				setScope={s.setScope}
				subdir={s.subdir}
				setSubdir={s.setSubdir}
				goals={s.goals}
				toggleGoal={s.toggleGoal}
				estimate={s.estimate}
				clusters={s.clusters}
				decisionEngine={s.decisionEngine}
				decisionLoading={s.decisionLoading}
				showPreview={s.showPreview}
			/>
		</EditorialModal>
	);
}
