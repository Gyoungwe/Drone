import type { PermissionAnswer, PermissionRequest } from "@drone/shared";
import { useMemo } from "react";
import { BotConfirmPreview } from "../../components/session/BotConfirmPreview";
import { useApprovalDock } from "../../components/session/use-approval-dock";
import { useT } from "../../i18n";
import { toPermissionView } from "../permission-view";
import { StatusChip, V2Button } from "../primitives";
import { PopupText } from "./PopupText";

type T = ReturnType<typeof useT>;

/** 按钮行：拒绝 + 三种记法；快捷键照旧（Esc / A / S / Enter），只放在悬停提示里，不占按钮版面。 */
function PermissionActions({
	request,
	botConfirm,
	onRespond,
	onViewRun,
	t,
}: {
	request: PermissionRequest;
	botConfirm: boolean;
	onRespond: (answer: PermissionAnswer) => void;
	onViewRun?: () => void;
	t: T;
}) {
	const sessionLabel =
		request.sessionScope === "ssh-host-routine"
			? t("permission.allowSessionSshHost")
			: t("permission.allowSession");
	const sessionHint =
		request.sessionScope === "ssh-host-routine"
			? t("permission.allowSessionSshHostHint")
			: t("permission.allowSessionHint");
	if (botConfirm)
		return (
			<div className="v2-perm-actions">
				<V2Button size="sm" variant="secondary" title="Esc" onClick={() => onRespond("deny")}>
					{t("bots.dock.deny")}
				</V2Button>
				<V2Button size="sm" variant="primary" onClick={() => onRespond("allow")}>
					{t("bots.dock.allow")}
				</V2Button>
			</div>
		);
	if (request.explicit)
		return (
			<div className="v2-perm-actions">
				<V2Button size="sm" variant="secondary" title="Esc" onClick={() => onRespond("deny")}>
					{t("permission.deny")}
				</V2Button>
				<V2Button size="sm" variant="primary" title="Enter" onClick={() => onRespond("allow")}>
					{t("permission.allow")}
				</V2Button>
			</div>
		);
	return (
		<div className="v2-perm-actions">
			{onViewRun && (
				<V2Button size="sm" variant="ghost" className="mr-auto" onClick={onViewRun}>
					{t("permission.viewRun")}
				</V2Button>
			)}
			<V2Button size="sm" variant="secondary" title="Esc" onClick={() => onRespond("deny")}>
				{t("permission.deny")}
			</V2Button>
			{!request.sessionOnly && (
				<V2Button
					size="sm"
					variant="secondary"
					title={`${t("permission.allowAlwaysHint")} · A`}
					onClick={() => onRespond("allowAlways")}
				>
					{t("permission.allowAlways")}
				</V2Button>
			)}
			<V2Button
				size="sm"
				variant="secondary"
				title={`${sessionHint} · S`}
				onClick={() => onRespond("allowSession")}
			>
				{sessionLabel}
			</V2Button>
			<V2Button size="sm" variant="primary" title="Enter" onClick={() => onRespond("allow")}>
				{t("permission.allowOnce")}
			</V2Button>
		</div>
	);
}

/** 卡片头：状态点 + 「需要你确认」+ 来源标签 + 排队数。 */
function PermissionHead({ agent, queueCount, t }: { agent?: string; queueCount: number; t: T }) {
	return (
		<header className="v2-perm-head">
			<span className="v2-dot v2-dot-warn" aria-hidden="true" />
			<span className="v2-perm-eyebrow">{t("workbench.v2Popup.needsYou")}</span>
			{agent && <StatusChip tone="idle">{t("workbench.v2Popup.fromAgent", { agent })}</StatusChip>}
			{queueCount > 0 && (
				<span className="v2-perm-queue">{t("workbench.v2Popup.queued", { count: queueCount })}</span>
			)}
		</header>
	);
}

/**
 * V2 权限请求卡（主区底部）：把「工具: 规则」标题和原始正文拆成
 * 动作标题 → 说明（轻量 Markdown，不可逆提示先读到）→ 实际命令 / 路径 → 记住的规则，按钮行在右下。
 * 状态与应答链与旧审批坞同一个 useApprovalDock。
 */
export function PermissionCard({ sessionId }: { sessionId: string | null }) {
	const t = useT();
	const { shown, leaving, error, respond, botConfirm, sourceRun, queueCount, cardRef, flash, viewRun } =
		useApprovalDock(sessionId);
	const view = useMemo(() => (shown ? toPermissionView(shown) : null), [shown]);
	if (!shown || !view) return null;
	const agent = sourceRun?.agent ?? view.agent;
	return (
		<div className="v2-perm-slot">
			<section
				key={shown.id}
				ref={cardRef}
				role="dialog"
				aria-modal="true"
				aria-label={t(`workbench.v2Popup.action.${view.action}`)}
				data-testid="v2-permission-card"
				className={`v2-pop v2-perm ${leaving ? "is-leaving" : ""} ${flash ? "is-flash" : ""}`}
			>
				<PermissionHead agent={agent} queueCount={queueCount} t={t} />
				<h3 className="v2-perm-title">{view.heading ?? t(`workbench.v2Popup.action.${view.action}`)}</h3>
				{view.taskSummary && (
					<p className="v2-perm-notes">
						{t("permission.botTask", { agent: agent ?? "", task: view.taskSummary })}
					</p>
				)}
				{view.notes && <PopupText text={view.notes} className="v2-perm-notes" />}
				{view.subject && <pre className="v2-code-block v2-perm-subject">{view.subject}</pre>}
				{view.rule && (
					<p className="v2-perm-rule">
						{t("workbench.v2Popup.rule")} <code className="v2-code-inline">{view.rule}</code>
					</p>
				)}
				{botConfirm && sessionId && <BotConfirmPreview sessionId={sessionId} {...botConfirm} />}
				{error && (
					<p className="v2-perm-error" role="alert">
						{error}
					</p>
				)}
				<PermissionActions
					request={shown}
					botConfirm={!!botConfirm}
					onRespond={(answer) => void respond(answer)}
					onViewRun={viewRun}
					t={t}
				/>
			</section>
		</div>
	);
}
