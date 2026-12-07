import { basenameOf, localResourceHref } from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { Fold, StatusChip, V2Button } from "../primitives";
import {
	extractProvenanceFromMessages,
	formatShortHash,
	isSafeExternalHttpUrl,
	matchesProvenanceQuery,
	mergeProvenanceChains,
	PROVENANCE_GRAPH_REL_PATH,
	type ProvenanceCapsule,
	type ProvenanceChain,
	type ProvenanceHypothesis,
	type ProvenanceLiterature,
	parseProvenanceJsonl,
	resolveLiteratureUrl,
} from "./provenance-inspector-model";
import "./phase4-workbench.css";

type T = ReturnType<typeof useT>;

function ledgerStatusLabel(status: ProvenanceHypothesis["ledgerStatus"], t: T): string {
	switch (status) {
		case "supported":
			return t("message.v2.phase4.provenance.statusSupported");
		case "negative":
			return t("message.v2.phase4.provenance.statusNegative");
		case "refuted":
			return t("message.v2.phase4.provenance.statusRefuted");
		default:
			return t("message.v2.phase4.provenance.statusPending");
	}
}

function CapsuleTier({ capsule, cwd, t }: { capsule: ProvenanceCapsule; cwd: string | null; t: T }) {
	const openPreview = useUiStore((s) => s.openResourcePreview);
	const scriptHref = capsule.scriptPath ? localResourceHref(capsule.scriptPath) : undefined;
	const tableHref = capsule.tablePath ? localResourceHref(capsule.tablePath) : undefined;
	const openLocal = (href: string | undefined, path: string, fragment?: string) => {
		if (!href) return;
		openPreview({ href, fragment, label: basenameOf(path), cwd: cwd ?? undefined, confineToCwd: true });
	};
	return (
		<div className="v2-prov-tier" data-testid="v2-prov-tier-capsule">
			<span className="v2-prov-tier-label">{t("message.v2.phase4.provenance.tierCapsule")}</span>
			<span className="v2-prov-meta-row">
				<span>{capsule.runId}</span>
				{capsule.manifestSha256 && (
					<span title={capsule.manifestSha256}>sha:{formatShortHash(capsule.manifestSha256)}</span>
				)}
			</span>
			{(scriptHref || tableHref) && (
				<div className="v2-prov-actions">
					{scriptHref && capsule.scriptPath && (
						<V2Button
							variant="secondary"
							size="xs"
							data-testid="v2-prov-open-script"
							onClick={() => openLocal(scriptHref, capsule.scriptPath ?? "")}
						>
							{t("message.v2.phase4.provenance.openScript")} · {basenameOf(capsule.scriptPath)}
						</V2Button>
					)}
					{tableHref && capsule.tablePath && (
						<V2Button
							variant="secondary"
							size="xs"
							data-testid="v2-prov-open-table"
							onClick={() =>
								openLocal(
									tableHref,
									capsule.tablePath ?? "",
									capsule.rowRef ? `L${capsule.rowRef}` : undefined,
								)
							}
						>
							{t("message.v2.phase4.provenance.openTable")}
							{capsule.rowRef
								? ` (${t("message.v2.phase4.provenance.rowLabel", { row: capsule.rowRef })})`
								: ""}
						</V2Button>
					)}
				</div>
			)}
		</div>
	);
}

function HypothesisTier({
	hypothesis,
	cwd,
	t,
}: {
	hypothesis: ProvenanceHypothesis;
	cwd: string | null;
	t: T;
}) {
	const openPreview = useUiStore((s) => s.openResourcePreview);
	const planHref = hypothesis.planPath ? localResourceHref(hypothesis.planPath) : undefined;
	return (
		<div className="v2-prov-tier" data-testid="v2-prov-tier-hypothesis">
			<span className="v2-prov-tier-label">{t("message.v2.phase4.provenance.tierHypothesis")}</span>
			<span className="v2-prov-meta-row">
				<span>{hypothesis.hypothesisId}</span>
				{hypothesis.planSha256 && (
					<span title={hypothesis.planSha256}>plan:{formatShortHash(hypothesis.planSha256)}</span>
				)}
				<StatusChip tone={hypothesis.ledgerStatus === "supported" ? "ok" : "idle"}>
					{ledgerStatusLabel(hypothesis.ledgerStatus, t)}
				</StatusChip>
			</span>
			{hypothesis.title && <span>{hypothesis.title}</span>}
			{planHref && hypothesis.planPath && (
				<div className="v2-prov-actions">
					<V2Button
						variant="secondary"
						size="xs"
						onClick={() =>
							openPreview({
								href: planHref,
								label: basenameOf(hypothesis.planPath ?? ""),
								cwd: cwd ?? undefined,
								confineToCwd: true,
							})
						}
					>
						{t("message.v2.phase4.provenance.openPlan")}
					</V2Button>
				</div>
			)}
		</div>
	);
}

