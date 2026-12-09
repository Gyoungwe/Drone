import type { ComputeHost } from "@drone/shared";
import { useState } from "react";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import type { SidebarProjectGroupData } from "../../components/workbench/SidebarSessions";
import { useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { useProjectTrustStore } from "../../stores/project-trust";
import { V2Button } from "../primitives";
import { GroupLabel, Rows, Select, SettingRow, StatusChip } from "../settings/parts";
import { useMigrateModalStore } from "./migrate-modal-store";
import { ProjectAgentsFile } from "./ProjectAgentsFile";
import { archiveProject, failToast, fileActionIn } from "./project-space-actions";
import type { AgentsFileView, TrustView } from "./use-project-files";
import {
	PROJECT_DESCRIPTION_MAX,
	PROJECT_STAGE_MAX,
	type ProjectMeta,
	setProjectArchived,
	setProjectMeta,
	useProjectMeta,
} from "./use-project-meta";

type T = ReturnType<typeof useT>;

const MAX = { description: PROJECT_DESCRIPTION_MAX, stage: PROJECT_STAGE_MAX } as const;

/** 失焦才保存的一行文字（简介 / 阶段） */
function MetaInput(props: {
	cwd: string;
	field: "description" | "stage";
	label: string;
	placeholder: string;
}) {
	const meta = useProjectMeta(props.cwd);
	const saved = meta[props.field] ?? "";
	// null = 没改过，跟着后端读到的值走；保存失败保留草稿并提示
	const [draft, setDraft] = useState<string | null>(null);
	const commit = () => {
		if (draft === null || draft.trim() === saved) return setDraft(null);
		void setProjectMeta(props.cwd, { [props.field]: draft }).then(() => setDraft(null), failToast);
	};
	return (
		<input
			className="v2-bot-input is-wide"
			aria-label={props.label}
			placeholder={props.placeholder}
			maxLength={MAX[props.field]}
			value={draft ?? saved}
			onChange={(e) => setDraft(e.target.value)}
			onBlur={commit}
		/>
	);
}

function TrustRow({ cwd, trust, t }: { cwd: string; trust: TrustView; t: T }) {
	const state = trust.state;
	const chip = !state ? (
		<StatusChip tone="idle">{t("workbench.v2Projects.trustUnknown")}</StatusChip>
	) : (
		<StatusChip tone={state.trusted ? "ok" : "warn"}>
			{t(state.trusted ? "workbench.v2Projects.trusted" : "workbench.v2Projects.untrusted")}
		</StatusChip>
	);
	return (
		<SettingRow
			title={t("workbench.v2Projects.trustLabel")}
			hint={t("workbench.v2Projects.trustHint")}
			testId="v2-proj-trust"
			control={
				<span className="v2-proj-inline">
					{chip}
					<V2Button
						size="sm"
						onClick={() => void useProjectTrustStore.getState().review(cwd).catch(failToast)}
					>
						{t("workbench.v2Projects.reviewTrust")}
					</V2Button>
				</span>
			}
		/>
	);
}

function BotPicker({ cwd, meta, bots, t }: { cwd: string; meta: ProjectMeta; bots: BotRow[]; t: T }) {
	const lit = new Set(meta.botIds ?? []);
	const toggle = (id: string) =>
		void setProjectMeta(cwd, {
			botIds: lit.has(id) ? [...lit].filter((x) => x !== id) : [...lit, id],
		}).catch(failToast);
	if (!bots.length) return <span className="v2-proj-note">{t("workbench.v2Projects.noBots")}</span>;
	return (
		<span className="v2-proj-bots">
			{bots.map(({ key, bot }) => (
				<button
					key={key}
					type="button"
					title={bot.name}
					aria-label={bot.name}
					aria-pressed={lit.has(bot.id)}
					className={lit.has(bot.id) ? "is-lit" : ""}
					onClick={() => toggle(bot.id)}
				>
					<BotAvatar kind={resolveBotAvatar(bot.avatar, bot.name)} size={24} source={bot.source} />
				</button>
			))}
		</span>
	);
}

function ArchiveRow({ group, archived, t }: { group: SidebarProjectGroupData; archived: boolean; t: T }) {
	if (archived)
		return (
			<SettingRow
				title={t("workbench.v2Projects.restoreTitle")}
				hint={t("workbench.v2Projects.restoreHint")}
				control={
					<V2Button size="sm" onClick={() => setProjectArchived(group.cwd, false)}>
						{t("workbench.v2Projects.restore")}
					</V2Button>
				}
			/>
		);
	return (
		<SettingRow
			title={t("workbench.v2Projects.archiveTitle")}
			hint={t("workbench.v2Projects.archiveHint")}
			testId="v2-proj-archive"
			control={
				<V2Button
					size="sm"
					variant="destructive"
					onClick={() => void archiveProject(group.cwd, group.label, t).catch(failToast)}
				>
					{t("workbench.v2Projects.archive")}
				</V2Button>
			}
		/>
	);
}

/** 课题信息：简介 / 阶段（日常空间不存课题元数据，不显示） */
function InfoRows({ cwd, t }: { cwd: string; t: T }) {
	return (
		<>
			<GroupLabel>{t("workbench.v2Projects.infoTitle")}</GroupLabel>
			<Rows>
				<SettingRow
					title={t("workbench.v2Projects.descLabel")}
					control={
						<MetaInput
							cwd={cwd}
							field="description"
							label={t("workbench.v2Projects.descLabel")}
							placeholder={t("workbench.v2Projects.descPlaceholder")}
						/>
					}
				/>
				<SettingRow
					title={t("workbench.v2Projects.stageLabel")}
					control={
						<MetaInput
							cwd={cwd}
							field="stage"
							label={t("workbench.v2Projects.stageLabel")}
							placeholder={t("workbench.v2Projects.stagePlaceholder")}
						/>
					}
				/>
			</Rows>
		</>
	);
}

/**
 * 子页签「工作区配置」：课题信息（简介 / 阶段）、默认算力主机、本地目录、项目信任（只显示，复核走信任确认窗）、
 * 常用 Bot、课题研究口径（AGENTS.md，确认后可编辑）、归档。日常空间是应用自己的目录，不显示课题信息 / 默认主机 / 常用 Bot / 信任 / AGENTS.md / 归档。
 */
export function ProjectConfigTab(props: {
	group: SidebarProjectGroupData;
	hosts: ComputeHost[];
	bots: BotRow[];
	trust: TrustView;
	agents: AgentsFileView;
	archived: boolean;
}) {
	const t = useT();
	const { group } = props;
	const meta = useProjectMeta(group.cwd);
	const hostOptions = [
		{ value: "", label: t("workbench.v2Projects.noHost") },
		...props.hosts.map((h) => ({
			value: h.id,
			label: h.kind === "local" ? t("workbench.v2Projects.thisMachine") : h.displayName,
		})),
	];
	return (
		<div key={group.cwd} data-testid="v2-proj-config">
			{group.daily ? (
				<p className="v2-proj-note" data-testid="v2-proj-daily-meta">
					{t("workbench.v2Projects.dailyNoMeta")}
				</p>
			) : (
				<InfoRows cwd={group.cwd} t={t} />
			)}
			<GroupLabel>{t("workbench.v2Projects.computeTitle")}</GroupLabel>
			<Rows>
				{!group.daily && (
					<SettingRow
						title={t("workbench.v2Projects.hostLabel")}
						hint={t("workbench.v2Projects.hostHint")}
						control={
							<Select
								label={t("workbench.v2Projects.hostLabel")}
								value={meta.defaultHost ?? ""}
								options={hostOptions}
								onChange={(defaultHost) => void setProjectMeta(group.cwd, { defaultHost }).catch(failToast)}
							/>
						}
					/>
				)}
				<SettingRow
					title={t("workbench.v2Projects.dirLabel")}
					hint={<span className="v2-proj-mono">{group.cwd}</span>}
					control={
						<span className="v2-proj-inline">
							<V2Button size="sm" onClick={() => fileActionIn(group.cwd, "reveal")}>
								{t("workbench.v2Projects.reveal")}
							</V2Button>
							{!group.daily && (
								<V2Button
									size="sm"
									data-testid="v2-proj-migrate-btn"
									onClick={() => useMigrateModalStore.getState().open(group.cwd)}
								>
									{t("workbench.v2Projects.migrateButton")}
								</V2Button>
							)}
						</span>
					}
				/>
				{!group.daily && <TrustRow cwd={group.cwd} trust={props.trust} t={t} />}
				{!group.daily && (
					<SettingRow
						title={t("workbench.v2Projects.botsLabel")}
						hint={t("workbench.v2Projects.botsHint")}
						control={<BotPicker cwd={group.cwd} meta={meta} bots={props.bots} t={t} />}
					/>
				)}
			</Rows>
			{!group.daily && <ProjectAgentsFile cwd={group.cwd} view={props.agents} />}
			{!group.daily && (
				<Rows>
					<ArchiveRow group={group} archived={props.archived} t={t} />
				</Rows>
			)}
		</div>
	);
}
