import { messagesToUIMessages, type UIMessage } from "@drone/shared";
import MarkdownRender from "markstream-react";
import { useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { BotAvatar, type BotRing, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { HandoffCard } from "../../components/bots/HandoffCard";
import { useHandoff } from "../../components/bots/use-handoff";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import type { BotChainGroup, ChainNode } from "./chain-trajectory";

export function chainNodeTone(node: ChainNode): string {
	if (node.verdict === "pass") return "is-pass";
	if (node.verdict === "issue") return "is-issue";
	if (node.verdict === "blocked" || node.status === "error") return "is-blocked";
	if (node.status === "running") return "is-running";
	return "is-done";
}

export function chainNodeRing(node: ChainNode): BotRing {
	if (node.status === "running") return "working";
	if (node.status === "error" || node.verdict === "blocked") return "failed";
	if (node.verdict === "issue") return "waiting";
	return "none";
}

export function chainNodeStatusLabel(node: ChainNode, t: ReturnType<typeof useT>): string {
	if (node.verdict) return t(`handoffs.verdict.${node.verdict}`);
	if (node.status === "running") return t("message.subagent.running");
	if (node.status === "error") return t("message.subagent.failed");
	return t("message.subagent.done");
}

function NodeHandoffBlock({ handoffId, running }: { handoffId: string; running: boolean }) {
	const handoff = useHandoff(handoffId);
	return <HandoffCard handoff={handoff} running={running} />;
}

function SubagentTranscriptSection({ sessionFile }: { sessionFile: string }) {
	const t = useT();
	const [messages, setMessages] = useState<UIMessage[] | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		setError(null);
		const pi = getPi();
		if (typeof pi.peekSubagentMessages !== "function") {
			setMessages([]);
			setLoading(false);
			return;
		}
		void pi
			.peekSubagentMessages(sessionFile)
			.then((raw) => {
				if (!cancelled) setMessages(messagesToUIMessages(raw));
			})
			.catch((err) => {
				if (!cancelled) setError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [sessionFile]);

	const items = useMemo(
		() => (messages ?? []).filter((m) => m.kind === "assistant" || m.kind === "error"),
		[messages],
	);

	if (loading && !items.length) {
		return <p className="v2-chain-modal-muted">{t("message.subagent.loadingTranscript")}</p>;
	}
	if (error && !items.length) {
		return (
			<p className="v2-chain-modal-err">
				{t("message.subagent.transcriptError")}: {error}
			</p>
		);
	}
	if (!items.length) return <p className="v2-chain-modal-muted">{t("message.subagent.noTranscript")}</p>;
	return (
		<div className="v2-chain-transcript" data-testid="v2-chain-inspector-transcript">
			{items.map((msg) =>
				msg.kind === "assistant" ? (
					<div key={msg.id} className="v2-chain-turn">
						{msg.tools.length > 0 && (
							<div className="v2-chain-tools">
								{msg.tools.map((tool) => (
									<span key={tool.key} className={`v2-chain-tool-pill is-${tool.state}`}>
										{tool.name}
									</span>
								))}
							</div>
						)}
						{msg.text.trim() && (
							<div className="markdown-body select-text">
								<MarkdownRender content={msg.text} final fade={false} deferNodesUntilVisible={false} />
							</div>
						)}
					</div>
				) : msg.kind === "error" ? (
					<p key={msg.id} className="v2-chain-modal-err">
						{msg.error.detail ?? msg.error.titleKey}
					</p>
				) : null,
			)}
		</div>
	);
}

export interface BotChainInspectorModalProps {
	groups: readonly BotChainGroup[];
	initialBotId: string;
	initialRunId?: string;
	onClose: () => void;
}

function InspectorTabs({
	groups,
	activeGroup,
	roundIdx,
	onSelectBot,
	onSelectRound,
	t,
}: {
	groups: readonly BotChainGroup[];
	activeGroup: BotChainGroup;
	roundIdx: number;
	onSelectBot: (botId: string, latestIdx: number) => void;
	onSelectRound: (idx: number) => void;
	t: ReturnType<typeof useT>;
}) {
	return (
		<>
			{groups.length > 1 && (
				<div className="v2-chain-switcher" role="tablist" aria-label={t("message.v2.panel.chainTitle")}>
					{groups.map((g) => (
						<button
							key={g.botId}
							type="button"
							role="tab"
							aria-selected={g.botId === activeGroup.botId}
							className={`v2-chain-tab${g.botId === activeGroup.botId ? " is-active" : ""}`}
							onClick={() => onSelectBot(g.botId, Math.max(0, g.nodes.length - 1))}
						>
							<span>{g.botId}</span>
							<span className="v2-chain-tab-count">×{g.count}</span>
						</button>
					))}
				</div>
			)}
			{activeGroup.nodes.length > 1 && (
				<div className="v2-chain-rounds" role="tablist" aria-label={t("message.v2.panel.chainRoundsLabel")}>
					{activeGroup.nodes.map((node, idx) => (
						<button
							key={node.id}
							type="button"
							role="tab"
							aria-selected={idx === roundIdx}
							className={`v2-chain-round-btn${idx === roundIdx ? " is-active" : ""}`}
							data-testid="v2-chain-round-tab"
							onClick={() => onSelectRound(idx)}
						>
							{t("message.v2.panel.chainRoundItem", { n: idx + 1 })}
						</button>
					))}
				</div>
			)}
		</>
	);
}

function InspectorBody({
	activeNode,
	avatarKind,
	t,
}: {
	activeNode: ChainNode;
	avatarKind: ReturnType<typeof resolveBotAvatar>;
	t: ReturnType<typeof useT>;
}) {
	const tone = chainNodeTone(activeNode);
	const statusLabel = chainNodeStatusLabel(activeNode, t);
	const reportText =
		activeNode.output || activeNode.summary || (activeNode.status !== "running" ? activeNode.statusText : "");
	return (
		<>
			<div className="v2-chain-brief-card">
				<div className="v2-chain-brief-head">
					<BotAvatar kind={avatarKind} size={24} ring={chainNodeRing(activeNode)} />
					<span className="v2-chain-brief-route">
						{activeNode.from} → {activeNode.to}
					</span>
					<span className={`v2-chain-verdict ${tone}`}>{statusLabel}</span>
				</div>
				<p className="v2-chain-brief-text">
					{activeNode.task || activeNode.statusText || t("message.v2.panel.chainNoTask")}
				</p>
			</div>
			{activeNode.sessionFile && (
				<section className="v2-chain-modal-sec">
					<h4 className="v2-chain-modal-sec-title">{t("message.v2.panel.chainTranscriptTitle")}</h4>
					<SubagentTranscriptSection sessionFile={activeNode.sessionFile} />
				</section>
			)}
			{activeNode.handoffId && (
				<section className="v2-chain-modal-sec">
					<h4 className="v2-chain-modal-sec-title">{t("handoffs.card.title")}</h4>
					<NodeHandoffBlock handoffId={activeNode.handoffId} running={activeNode.status === "running"} />
				</section>
			)}
			{reportText && (
				<section className="v2-chain-modal-sec">
					<h4 className="v2-chain-modal-sec-title">{t("message.v2.panel.chainReportTitle")}</h4>
					<div className="v2-chain-report-body" data-testid="v2-chain-inspector-report">
						<div className="markdown-body select-text">
							<MarkdownRender content={reportText} final fade={false} deferNodesUntilVisible={false} />
						</div>
					</div>
				</section>
			)}
		</>
	);
}

/** 右栏 Bot 联动交互抽屉弹窗：按 Bot / 轮次切换查看派发简报、子会话交互过程与交接回报全文。 */
export function BotChainInspectorModal({
	groups,
	initialBotId,
	initialRunId,
	onClose,
}: BotChainInspectorModalProps) {
	const t = useT();
	const botRows = useBotsStore((s) => s.rows);
	const [botId, setBotId] = useState(initialBotId);
	const activeGroup = groups.find((g) => g.botId === botId) ?? groups[0];
	const initialIndex = useMemo(() => {
		if (!activeGroup) return 0;
		if (initialRunId && activeGroup.botId === initialBotId) {
			const idx = activeGroup.nodes.findIndex((n) => n.runId === initialRunId || n.id === initialRunId);
			if (idx >= 0) return idx;
		}
		return Math.max(0, activeGroup.nodes.length - 1);
	}, [activeGroup, initialBotId, initialRunId]);
	const [roundIdx, setRoundIdx] = useState(initialIndex);
	useEffect(() => setRoundIdx(initialIndex), [initialIndex]);

	if (!activeGroup) return null;
	const activeNode = activeGroup.nodes[roundIdx] ?? activeGroup.latest;
	const matchedAvatar = botRows.find(
		(r) => r.bot.id === activeGroup.botId || r.bot.name === activeGroup.botId,
	)?.bot.avatar;

	return (
		<EditorialModal
			open
			size="lg"
			title={t("message.v2.panel.chainInspectorTitle", { bot: activeGroup.botId })}
			subtitle={t("message.v2.panel.chainInspectorSubtitle", { count: activeGroup.count })}
			onClose={onClose}
			actions={[{ label: t("common.close"), variant: "primary", autoFocus: true, onClick: onClose }]}
		>
			<div className="v2-chain-modal" data-testid="v2-chain-inspector-modal">
				<InspectorTabs
					groups={groups}
					activeGroup={activeGroup}
					roundIdx={roundIdx}
					onSelectBot={(id, idx) => {
						setBotId(id);
						setRoundIdx(idx);
					}}
					onSelectRound={setRoundIdx}
					t={t}
				/>
				<InspectorBody
					activeNode={activeNode}
					avatarKind={resolveBotAvatar(matchedAvatar, activeNode.to)}
					t={t}
				/>
			</div>
		</EditorialModal>
	);
}
