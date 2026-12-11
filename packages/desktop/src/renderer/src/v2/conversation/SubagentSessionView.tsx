import type { DeliveredFile, ProcessSegment, UIMessage } from "@drone/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { MessageList } from "../../components/chat/MessageList";
import { SubagentAvatar } from "../../components/chat/SubagentAvatar";
import { avatarStateForRunUi } from "../../components/chat/subagent-avatar";
import { useT } from "../../i18n";
import { formatErrorMessage } from "../../lib/format";
import { useSessionsStore } from "../../stores/sessions";
import {
	type ActiveSubagentView,
	selectParentLifecycleRuns,
	useSubagentSessionsStore,
} from "../../stores/subagent-sessions";
import { pushToast } from "../../stores/toasts";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { SteeringBubble } from "../blocks/SteeringBubble";
import { InlineBanner, MetaTag, StatusChip, V2Button } from "../primitives";
import { askTrashConfirm } from "../product-confirms";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import { DeliverablesSection } from "./DeliverablesSection";
import { ProcessBlock } from "./ProcessBlock";
import { deriveRun } from "./process-model";
import { PreviewPaneHeader, SidePaneContent } from "./SidePane";
import { formatSubagentDuration } from "./SubagentDispatchCardSections";
import { SubagentHandoffCard } from "./SubagentHandoffCard";
import { type SubagentSendMode, SubagentSessionComposer } from "./SubagentSessionComposer";
import {
	asSubagentTimestamp,
	isSubagentActive,
	isSubagentResumable,
	resolveSubagentLifecycleState,
	subagentLifecycleLabel,
	subagentLifecycleTone,
} from "./subagent-lifecycle-view";
import { V2TurnFooter } from "./V2TurnFooter";
import { WithheldNote } from "./WithheldNote";
import { withheldKind } from "./withheld";
import "./subagent-session-view.css";

function renderWithheld(message: UIMessage) {
	const kind = withheldKind(message);
	return kind ? <WithheldNote kind={kind} /> : undefined;
}

function renderDeliveries(files: DeliveredFile[], sid: string | null) {
	return <DeliverablesSection files={files} sessionId={sid} confirmTrash={askTrashConfirm} />;
}

function SubagentElapsedMetrics({
	running,
	startedAt,
	durationMs,
	stepCount,
}: {
	running: boolean;
	startedAt?: number;
	durationMs?: number;
	stepCount?: number;
}) {
	const t = useT();
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		if (!running || startedAt == null) return;
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [running, startedAt]);
	const elapsedMs = running && startedAt != null ? Math.max(0, now - startedAt) : durationMs;
	return (
		<span className="v2-subsession-metrics">
			{stepCount != null && stepCount > 0 && t("subagentActivity.steps", { count: stepCount })}
			{elapsedMs != null &&
				`${stepCount != null && stepCount > 0 ? " · " : ""}${formatSubagentDuration(elapsedMs)}`}
		</span>
	);
}

