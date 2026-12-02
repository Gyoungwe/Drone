import type { SkillRepositoryAddInput, SkillRepositoryRecord } from "@drone/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { restartForResearchSkillsWithGuard } from "../../lib/restart-research-skills";
import { useResearchSkillUpdateStore } from "../../stores/research-skill-update";
import { isDraftSessionId, useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { Button } from "../ui/Button";
import { EditorialModal } from "../ui/EditorialModal";
import { PromptKbd } from "../ui/PromptCard";
import { Switch } from "../ui/Switch";
import { AddSkillRepoDialog } from "./AddSkillRepoDialog";
import { buildSkillGroups, type SkillGroupEntry, skillSource, sourceLabel } from "./skill-source-helpers";

export { skillSource };

function SkillGroupItem({
	group,
	disabledSkillNames,
	pendingSkillGroup,
	onSetGroupEnabled,
}: {
	group: SkillGroupEntry;
	disabledSkillNames: Set<string>;
	pendingSkillGroup: string | null;
	onSetGroupEnabled: (source: string, names: string[], enabled: boolean) => void;
}) {
	const t = useT();
	const groupOn = group.skills.some(({ skill }) => !disabledSkillNames.has(skill.name));
	return (
		<li>
			<details className="group/source">
				<summary className="flex cursor-pointer list-none items-center gap-3 px-5 py-3 [&::-webkit-details-marker]:hidden">
					<span className="text-ink-faint transition-transform group-open/source:rotate-90">›</span>
					<span className="min-w-0 flex-1">
						<span className="block truncate text-[13px] font-medium text-ink">
							{sourceLabel(group.source, group.scope, t)}
						</span>
						<span className="mt-0.5 block text-[11px] text-ink-faint">
							{group.skills.length} {t("skillsConnections.skillsCount")}
						</span>
					</span>
					<Switch
						checked={groupOn}
						disabled={pendingSkillGroup === group.source}
						onCheckedChange={(enabled) =>
							onSetGroupEnabled(
								group.source,
								group.skills.map(({ skill }) => skill.name),
								enabled,
							)
						}
						aria-label={groupOn ? t("skillsConnections.disableGroup") : t("skillsConnections.enableGroup")}
					/>
				</summary>
				<ul className="divide-y divide-border border-t border-border bg-canvas">
					{group.skills.map(({ skill }) => {
						const on = !disabledSkillNames.has(skill.name);
						return (
							<li key={skill.name} className="flex items-center gap-3 py-2 pl-10 pr-5">
								<span className="min-w-0 flex-1">
									<span className="block truncate text-[13px] text-ink">{skill.name}</span>
									{skill.description && (
										<span className="mt-0.5 line-clamp-2 text-xs text-ink-dim">{skill.description}</span>
									)}
								</span>
								<Switch
									checked={on}
									disabled={pendingSkillGroup === `skill:${skill.name}`}
									onCheckedChange={(enabled) =>
										onSetGroupEnabled(`skill:${skill.name}`, [skill.name], enabled)
									}
									aria-label={on ? t("skillsConnections.disable") : t("skillsConnections.enable")}
								/>
							</li>
						);
					})}
				</ul>
			</details>
		</li>
	);
}

function useSkillToggleState(onError: (message: string | null) => void) {
	const t = useT();
	const activeSessionId = useSessionsStore((state) => state.activeSessionId);
	const settingsSkills = useSettingsStore((state) => state.skills);
	const [pendingSkillGroup, setPendingSkillGroup] = useState<string | null>(null);
	const [disabledSkillNames, setDisabledSkillNames] = useState<Set<string>>(() => new Set());

	useEffect(() => {
		if (!activeSessionId || isDraftSessionId(activeSessionId) || disabledSkillNames.size === 0) return;
		void getPi()
			.setSkillNamesEnabled(activeSessionId, [...disabledSkillNames], false)
			.catch((reason) => onError(reason instanceof Error ? reason.message : String(reason)));
	}, [activeSessionId, disabledSkillNames, onError]);

	const skillGroups = useMemo(() => buildSkillGroups(settingsSkills ?? undefined), [settingsSkills]);

	const setGroupEnabled = useCallback(
		async (source: string, names: string[], enabled: boolean) => {
			if (!activeSessionId || isDraftSessionId(activeSessionId)) {
				onError(t("skillsConnections.noSession"));
				return;
			}
			setPendingSkillGroup(source);
			try {
				const result = await getPi().setSkillNamesEnabled(activeSessionId, names, enabled);
				setDisabledSkillNames(new Set(result.disabled));
			} catch (reason) {
				onError(reason instanceof Error ? reason.message : String(reason));
			} finally {
				setPendingSkillGroup(null);
			}
		},
		[activeSessionId, onError, t],
	);

	return { skillGroups, disabledSkillNames, pendingSkillGroup, setGroupEnabled };
}

function useSkillRepoActions(
	repositories: SkillRepositoryRecord[],
	onRepositoriesChange: (next: SkillRepositoryRecord[]) => void,
	onError: (message: string | null) => void,
) {
	const t = useT();
	const [repositoryDialog, setRepositoryDialog] = useState(false);
	const [repositoryBusy, setRepositoryBusy] = useState<string | null>(null);
	const [draft, setDraft] = useState<SkillRepositoryAddInput>({ kind: "git", source: "", license: "" });

	const submitRepo = async () => {
		onError(null);
		if (!draft.source.trim() || !draft.license.trim()) {
			onError(t("skillsConnections.repositoryRequired"));
			return;
		}
		setRepositoryBusy("new");
		try {
			const repo = await getPi().addSkillRepository({
				...draft,
				source: draft.source.trim(),
				license: draft.license.trim(),
			});
			onRepositoriesChange([...repositories.filter((r) => r.id !== repo.id), repo]);
			setRepositoryDialog(false);
			setDraft({ kind: "git", source: "", license: "" });
			await restartForResearchSkillsWithGuard();
		} catch (reason) {
			onError(reason instanceof Error ? reason.message : String(reason));
		} finally {
			setRepositoryBusy(null);
		}
	};

	const [pendingRemove, setPendingRemove] = useState<SkillRepositoryRecord | null>(null);

	const confirmRemoveRepo = async () => {
		if (!pendingRemove) return;
		const repo = pendingRemove;
		setPendingRemove(null);
		setRepositoryBusy(repo.id);
		try {
			await getPi().removeSkillRepository(repo.id);
			onRepositoriesChange(repositories.filter((r) => r.id !== repo.id));
			await restartForResearchSkillsWithGuard();
		} catch (reason) {
			onError(reason instanceof Error ? reason.message : String(reason));
		} finally {
			setRepositoryBusy(null);
		}
	};

	return {
		repositoryDialog,
		setRepositoryDialog,
		repositoryBusy,
		draft,
		setDraft,
		submitRepo,
		pendingRemove,
		setPendingRemove,
		confirmRemoveRepo,
	};
}

function SkillsDiagnostics({
	diagnostics,
}: {
	diagnostics: { type: string; path?: string; message: string }[];
}) {
	const t = useT();
	if (diagnostics.length === 0) return null;
	return (
		<details className="border-t border-border px-5 py-3 text-xs">
			<summary className="cursor-pointer select-none text-warn">
				{t("skillsConnections.diagnostics", { count: diagnostics.length })}
			</summary>
			<ul className="mt-2 space-y-2">
				{diagnostics.map((d) => (
					<li key={`${d.type}:${d.path ?? ""}:${d.message}`} className="rounded-lg bg-hover px-3 py-2">
						<span className="font-medium text-warn">{d.message}</span>
					</li>
				))}
			</ul>
		</details>
	);
}

function SkillsRepoRow({
	repo,
	busy,
	onRemove,
}: {
	repo: SkillRepositoryRecord;
	busy: boolean;
	onRemove: () => void;
}) {
	const t = useT();
	return (
		<li className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
			<div className="min-w-0 flex-1">
				<p className="truncate text-[13px] font-medium text-ink">{repo.name}</p>
				<p className="mt-0.5 truncate text-[11px] text-ink-faint">
					{repo.source} ·{" "}
					{t("skillsConnections.repositoryMeta", { count: repo.skillCount, license: repo.license })}
				</p>
			</div>
			<button
				type="button"
				className="rounded-lg border border-border px-3 py-1 text-xs text-err hover:bg-err/10"
				disabled={busy}
				onClick={onRemove}
			>
				{t("skillsConnections.repositoryRemove")}
			</button>
		</li>
	);
}

/** 「技能」栏目（从 SkillsConnectionsView 拆出，消除大文件臃肿并统一黑白灰卡片层级）。 */
export function SkillsSection({
	repositories,
	onRepositoriesChange,
	onError,
}: {
	repositories: SkillRepositoryRecord[];
	onRepositoriesChange: (next: SkillRepositoryRecord[]) => void;
	onError: (message: string | null) => void;
}) {
	const t = useT();
	const diagnostics = useSettingsStore((state) => state.skillDiagnostics);
	const skillUpdateState = useResearchSkillUpdateStore((state) => state.state);
	const checkResearchSkills = useResearchSkillUpdateStore((state) => state.check);
	const toggles = useSkillToggleState(onError);
	const repos = useSkillRepoActions(repositories, onRepositoriesChange, onError);
	const skillUpdateBusy = skillUpdateState?.phase === "checking" || skillUpdateState?.phase === "downloading";

	return (
		<>
			<section
				className="overflow-hidden rounded-2xl border border-border bg-surface shadow-soft"
				data-testid="research-skill-sources"
			>
				<div className="flex flex-wrap items-start justify-between gap-3 px-5 py-4">
					<div className="min-w-0">
						<h2 className="text-[14px] font-semibold text-ink">{t("skillsConnections.skillsCardTitle")}</h2>
						<p className="mt-1 truncate text-[12px] text-ink-dim">
							{skillUpdateBusy ? t("update.skillsChecking") : t("update.skillsNotChecked")}
						</p>
					</div>
					<div className="flex shrink-0 flex-wrap gap-2">
						<button
							type="button"
							className="rounded-lg border border-border px-3 py-2 text-xs text-ink-2 hover:bg-hover disabled:opacity-60"
							disabled={skillUpdateBusy}
							onClick={() => void checkResearchSkills()}
						>
							{skillUpdateBusy ? t("update.skillsChecking") : t("skillsConnections.checkUpdates")}
						</button>
						<button
							type="button"
							className="rounded-lg border border-border px-3 py-2 text-xs text-ink-2 hover:bg-hover"
							onClick={() => repos.setRepositoryDialog(true)}
						>
							+ {t("skillsConnections.addRepository")}
						</button>
					</div>
				</div>
				<ul className="divide-y divide-border border-t border-border" data-testid="skill-source-groups">
					{toggles.skillGroups.map((group) => (
						<SkillGroupItem
							key={group.source}
							group={group}
							disabledSkillNames={toggles.disabledSkillNames}
							pendingSkillGroup={toggles.pendingSkillGroup}
							onSetGroupEnabled={(src, names, enabled) => void toggles.setGroupEnabled(src, names, enabled)}
						/>
					))}
					{repositories.map((repo) => (
						<SkillsRepoRow
							key={repo.id}
							repo={repo}
							busy={repos.repositoryBusy === repo.id}
							onRemove={() => repos.setPendingRemove(repo)}
						/>
					))}
				</ul>
				<SkillsDiagnostics diagnostics={diagnostics} />
			</section>
			{repos.repositoryDialog && (
				<AddSkillRepoDialog
					draft={repos.draft}
					busy={repos.repositoryBusy === "new"}
					onChange={repos.setDraft}
					onClose={() => repos.setRepositoryDialog(false)}
					onSubmit={() => void repos.submitRepo()}
				/>
			)}
			{repos.pendingRemove && (
				<EditorialModal
					open
					title={t("skillsConnections.repositoryRemove")}
					tone="err"
					showTopAccentBar
					size="sm"
					role="alertdialog"
					blockEnter
					testId="remove-skill-repo-confirm-dialog"
					onClose={() => repos.setPendingRemove(null)}
					footer={
						<>
							<Button size="sm" variant="secondary" onClick={() => repos.setPendingRemove(null)}>
								{t("common.cancel")}
								<PromptKbd>Esc</PromptKbd>
							</Button>
							<Button size="sm" variant="danger" onClick={() => void repos.confirmRemoveRepo()}>
								{t("skillsConnections.repositoryRemove")}
							</Button>
						</>
					}
				>
					<p>{t("skillsConnections.repositoryRemoveConfirm", { name: repos.pendingRemove.name })}</p>
				</EditorialModal>
			)}
		</>
	);
}
