import type { ProjectMigrationPreview } from "@drone/shared";
import { useCallback, useId, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { formatErrorMessage } from "../../lib/format";
import { pushToast } from "../../stores/toasts";
import { EditorialModal, InlineBanner, MetaTag, StatusChip, V2Button } from "../primitives";
import { finishProjectMigrationUi } from "./migrate-modal-store";

type T = ReturnType<typeof useT>;

function PreviewSummary({ preview, t }: { preview: ProjectMigrationPreview; t: T }) {
	const metaText = !preview.hasProjectMeta
		? t("workbench.v2Projects.migrate.metaNone")
		: preview.targetHasProjectMeta
			? t("workbench.v2Projects.migrate.metaConflict")
			: t("workbench.v2Projects.migrate.metaGoalItems");
	const agentsText = !preview.hasAgentsFile
		? t("workbench.v2Projects.migrate.agentsNone")
		: preview.targetHasAgentsFile
			? t("workbench.v2Projects.migrate.agentsConflict")
			: t("workbench.v2Projects.migrate.agentsPresent");
	const rows = [
		[
			"sessions",
			t("workbench.v2Projects.migrate.sessions"),
			t("workbench.v2Projects.migrate.sessionsCount", { count: preview.sessionCount }),
			false,
		],
		[
			"meta",
			t("workbench.v2Projects.migrate.meta"),
			metaText,
			preview.hasProjectMeta && preview.targetHasProjectMeta,
		],
		[
			"agents",
			t("workbench.v2Projects.migrate.agents"),
			agentsText,
			preview.hasAgentsFile && preview.targetHasAgentsFile,
		],
		[
			"memory",
			t("workbench.v2Projects.migrate.memory"),
			t("workbench.v2Projects.migrate.memoryCount", {
				files: preview.memoryFileCount,
				obs: preview.observationCount,
			}),
			false,
		],
		[
			"prefs",
			t("workbench.v2Projects.migrate.workspacePrefs"),
			t(
				preview.hasWorkspacePrefs
					? "workbench.v2Projects.migrate.workspacePrefsPresent"
					: "workbench.v2Projects.migrate.workspacePrefsNone",
			),
			false,
		],
	] as const;
	return (
		<section className="v2-proj-migrate-summary" data-testid="v2-proj-migrate-summary">
			<div className="v2-proj-migrate-sec-head">
				<span className="v2-bot-form-label">{t("workbench.v2Projects.migrate.summaryTitle")}</span>
				<StatusChip tone={preview.canMigrate ? "ok" : "warn"}>
					{t("workbench.v2Projects.migrate.sessionsCount", { count: preview.sessionCount })}
				</StatusChip>
			</div>
			<dl className="v2-proj-migrate-list">
				{rows.map(([key, label, value, warn]) => (
					<div key={key} className="v2-proj-migrate-row">
						<dt>{label}</dt>
						<dd>
							<MetaTag tone={warn ? "warn" : "default"}>{value}</MetaTag>
						</dd>
					</div>
				))}
			</dl>
		</section>
	);
}

function MoveFilesOption({
	checkboxId,
	preview,
	moveFiles,
	disabled,
	onChange,
	t,
}: {
	checkboxId: string;
	preview: ProjectMigrationPreview;
	moveFiles: boolean;
	disabled: boolean;
	onChange: (checked: boolean) => void;
	t: T;
}) {
	const hasCollisions = moveFiles && preview.fileCollisionCount > 0;
	return (
		<div className="v2-proj-migrate-files">
			<label className="v2-proj-migrate-check" htmlFor={checkboxId}>
				<input
					id={checkboxId}
					type="checkbox"
					className="v2-proj-migrate-checkbox"
					checked={moveFiles}
					disabled={disabled}
					onChange={(e) => onChange(e.target.checked)}
				/>
				<span>{t("workbench.v2Projects.migrate.moveFilesLabel")}</span>
			</label>
			<p className="v2-proj-note">
				{t("workbench.v2Projects.migrate.moveFilesHint", { count: preview.movableEntryCount })}
			</p>
			{hasCollisions && (
				<InlineBanner
					tone="err"
					testId="v2-proj-migrate-collisions"
					title={t("workbench.v2Projects.migrate.collisionTitle", { count: preview.fileCollisionCount })}
				>
					<div className="v2-proj-migrate-tags">
						{preview.fileCollisionNames.slice(0, 8).map((name) => (
							<MetaTag key={name} tone="warn">
								{name}
							</MetaTag>
						))}
						{preview.fileCollisionCount > 8 && (
							<span className="v2-proj-note">
								{t("workbench.v2Projects.migrate.collisionMore", { count: preview.fileCollisionCount })}
							</span>
						)}
					</div>
				</InlineBanner>
			)}
		</div>
	);
}

function PreviewBanners({
	checking,
	previewError,
	preview,
	t,
}: {
	checking: boolean;
	previewError: string | null;
	preview: ProjectMigrationPreview | null;
	t: T;
}) {
	return (
		<>
			{checking && <p className="v2-proj-note">{t("workbench.v2Projects.migrate.checking")}</p>}
			{previewError && (
				<InlineBanner tone="err" testId="v2-proj-migrate-error">
					{t("workbench.v2Projects.migrate.previewError", { detail: previewError })}
				</InlineBanner>
			)}
			{preview && !preview.canMigrate && (
				<InlineBanner
					tone="err"
					testId="v2-proj-migrate-blocked"
					title={t("workbench.v2Projects.migrate.blockedTitle")}
				>
					<ul className="v2-proj-migrate-reasons">
						{preview.blockingReasons.map((reason) => (
							<li key={reason}>{reason}</li>
						))}
					</ul>
				</InlineBanner>
			)}
			{preview?.canMigrate && !preview.targetTrusted && (
				<InlineBanner
					tone="warn"
					testId="v2-proj-migrate-untrusted"
					title={t("workbench.v2Projects.migrate.trustWarnTitle")}
				>
					{t("workbench.v2Projects.migrate.trustWarnBody")}
				</InlineBanner>
			)}
		</>
	);
}

function useProjectMigrationFlow(sourceCwd: string, onClose: () => void, t: T) {
	const [targetCwd, setTargetCwd] = useState<string | null>(null);
	const [preview, setPreview] = useState<ProjectMigrationPreview | null>(null);
	const [checking, setChecking] = useState(false);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [moveFiles, setMoveFiles] = useState(false);
	const [migrating, setMigrating] = useState(false);

	const pickTarget = useCallback(async () => {
		const picked = await getPi().pickDirectory();
		if (!picked) return;
		setTargetCwd(picked);
		setPreview(null);
		setPreviewError(null);
		setMoveFiles(false);
		setChecking(true);
		try {
			setPreview(await getPi().previewProjectMigration(sourceCwd, picked));
		} catch (error) {
			setPreviewError(formatErrorMessage(error));
		} finally {
			setChecking(false);
		}
	}, [sourceCwd]);

	const collisionBlocked = Boolean(moveFiles && preview && preview.fileCollisionCount > 0);
	const canSubmit = Boolean(targetCwd && preview?.canMigrate && !collisionBlocked && !checking && !migrating);

	const submit = useCallback(async () => {
		if (!targetCwd || !preview?.canMigrate || collisionBlocked || migrating) return;
		setMigrating(true);
		try {
			const pi = getPi();
			if (!preview.targetTrusted && !(await pi.ensureProjectTrust(targetCwd))) {
				pushToast("warning", "workbench.v2Projects.migrate.trustDeclined");
				return;
			}
			const result = await pi.migrateProjectDirectory({ sourceCwd, targetCwd, moveFiles });
			await finishProjectMigrationUi(sourceCwd, result, t);
			onClose();
		} catch (error) {
			pushToast("error", "workbench.v2Projects.migrate.failed", formatErrorMessage(error));
		} finally {
			setMigrating(false);
		}
	}, [collisionBlocked, migrating, moveFiles, onClose, preview, sourceCwd, t, targetCwd]);

	return {
		targetCwd,
		preview,
		checking,
		previewError,
		moveFiles,
		setMoveFiles,
		migrating,
		canSubmit,
		pickTarget,
		submit,
	};
}

/** 迁移项目空间目录弹窗（桌面独占）：选目录 → 只读预检 → 未信任先弹信任确认 → 默认不迁普通文件。 */
export function MigrateProjectModal({ sourceCwd, onClose }: { sourceCwd: string; onClose: () => void }) {
	const t = useT();
	const checkboxId = useId();
	const flow = useProjectMigrationFlow(sourceCwd, onClose, t);
	return (
		<EditorialModal
			open
			size="md"
			title={t("workbench.v2Projects.migrate.title")}
			subtitle={t("workbench.v2Projects.migrate.subtitle")}
			footerHint={t("workbench.v2Projects.migrate.footerHint")}
			onClose={() => {
				if (!flow.migrating) onClose();
			}}
			onSubmit={() => void flow.submit()}
			testId="v2-proj-migrate-modal"
			actions={[
				{ label: t("common.cancel"), variant: "secondary", disabled: flow.migrating, onClick: onClose },
				{
					label: t(
						flow.migrating
							? "workbench.v2Projects.migrate.migrating"
							: "workbench.v2Projects.migrate.confirm",
					),
					variant: "primary",
					type: "submit",
					disabled: !flow.canSubmit,
					onClick: () => void flow.submit(),
				},
			]}
		>
			<div className="v2-bot-form v2-proj-migrate-form">
				<span className="v2-bot-form-label">{t("workbench.v2Projects.migrate.sourceLabel")}</span>
				<div className="v2-proj-migrate-path v2-proj-mono" title={sourceCwd}>
					{sourceCwd}
				</div>
				<span className="v2-bot-form-label">{t("workbench.v2Projects.migrate.targetLabel")}</span>
				<div className="v2-proj-migrate-target">
					<div
						className={`v2-proj-migrate-path v2-proj-mono${flow.targetCwd ? "" : " is-empty"}`}
						title={flow.targetCwd ?? undefined}
						data-testid="v2-proj-migrate-target-path"
					>
						{flow.targetCwd ?? t("workbench.v2Projects.migrate.targetEmpty")}
					</div>
					<V2Button
						size="sm"
						disabled={flow.checking || flow.migrating}
						onClick={() => void flow.pickTarget()}
						data-testid="v2-proj-migrate-pick"
					>
						{t(
							flow.targetCwd
								? "workbench.v2Projects.migrate.changeTarget"
								: "workbench.v2Projects.migrate.pickTarget",
						)}
					</V2Button>
				</div>
				<PreviewBanners
					checking={flow.checking}
					previewError={flow.previewError}
					preview={flow.preview}
					t={t}
				/>
				{flow.preview && <PreviewSummary preview={flow.preview} t={t} />}
				{flow.preview?.canMigrate && (
					<MoveFilesOption
						checkboxId={checkboxId}
						preview={flow.preview}
						moveFiles={flow.moveFiles}
						disabled={flow.migrating}
						onChange={flow.setMoveFiles}
						t={t}
					/>
				)}
			</div>
		</EditorialModal>
	);
}