function SubagentSessionHeader({
	model,
	parentTitle,
	stopping,
	onBack,
	onStop,
}: {
	model: ReturnType<typeof useSubagentSessionModel>;
	parentTitle: string;
	stopping: boolean;
	onBack: () => void;
	onStop: () => void;
}) {
	const t = useT();
	const canStop =
		model.resumable && (model.lifecycleState === "running" || model.lifecycleState === "blocked");
	const avatarState = avatarStateForRunUi(
		model.resolvedRun?.status ?? (model.runningNow ? "running" : "done"),
	);
	return (
		<div className="v2-subsession-head" data-testid="subagent-session-header">
			<V2Button
				variant="ghost"
				size="sm"
				className="v2-subsession-back"
				data-testid="subagent-back-to-parent"
				onClick={onBack}
			>
				← {t("subagentActivity.backToParent")}
			</V2Button>
			<span className="v2-subsession-crumb" title={parentTitle}>
				{parentTitle}
			</span>
			<span className="v2-subsession-sep" aria-hidden="true">
				/
			</span>
			<span className="v2-subsession-identity">
				<SubagentAvatar name={model.botName} state={avatarState} />
				<strong className="v2-subsession-name">{model.botName}</strong>
				<MetaTag>{t("subagentActivity.childBadge")}</MetaTag>
			</span>
			<StatusChip tone={subagentLifecycleTone(model.lifecycleState)}>
				{subagentLifecycleLabel(model.lifecycleState, t)}
			</StatusChip>
			<SubagentElapsedMetrics
				running={model.runningNow}
				startedAt={model.startedAt}
				durationMs={model.durationMs}
				stepCount={model.resolvedRun?.stepCount}
			/>
			{canStop && (
				<V2Button
					variant="destructive"
					size="xs"
					className="v2-subsession-stop"
					data-testid="subagent-stop-button"
					disabled={stopping}
					onClick={onStop}
				>
					{stopping ? t("subagentActivity.stopping") : t("subagentActivity.stopChild")}
				</V2Button>
			)}
		</div>
	);
}

const noopInspect = () => undefined;

function useSubagentSessionModel(active: ActiveSubagentView) {
	const lifecycleRuns = useSubagentSessionsStore((s) => selectParentLifecycleRuns(s, active.parentSessionId));
	const sessionMeta = useSubagentSessionsStore((s) => s.sessionMetaById[active.childSessionId]);
	const loading = useSubagentSessionsStore((s) => s.loadingChildId === active.childSessionId);
	const loadError = useSubagentSessionsStore((s) => s.loadError);
	const childTranscript = useTranscriptStore((s) => selectTranscript(s, active.childSessionId));

	const resolvedRun = useMemo(() => {
		const live = lifecycleRuns.find(
			(item) =>
				(active.runId && item.runId === active.runId) ||
				item.childSessionId === active.childSessionId ||
				item.sessionId === active.childSessionId,
		);
		if (!live) return active.run;
		return active.run ? { ...active.run, ...live } : live;
	}, [lifecycleRuns, active.runId, active.childSessionId, active.run]);

	const lifecycleState = resolvedRun
		? resolveSubagentLifecycleState(resolvedRun)
		: childTranscript.agentActive
			? "running"
			: sessionMeta?.readOnly
				? "completed"
				: "running";
	const resumable = isSubagentResumable(resolvedRun, sessionMeta, childTranscript.agentActive);
	const runningNow =
		(resolvedRun ? isSubagentActive(resolvedRun) : childTranscript.agentActive) && !sessionMeta?.readOnly;
	const startedAt = asSubagentTimestamp(resolvedRun?.startedAt ?? sessionMeta?.createdAt);
	return {
		resolvedRun,
		lifecycleState,
		resumable,
		runningNow,
		loading,
		loadError,
		childTranscript,
		startedAt,
		durationMs: resolvedRun?.durationMs,
		botName: resolvedRun?.botName ?? resolvedRun?.to ?? active.botName,
	};
}

function useEscapeBack(onBack: () => void): void {
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
			if (document.querySelector("dialog[open], [popover]:popover-open")) return;
			event.preventDefault();
			onBack();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [onBack]);
}

