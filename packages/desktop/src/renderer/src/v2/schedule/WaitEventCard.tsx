import type { BotSummary, WaitRecord } from "@drone/shared";
import MarkdownRender from "markstream-react";
import { useState } from "react";
import { useT } from "../../i18n";
import { BotMark } from "./ScheduleParts";
import { shortWhen, waitDeadlineMs } from "./schedule-model";
import "./wait-card.css";

const baseName = (path: string) => path.split(/[\\/]/u).findLast(Boolean) ?? path;

const TITLE_PREFIX_RE = /^(?:【[^】]{1,20}】|\[[^\]]{1,20}\]|#+\s*|\d+[.)、]\s*)+/u;
const BOILERPLATE_PREFIX_RE = /^(?:执行(?:昨天|今天|之前)?排定的任务[：:]\s*|定时任务[：:]\s*)/u;
const STEP_SPLIT_RE = /(?:[。.]\s*(?:执行步骤|具体步骤|步骤)[：:]|\s+1[.)、]\s+)/u;

/**
 * 从可能包含多段 Markdown 指令的 prompt 中提炼简洁的单行事件标题，并判断是否需要展开详情。
 */
export function extractWaitTitle(prompt: string): { title: string; hasDetails: boolean } {
	const trimmed = prompt.trim();
	const lines = trimmed
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter(Boolean);
	const firstLine = lines[0] ?? trimmed;
	let candidate = firstLine.replace(TITLE_PREFIX_RE, "").trim();
	candidate = candidate.replace(BOILERPLATE_PREFIX_RE, "").trim();
	const beforeSteps = candidate.split(STEP_SPLIT_RE)[0]?.trim() ?? candidate;
	const clean = (beforeSteps || candidate || firstLine).replaceAll(/[*_`]/gu, "").trim();
	const maxLen = 76;
	const title = clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
	const hasDetails =
		lines.length > 1 ||
		trimmed.length > clean.length + 12 ||
		/(?:^|\s)(?:[-*]|\d+\.)\s+/u.test(trimmed) ||
		/[`*#]/u.test(trimmed);
	return { title, hasDetails };
}

export interface WaitRowEnv {
	now: number;
	triggering: ReadonlySet<string>;
	cancelling: ReadonlySet<string>;
	onTriggerNow: (wait: WaitRecord) => void;
	onReschedule: (wait: WaitRecord) => void;
	onCancel: (wait: WaitRecord) => void;
}

/**
 * 一条结构化的一次性定时 / 事件等待卡片：
 * 提炼单行标题 + 徽章 + 元数据，长指令默认折叠并在展开后用 Markdown 渲染；
 * 右侧配齐「立即触发 / 修改时间 / 取消」控制按钮。
 */
export function WaitEventCard({ wait, bot, env }: { wait: WaitRecord; bot?: BotSummary; env: WaitRowEnv }) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const due = waitDeadlineMs(wait);
	const badgeKey = wait.eventTopic ? "schedule.v2.waitEvent" : "schedule.v2.waitOneShot";
	const { title, hasDetails } = extractWaitTitle(wait.prompt);
	const triggering = env.triggering.has(wait.id);
	const cancelling = env.cancelling.has(wait.id);
	const busy = triggering || cancelling;

	return (
		<div className="v2-cap-item v2-sch-row" data-testid="v2-schedule-wait-row">
			<div className="v2-cap-row is-top">
				{bot && <BotMark bot={bot} on={bot.enabled} />}
				<div className="v2-cap-main">
					<div className="v2-cap-title">
						<span className="v2-cap-name" data-testid="v2-wait-title">
							{title}
						</span>
						<span className="v2-sch-chip">{t(badgeKey)}</span>
						<span className="v2-sch-chip" title={wait.projectDir}>
							{wait.projectDir ? baseName(wait.projectDir) : t("schedule.v2.daily")}
						</span>
					</div>
					<div className="v2-sch-meta tabular-nums">
						<span>
							{t("schedule.v2.runner")}
							<strong>{bot?.name ?? wait.botId}</strong>
						</span>
						{due !== null && (
							<>
								<span className="v2-sch-sep">·</span>
								<span>{t("schedule.v2.waitDue", { when: shortWhen(due, env.now) })}</span>
							</>
						)}
						{wait.eventTopic && (
							<>
								<span className="v2-sch-sep">·</span>
								<span>{t("schedule.v2.waitTopic", { topic: wait.eventTopic })}</span>
							</>
						)}
					</div>
					{hasDetails && (
						<>
							<button
								type="button"
								className="v2-sch-wait-toggle"
								aria-expanded={expanded}
								onClick={() => setExpanded((v) => !v)}
							>
								{t(expanded ? "schedule.v2.waitHideDetails" : "schedule.v2.waitShowDetails")}
							</button>
							{expanded && (
								<div className="v2-sch-md-body" data-testid="v2-wait-md-body">
									<MarkdownRender content={wait.prompt} final fade={false} deferNodesUntilVisible={false} />
								</div>
							)}
						</>
					)}
				</div>
				<div className="v2-cap-actions">
					<button type="button" className="v2-cap-btn" disabled={busy} onClick={() => env.onTriggerNow(wait)}>
						{triggering ? t("schedule.v2.waitTriggering") : t("schedule.v2.waitTriggerNow")}
					</button>
					<button type="button" className="v2-cap-btn" disabled={busy} onClick={() => env.onReschedule(wait)}>
						{t("schedule.v2.waitReschedule")}
					</button>
					<button type="button" className="v2-cap-danger" disabled={busy} onClick={() => env.onCancel(wait)}>
						{cancelling ? t("schedule.v2.waitCancelling") : t("schedule.v2.waitCancel")}
					</button>
				</div>
			</div>
		</div>
	);
}
