import {
	basenameOf,
	collectDeliveries,
	messagesToUIMessages,
	type SessionMeta,
	type UIMessage,
} from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useTranscriptStore } from "../../stores/transcript";
import type { Live } from "./project-model";
import { enterSession } from "./project-space-actions";
import { tocFromJsonl } from "./session-jsonl-toc";

/**
 * 项目空间「会话目录」（T805c）：按时间段（进行中 / 今天 / 近 7 天 / 更早）分组导航，
 * 以及单个会话的对话目录（每轮提问 #1、#2… 与交付文件），点任一条目进入该会话。
 */

export type TimeBucket = "live" | "today" | "week" | "older";
export const TIME_BUCKETS: readonly TimeBucket[] = ["live", "today", "week", "older"];
const DAY = 86_400_000;

export const sessionTime = (session: SessionMeta): number => session.modifiedAt ?? session.createdAt;

export function bucketOf(session: SessionMeta, live: Live, now: number): TimeBucket {
	if (live) return "live";
	const at = sessionTime(session);
	const today = new Date(now).setHours(0, 0, 0, 0);
	if (at >= today) return "today";
	return now - at < 7 * DAY ? "week" : "older";
}

export function bucketCounts(
	sessions: readonly SessionMeta[],
	liveOf: (id: string) => Live,
	now: number,
): Record<TimeBucket, number> {
	const counts: Record<TimeBucket, number> = { live: 0, today: 0, week: 0, older: 0 };
	for (const s of sessions) counts[bucketOf(s, liveOf(s.sessionId), now)] += 1;
	return counts;
}

export interface SessionToc {
	turns: { index: number; text: string }[];
	files: { path: string; title: string }[];
}

/** 对话目录：每条用户提问取首行（截断 80 字）编号；交付文件按交付记录。 */
/** 提问首行编号（截断 80 字）+ 交付文件（缺标题用文件名）。 */
function buildToc(
	questions: readonly string[],
	files: readonly { path: string; title?: string }[],
): SessionToc {
	const turns = questions
		.filter((text) => text.length > 0)
		.map((text, i) => ({ index: i + 1, text: text.length > 80 ? `${text.slice(0, 79)}…` : text }));
	return { turns, files: files.map((f) => ({ path: f.path, title: f.title || basenameOf(f.path) })) };
}

/** 对话目录：每条用户提问取首行编号；交付文件按交付记录。 */
export function tocFromMessages(messages: readonly UIMessage[]): SessionToc {
	const questions = messages.flatMap((m) => (m.kind === "user" ? [m.text.trim().split("\n")[0] ?? ""] : []));
	return buildToc(questions, collectDeliveries(messages));
}

/** 后端没打开的历史会话：读会话文件文本解析目录（previewFile 不限定在项目目录内）。 */
async function tocFromSessionFile(session: SessionMeta): Promise<SessionToc> {
	if (!session.sessionFile?.endsWith(".jsonl")) throw new Error("session has no readable jsonl file");
	const preview = await getPi().previewFile(session.sessionFile, session.cwd, false);
	if (typeof preview.text !== "string") throw new Error("session file is not readable as text");
	const parsed = tocFromJsonl(preview.text);
	return buildToc(parsed.questions, parsed.files);
}

async function readToc(session: SessionMeta): Promise<SessionToc> {
	const loaded = useTranscriptStore.getState().bySession[session.sessionId]?.messages;
	if (loaded?.length) return tocFromMessages(loaded);
	// 历史会话没在后端打开时 getSessionMessages 会报错：改读会话文件
	const messages = await getPi()
		.getSessionMessages(session.sessionId)
		.catch(() => null);
	return messages ? tocFromMessages(messagesToUIMessages(messages)) : tocFromSessionFile(session);
}

/** 读过的目录按「会话编号:修改时间」缓存在内存里，会话有新消息时自动失效。 */
const tocCache = new Map<string, SessionToc>();

async function loadToc(session: SessionMeta): Promise<SessionToc> {
	const key = `${session.sessionId}:${session.modifiedAt ?? session.createdAt}`;
	const cached = tocCache.get(key);
	if (cached) return cached;
	const toc = await readToc(session);
	tocCache.set(key, toc);
	return toc;
}

type TocState = { status: "loading" } | { status: "ready"; toc: SessionToc } | { status: "unavailable" };

function useSessionToc(session: SessionMeta): TocState {
	const [state, setState] = useState<TocState>({ status: "loading" });
	useEffect(() => {
		let live = true;
		setState({ status: "loading" });
		loadToc(session)
			.then((toc) => {
				if (live) setState({ status: "ready", toc });
			})
			// 会话文件也读不出：如实提示进入会话后再看
			.catch(() => {
				if (live) setState({ status: "unavailable" });
			});
		return () => {
			live = false;
		};
	}, [session]);
	return state;
}

