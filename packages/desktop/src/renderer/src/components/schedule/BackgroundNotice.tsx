import type { BotSummary, P5BackgroundStatus } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { initDailyDir } from "../../lib/daily";
import { V2Button } from "../../v2/primitives";

type SwitchState = { status: P5BackgroundStatus } | { error: string };

/**
 * 定期任务在哪些工作区里做：没写项目的在日常空间（发给 bot 的消息也在那里），写了项目的在各自项目。
 * 后台任务开关按工作区存，所以日常空间那份总要看。
 */
export function routineWorkspaces(bots: readonly BotSummary[], dailyDir: string): string[] {
	const projects = bots.flatMap((bot) =>
		bot.schedule.filter((entry) => entry.enabled && entry.project).map((entry) => entry.project ?? ""),
	);
	return [dailyDir, ...new Set(projects.filter((project) => project && project !== dailyDir))];
}

const baseName = (path: string) => path.split(/[\\/]/u).findLast(Boolean) ?? path;

function useSwitches(bots: readonly BotSummary[]) {
	const [daily, setDaily] = useState<string | null>(null);
	const [states, setStates] = useState<Record<string, SwitchState>>({});
	useEffect(() => {
		void initDailyDir().then(setDaily);
	}, []);
	const workspaces = daily ? routineWorkspaces(bots, daily) : [];
	const key = workspaces.join("\n");
	useEffect(() => {
		let live = true;
		for (const cwd of key ? key.split("\n") : [])
			void getPi()
				.getBackgroundJobsStatus(cwd)
				.then(
					(status) => live && setStates((prev) => ({ ...prev, [cwd]: { status } })),
					(error: unknown) => live && setStates((prev) => ({ ...prev, [cwd]: { error: String(error) } })),
				);
		return () => {
			live = false;
		};
	}, [key]);
	const turnOn = async (cwd: string) => {
		const status = await getPi().setBackgroundJobsEnabled(cwd, true);
		setStates((prev) => ({ ...prev, [cwd]: { status } }));
	};
	return { daily, workspaces, states, turnOn };
}

function SwitchRow({
	cwd,
	daily,
	state,
	onTurnOn,
}: {
	cwd: string;
	daily: boolean;
	state: SwitchState;
	onTurnOn: () => Promise<void>;
}) {
	const t = useT();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const name = daily ? t("schedule.notice.dailyName") : baseName(cwd);
	const text =
		"error" in state
			? t("schedule.notice.unknown", { name })
			: !state.status.enabled
				? daily
					? t("schedule.notice.daily")
					: t("schedule.notice.project", { name })
				: t("schedule.notice.exhausted", { name });
	const off = "status" in state && !state.status.enabled;
	const turnOn = () => {
		setBusy(true);
		setError(null);
		onTurnOn()
			.catch((failure: unknown) => setError(t("schedule.notice.failed", { detail: String(failure) })))
			.finally(() => setBusy(false));
	};
	return (
		<li className="flex flex-wrap items-center gap-2" title={cwd}>
			<span className="min-w-0 flex-1 text-ink-2">{text}</span>
			{off && (
				<V2Button size="sm" variant="secondary" disabled={busy} onClick={turnOn}>
					{busy ? t("schedule.notice.turning") : t("schedule.notice.turnOn")}
				</V2Button>
			)}
			{error && (
				<span className="w-full text-err" role="alert">
					{error}
				</span>
			)}
		</li>
	);
}

/** 页顶提示：有工作区的后台任务开关关着（或用量到顶、读不到）时，写清楚现在不会运行，并给出打开开关的入口。 */
export function BackgroundNotice({ bots }: { bots: readonly BotSummary[] }) {
	const t = useT();
	const { daily, workspaces, states, turnOn } = useSwitches(bots);
	const blocked = workspaces.filter((cwd) => {
		const state = states[cwd];
		return state && ("error" in state || !state.status.enabled || state.status.exhausted);
	});
	if (blocked.length === 0) return null;
	return (
		<section
			className="mb-4 rounded-xl border border-warn/50 bg-warn/5 p-3 text-[12px]"
			aria-label={t("schedule.notice.title")}
			data-testid="background-notice"
		>
			<p className="text-[13px] font-semibold text-warn">{t("schedule.notice.title")}</p>
			<ul className="mt-2 space-y-2">
				{blocked.map((cwd) => {
					const state = states[cwd];
					return state ? (
						<SwitchRow key={cwd} cwd={cwd} daily={cwd === daily} state={state} onTurnOn={() => turnOn(cwd)} />
					) : null;
				})}
			</ul>
		</section>
	);
}
