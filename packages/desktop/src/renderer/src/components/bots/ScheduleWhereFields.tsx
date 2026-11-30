import type { BotScheduleEntry } from "@drone/shared";
import { useEffect, useMemo } from "react";
import { useT } from "../../i18n";
import { deriveProjects, useProjectsStore } from "../../stores/projects";
import { inputClass } from "./form-style";

const baseName = (path: string) => path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;

/**
 * 定期任务的「在哪个项目里做」与「错过时补做最近一次」。项目从项目列表里选（不选 = 日常空间）；
 * 定义里写的项目不在列表里时照旧列出并标明，不悄悄改掉。
 */
export function ScheduleWhereFields({
	entry,
	onChange,
}: {
	entry: BotScheduleEntry;
	onChange: (patch: Partial<BotScheduleEntry>) => void;
}) {
	const t = useT();
	const loaded = useProjectsStore((s) => s.loaded);
	const allSessions = useProjectsStore((s) => s.allSessions);
	const addedProjects = useProjectsStore((s) => s.addedProjects);
	const projects = useMemo(
		() => deriveProjects({ allSessions, addedProjects }),
		[allSessions, addedProjects],
	);
	useEffect(() => {
		if (!loaded) void useProjectsStore.getState().load();
	}, [loaded]);
	const listed = !entry.project || projects.some((project) => project.cwd === entry.project);
	return (
		<div className="mt-2 grid grid-cols-2 gap-2">
			<label className="text-[11px] text-ink-faint">
				{t("bots.schedule.project")}
				<select
					className={inputClass}
					value={entry.project ?? ""}
					onChange={(e) => onChange({ project: e.target.value || undefined })}
				>
					<option value="">{t("bots.schedule.projectNone")}</option>
					{!listed && entry.project && (
						<option value={entry.project}>
							{t("bots.schedule.projectMissing", { name: baseName(entry.project) })}
						</option>
					)}
					{projects.map((project) => (
						<option key={project.cwd} value={project.cwd} title={project.cwd}>
							{project.name}
						</option>
					))}
				</select>
			</label>
			<label
				className="flex items-start gap-1 self-end pb-1 text-[12px] text-ink-2"
				title={t("bots.schedule.catchUpHint")}
			>
				<input
					type="checkbox"
					className="mt-1"
					checked={entry.catchUp === true}
					onChange={(e) => onChange({ catchUp: e.target.checked })}
				/>
				<span>
					{t("bots.schedule.catchUp")}
					<span className="block text-[11px] text-ink-faint">{t("bots.schedule.catchUpHint")}</span>
				</span>
			</label>
		</div>
	);
}