/** 单个会话的对话目录（行内展开）：提问编号 + 交付文件，点哪条都进入该会话。 */
export function SessionTocList({ session }: { session: SessionMeta }) {
	const t = useT();
	const state = useSessionToc(session);
	if (state.status !== "ready")
		return (
			<p className="v2-proj-toc-note" data-testid="v2-proj-session-toc">
				{t(
					state.status === "loading"
						? "workbench.v2Projects.toc.loading"
						: "workbench.v2Projects.toc.unavailable",
				)}
			</p>
		);
	const { turns, files } = state.toc;
	const enter = () => enterSession(session);
	return (
		<div className="v2-proj-toc" data-testid="v2-proj-session-toc">
			{turns.length ? (
				<ol className="v2-proj-toc-turns">
					{turns.map((turn) => (
						<li key={turn.index}>
							<button type="button" className="v2-proj-toc-item" title={turn.text} onClick={enter}>
								{t("workbench.v2Projects.toc.turn", { index: turn.index, text: turn.text })}
							</button>
						</li>
					))}
				</ol>
			) : (
				<p className="v2-proj-toc-note">{t("workbench.v2Projects.toc.empty")}</p>
			)}
			{files.length > 0 && (
				<div className="v2-proj-toc-files">
					<span>{t("workbench.v2Projects.toc.files")}</span>
					{files.map((f) => (
						<button key={f.path} type="button" className="v2-proj-toc-file" title={f.path} onClick={enter}>
							{f.title}
						</button>
					))}
				</div>
			)}
		</div>
	);
}

/** 中栏顶部的时间段导航条：每段带条数，点一下只看该段，再点取消。 */
export function SessionBucketNav({
	counts,
	active,
	onPick,
}: {
	counts: Record<TimeBucket, number>;
	active: TimeBucket | null;
	onPick: (bucket: TimeBucket | null) => void;
}) {
	const t = useT();
	return (
		<nav
			className="v2-bot-chips v2-proj-toc-nav"
			aria-label={t("workbench.v2Projects.toc.navLabel")}
			data-testid="v2-proj-toc-nav"
		>
			{TIME_BUCKETS.map((bucket) => (
				<button
					key={bucket}
					type="button"
					className={active === bucket ? "is-active" : ""}
					aria-pressed={active === bucket}
					disabled={counts[bucket] === 0}
					onClick={() => onPick(active === bucket ? null : bucket)}
				>
					{t(`workbench.v2Projects.toc.bucket.${bucket}`)}{" "}
					<span className="tabular-nums">{counts[bucket]}</span>
				</button>
			))}
		</nav>
	);
}

/** 行上的「目录 ▾」开关。 */
export function SessionTocToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
	const t = useT();
	return (
		<button
			type="button"
			className="v2-proj-link v2-proj-toc-btn"
			aria-expanded={open}
			data-testid="v2-proj-session-toc-btn"
			onClick={onToggle}
		>
			{t("workbench.v2Projects.toc.button")} {open ? "▴" : "▾"}
		</button>
	);
}

/** 右栏顶置「会话目录」：按时间新到旧列出本项目会话，带消息条数，可展开轮次提纲，点标题进入会话。 */
export function ProjectSideToc({ sessions }: { sessions: readonly SessionMeta[] }) {
	const t = useT();
	const [open, setOpen] = useState<string | null>(null);
	const sorted = sessions.toSorted((a, b) => sessionTime(b) - sessionTime(a));
	return (
		<section className="v2-side-section" data-testid="v2-project-side-toc">
			<div className="v2-side-head">
				<span>{t("workbench.v2Projects.toc.title")}</span>
				<span className="v2-side-count">{sessions.length}</span>
			</div>
			<ul className="v2-side-list">
				{sorted.slice(0, 12).map((s) => (
					<li key={s.sessionId} className="v2-side-row">
						<div className="v2-side-row-top">
							<button
								type="button"
								className="v2-side-link v2-side-row-title"
								title={s.name}
								disabled={!s.sessionFile}
								onClick={() => enterSession(s)}
							>
								{s.name ?? t("projects.untitled")}
							</button>
							<span className="v2-side-badge">
								{t("workbench.v2Projects.toc.messages", { count: s.messageCount ?? 0 })}
							</span>
							<SessionTocToggle
								open={open === s.sessionId}
								onToggle={() => setOpen(open === s.sessionId ? null : s.sessionId)}
							/>
						</div>
						{open === s.sessionId && <SessionTocList session={s} />}
					</li>
				))}
			</ul>
		</section>
	);
}