function LiteratureTier({
	literature,
	cwd,
	t,
}: {
	literature: ProvenanceLiterature;
	cwd: string | null;
	t: T;
}) {
	const openLiteratureReader = useUiStore((s) => s.openLiteratureReader);
	const safePdfPath =
		literature.pdfPath && localResourceHref(literature.pdfPath) ? literature.pdfPath : undefined;
	const rawExternal = resolveLiteratureUrl(literature);
	const externalUrl = rawExternal && isSafeExternalHttpUrl(rawExternal) ? rawExternal : null;
	const idLabel = literature.doi
		? `DOI:${literature.doi}`
		: literature.pmid
			? `PMID:${literature.pmid}`
			: undefined;
	const handleOpen = () => {
		if (safePdfPath) {
			openLiteratureReader({
				path: safePdfPath,
				title: literature.title,
				page: literature.page,
				cwd: cwd ?? undefined,
			});
			return;
		}
		if (externalUrl) void getPi().openExternal(externalUrl);
	};
	return (
		<div className="v2-prov-tier" data-testid="v2-prov-tier-literature">
			<span className="v2-prov-tier-label">{t("message.v2.phase4.provenance.tierLiterature")}</span>
			<span className="v2-prov-meta-row">
				{idLabel && <span>{idLabel}</span>}
				{literature.section && <span>{literature.section}</span>}
			</span>
			{literature.excerpt && <blockquote className="v2-prov-excerpt">{literature.excerpt}</blockquote>}
			{(safePdfPath || externalUrl) && (
				<div className="v2-prov-actions">
					<V2Button variant="secondary" size="xs" data-testid="v2-prov-open-literature" onClick={handleOpen}>
						{safePdfPath
							? t("message.v2.phase4.provenance.openLiterature")
							: t("message.v2.phase4.provenance.openExternal")}
					</V2Button>
				</div>
			)}
		</div>
	);
}

function ProvenanceChainCard({
	chain,
	defaultOpen,
	cwd,
	t,
}: {
	chain: ProvenanceChain;
	defaultOpen: boolean;
	cwd: string | null;
	t: T;
}) {
	return (
		<Fold
			className="v2-prov-card"
			defaultOpen={defaultOpen}
			testId="v2-prov-chain"
			summary={
				<span className="v2-prov-summary">
					<span className="v2-prov-claim-text">{chain.claim.text}</span>
					<span className="v2-prov-meta-row">
						{chain.claim.metric && <span>{chain.claim.metric}</span>}
						{chain.claim.location && <span>{chain.claim.location}</span>}
					</span>
				</span>
			}
		>
			<div className="v2-prov-tiers">
				<div className="v2-prov-tier" data-testid="v2-prov-tier-claim">
					<span className="v2-prov-tier-label">{t("message.v2.phase4.provenance.tierClaim")}</span>
					<span>{chain.claim.text}</span>
				</div>
				{chain.capsule && <CapsuleTier capsule={chain.capsule} cwd={cwd} t={t} />}
				{chain.hypothesis && <HypothesisTier hypothesis={chain.hypothesis} cwd={cwd} t={t} />}
				{chain.literature && <LiteratureTier literature={chain.literature} cwd={cwd} t={t} />}
			</div>
		</Fold>
	);
}

/** 读取工作区 `.pi/drone/inquiry/provenance-graph.jsonl` 并与当前会话工具结果合并。 */
export function useProvenanceChains(
	extraChains?: readonly ProvenanceChain[],
	skipFetch = false,
): readonly ProvenanceChain[] {
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const cwd = useSessionsStore((s) => s.cwd);
	const messages = useTranscriptStore((s) => selectTranscript(s, activeSessionId).messages);
	const [workspaceChains, setWorkspaceChains] = useState<ProvenanceChain[]>([]);

	useEffect(() => {
		if (skipFetch || !cwd) {
			setWorkspaceChains([]);
			return;
		}
		let live = true;
		const pi = getPi();
		if (typeof pi.previewFile !== "function") return;
		void pi
			.previewFile(PROVENANCE_GRAPH_REL_PATH, cwd, true, true)
			.then((res) => {
				if (!live) return;
				setWorkspaceChains(res.text ? parseProvenanceJsonl(res.text) : []);
			})
			.catch(() => {
				if (live) setWorkspaceChains([]);
			});
		return () => {
			live = false;
		};
	}, [cwd, skipFetch]);

	return useMemo(() => {
		if (skipFetch && extraChains) return extraChains;
		const fromTools = extractProvenanceFromMessages(messages);
		const merged = mergeProvenanceChains(fromTools, workspaceChains);
		return extraChains?.length ? mergeProvenanceChains(extraChains, merged) : merged;
	}, [messages, workspaceChains, extraChains, skipFetch]);
}

/**
 * Phase 4：四位一体证据溯源核查台（桌面端同平面右栏，零浮动遮罩）。
 * 串联：① 文稿/图表断言 ↔ ② 分析胶囊与数据行 ↔ ③ 课题假设与冻结方案 ↔ ④ 源文献命题段落。
 */
export function ClaimEvidenceInspector({ chains: propChains }: { chains?: readonly ProvenanceChain[] } = {}) {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd);
	const chains = useProvenanceChains(propChains, propChains !== undefined);
	const [query, setQuery] = useState("");
	const visible = useMemo(
		() => (query.trim() ? chains.filter((item) => matchesProvenanceQuery(item, query)) : chains),
		[chains, query],
	);

	if (chains.length === 0) {
		return (
			<p className="v2-sync-empty" data-testid="v2-prov-empty">
				{t("message.v2.phase4.provenance.empty")}
			</p>
		);
	}

	return (
		<div className="v2-prov" data-testid="v2-claim-evidence-inspector">
			{chains.length > 2 && (
				<input
					type="search"
					className="v2-prov-filter"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					placeholder={t("message.v2.phase4.provenance.filterPlaceholder")}
					aria-label={t("message.v2.phase4.provenance.filterPlaceholder")}
				/>
			)}
			{visible.map((chain, index) => (
				<ProvenanceChainCard key={chain.id} chain={chain} defaultOpen={index === 0} cwd={cwd} t={t} />
			))}
		</div>
	);
}