function SubagentSessionBody({
	childSessionId,
	cwd,
	model,
	onSend,
	onBack,
}: {
	childSessionId: string;
	cwd: string | null;
	model: ReturnType<typeof useSubagentSessionModel>;
	onSend: (text: string, mode: SubagentSendMode) => Promise<void>;
	onBack: () => void;
}) {
	const t = useT();
	const renderProcess = useCallback(
		(row: ProcessSegment) => {
			const derived = deriveRun(row);
			return (
				<>
					<ProcessBlock run={derived} onInspect={noopInspect} />
					{derived.artifacts.length > 0 && renderDeliveries(derived.artifacts, childSessionId)}
				</>
			);
		},
		[childSessionId],
	);
	const renderTurnFooter = useCallback(
		(info: Omit<Parameters<typeof V2TurnFooter>[0], "onOpenContext">) => (
			<V2TurnFooter {...info} onOpenContext={noopInspect} />
		),
		[],
	);
	const pendingFollowUpCount = model.childTranscript.pendingMessages.filter(
		(item) => item.kind === "followUp",
	).length;
	return (
		<div className="v2-convo-main v2-subsession-main">
			{model.loadError && (
				<div className="v2-subsession-banner-wrap">
					<InlineBanner tone="err" testId="subagent-load-error">
						{model.loadError}
					</InlineBanner>
				</div>
			)}
			{model.loading && model.childTranscript.messages.length === 0 && !model.childTranscript.streaming && (
				<div className="v2-subsession-loading" role="status" aria-live="polite">
					<StatusChip tone="working">{t("subagentActivity.loadingChild")}</StatusChip>
				</div>
			)}
			<div className="v2-convo-list v2-subsession-list">
				<MessageList
					sessionId={childSessionId}
					renderProcess={renderProcess}
					renderMessage={renderWithheld}
					renderDeliveries={renderDeliveries}
					renderTurnFooter={renderTurnFooter}
					confirmTrash={askTrashConfirm}
					showCopyAction={false}
					showForkAction={false}
				/>
			</div>
			{model.resolvedRun && (
				<div className="v2-subsession-handoff-wrap">
					<SubagentHandoffCard run={model.resolvedRun} cwd={cwd} />
				</div>
			)}
			<div className="v2-convo-foot v2-subsession-foot">
				<SteeringBubble items={model.childTranscript.pendingMessages} />
				<SubagentSessionComposer
					botName={model.botName}
					resumable={model.resumable}
					lifecycleState={model.lifecycleState}
					pendingFollowUpCount={pendingFollowUpCount}
					onSend={onSend}
					onBack={onBack}
				/>
			</div>
		</div>
	);
}

/**
 * 附属可读可编辑子会话主视图（同平面切换，零遮罩、不污染左侧普通项目列表）。
 */
export function SubagentSessionView({
	active,
	parentTitle,
}: {
	active: ActiveSubagentView;
	parentTitle: string;
}) {
	const cwd = useSessionsStore((s) => s.cwd);
	const preview = useUiStore((s) => s.resourcePreview);
	const clearPreview = useUiStore((s) => s.clearResourcePreview);
	const model = useSubagentSessionModel(active);
	const [stopping, setStopping] = useState(false);

	const handleBack = useCallback(() => {
		useUiStore.getState().clearResourcePreview();
		useSubagentSessionsStore.getState().closeChildView();
	}, []);
	useEscapeBack(handleBack);

	const handleSend = useCallback(async (text: string, mode: SubagentSendMode) => {
		await useSubagentSessionsStore.getState().sendMessage(text, mode);
	}, []);

	const handleStop = useCallback(async () => {
		setStopping(true);
		try {
			await useSubagentSessionsStore.getState().stopChild();
		} catch (error) {
			pushToast("warning", "subagentActivity.stopFailed", formatErrorMessage(error));
		} finally {
			setStopping(false);
		}
	}, []);

	return (
		<WorkbenchShell
			testId="v2-subagent-session"
			className="v2-convo v2-subsession"
			sideOpen={Boolean(preview)}
			onSideOpenChange={(open) => {
				if (!open) clearPreview();
			}}
			sideHeader={preview ? <PreviewPaneHeader target={preview} onBack={clearPreview} /> : undefined}
			side={preview ? <SidePaneContent run={null} /> : undefined}
			header={
				<SubagentSessionHeader
					model={model}
					parentTitle={parentTitle}
					stopping={stopping}
					onBack={handleBack}
					onStop={() => void handleStop()}
				/>
			}
		>
			<SubagentSessionBody
				childSessionId={active.childSessionId}
				cwd={cwd}
				model={model}
				onSend={handleSend}
				onBack={handleBack}
			/>
		</WorkbenchShell>
	);
}
