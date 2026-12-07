import type { KnowledgeModeBApplyResultView } from "@drone/shared";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { InlineBanner, V2Button } from "../primitives";
import { StreamBar } from "../settings/parts";
import { ModeBPreviewTable } from "./ModeBPreviewTable";
import { useModeBMigration } from "./use-mode-b-migration";

export interface ModeBMigrationTabProps {
	cwd?: string;
	initialSourceVault?: string;
	onMutated: () => void;
}

function ModeBPathForm(props: {
	sourceVaultRoot: string;
	targetVaultRoot: string;
	subDirsRaw: string;
	busy: boolean;
	onSourceChange: (v: string) => void;
	onTargetChange: (v: string) => void;
	onSubDirsChange: (v: string) => void;
	onPick: (setter: (v: string) => void) => void;
	onPlan: () => void;
}) {
	const t = useT();
	const canPlan = Boolean(props.sourceVaultRoot.trim() && props.targetVaultRoot.trim()) && !props.busy;
	return (
		<div className="v2-kn-modeb-form">
			<div className="v2-kn-modeb-field">
				<label className="v2-kn-modeb-label" htmlFor="v2-kn-modeb-src">
					{t("memoryPage.v2.modeB.sourceLabel")}
				</label>
				<div className="v2-kn-modeb-input-row">
					<input
						id="v2-kn-modeb-src"
						type="text"
						className="v2-kn-modeb-input v2-kn-mono"
						value={props.sourceVaultRoot}
						placeholder={t("memoryPage.v2.modeB.sourcePlaceholder")}
						disabled={props.busy}
						onChange={(e) => props.onSourceChange(e.target.value)}
						data-testid="v2-kn-modeb-src-input"
					/>
					<V2Button size="sm" disabled={props.busy} onClick={() => props.onPick(props.onSourceChange)}>
						{t("memoryPage.v2.vaultUi.pickDirBtn")}
					</V2Button>
				</div>
			</div>
			<div className="v2-kn-modeb-field">
				<label className="v2-kn-modeb-label" htmlFor="v2-kn-modeb-dst">
					{t("memoryPage.v2.modeB.targetLabel")}
				</label>
				<div className="v2-kn-modeb-input-row">
					<input
						id="v2-kn-modeb-dst"
						type="text"
						className="v2-kn-modeb-input v2-kn-mono"
						value={props.targetVaultRoot}
						placeholder={t("memoryPage.v2.modeB.targetPlaceholder")}
						disabled={props.busy}
						onChange={(e) => props.onTargetChange(e.target.value)}
						data-testid="v2-kn-modeb-dst-input"
					/>
					<V2Button size="sm" disabled={props.busy} onClick={() => props.onPick(props.onTargetChange)}>
						{t("memoryPage.v2.vaultUi.pickDirBtn")}
					</V2Button>
				</div>
			</div>
			<div className="v2-kn-modeb-field">
				<label className="v2-kn-modeb-label" htmlFor="v2-kn-modeb-subdirs">
					{t("memoryPage.v2.modeB.subDirsLabel")}
				</label>
				<input
					id="v2-kn-modeb-subdirs"
					type="text"
					className="v2-kn-modeb-input v2-kn-mono"
					value={props.subDirsRaw}
					placeholder={t("memoryPage.v2.modeB.subDirsPlaceholder")}
					disabled={props.busy}
					onChange={(e) => props.onSubDirsChange(e.target.value)}
					data-testid="v2-kn-modeb-subdirs-input"
				/>
				<span className="v2-kn-modeb-hint">{t("memoryPage.v2.modeB.subDirsHint")}</span>
			</div>
			<div className="v2-kn-modeb-actions">
				<V2Button
					size="sm"
					variant="primary"
					disabled={!canPlan}
					onClick={props.onPlan}
					data-testid="v2-kn-modeb-plan-btn"
				>
					{t("memoryPage.v2.modeB.planBtn")}
				</V2Button>
			</div>
		</div>
	);
}

function ModeBResultBanner(props: {
	result: KnowledgeModeBApplyResultView;
	busy: boolean;
	undone: boolean;
	onBindNew: () => void;
	onUndo: () => void;
}) {
	const t = useT();
	return (
		<InlineBanner
			tone="ok"
			title={t("memoryPage.v2.modeB.resultTitle", { batchId: props.result.batchId.slice(0, 8) })}
			testId="v2-kn-modeb-result"
			actions={
				<div className="v2-kn-row">
					<V2Button
						size="sm"
						variant="primary"
						disabled={props.busy || props.undone}
						onClick={props.onBindNew}
						data-testid="v2-kn-modeb-bind-new-btn"
					>
						{t("memoryPage.v2.modeB.bindNewBtn")}
					</V2Button>
					<V2Button
						size="sm"
						disabled={props.busy || props.undone}
						onClick={props.onUndo}
						data-testid="v2-kn-modeb-undo-btn"
					>
						{props.undone ? t("memoryPage.v2.tidy.revertedLabel") : t("memoryPage.v2.modeB.undoBtn")}
					</V2Button>
				</div>
			}
		>
			{t("memoryPage.v2.modeB.resultSummary", {
				md: props.result.copiedMarkdown,
				canvas: props.result.copiedCanvas,
				attachments: props.result.copiedAttachments,
				runs: props.result.generatedRuns,
				indexes: props.result.generatedIndexes,
			})}
		</InlineBanner>
	);
}

/** 模式 B：异构知识库纯知识迁移向导（只读源库 → 预览与编辑 Slug → 非破坏复制生成新规范 Vault）。 */
export function ModeBMigrationTab({ cwd, initialSourceVault = "", onMutated }: ModeBMigrationTabProps) {
	const t = useT();
	const s = useModeBMigration(cwd, initialSourceVault, onMutated);
	const pickFolder = (setter: (dir: string) => void) => {
		void getPi()
			.pickDirectory?.()
			.then((picked) => {
				if (typeof picked === "string" && picked.trim()) setter(picked.trim());
			});
	};

	return (
		<div className="v2-kn-modeb" data-testid="v2-kn-modeb-tab">
			<StreamBar active={s.busy} />
			<InlineBanner tone="info" title={t("memoryPage.v2.modeB.readonlyTitle")}>
				{t("memoryPage.v2.modeB.readonlyDesc")}
			</InlineBanner>
			<ModeBPathForm
				sourceVaultRoot={s.sourceVaultRoot}
				targetVaultRoot={s.targetVaultRoot}
				subDirsRaw={s.subDirsRaw}
				busy={s.busy}
				onSourceChange={s.setSourceVaultRoot}
				onTargetChange={s.setTargetVaultRoot}
				onSubDirsChange={s.setSubDirsRaw}
				onPick={pickFolder}
				onPlan={() => s.runPlan()}
			/>
			{s.error && (
				<InlineBanner tone="err" testId="v2-kn-modeb-error">
					{s.error}
				</InlineBanner>
			)}
			{s.plan && (
				<>
					<ModeBPreviewTable
						plan={s.plan}
						slugDrafts={s.slugDrafts}
						slugDirty={s.slugDirty}
						busy={s.busy}
						canvasDiffs={s.result?.canvasResults ?? s.plan.canvasDiffs ?? []}
						dataviewRewrites={s.result?.dataviewSummary?.dqlRewrites ?? s.plan.dataviewRewrites ?? []}
						manualReviewItems={s.result?.dataviewSummary?.manualReviewItems ?? s.plan.manualReviewItems ?? []}
						onSlugChange={s.updateSlug}
						onReplan={() => s.runPlan(s.slugDrafts)}
					/>
					<div className="v2-kn-modeb-confirm">
						<label className="v2-kn-check-label">
							<input
								type="checkbox"
								checked={s.confirmed}
								disabled={s.busy}
								onChange={(e) => s.setConfirmed(e.target.checked)}
								data-testid="v2-kn-modeb-confirm-check"
							/>
							<span>{t("memoryPage.v2.modeB.confirmCheck")}</span>
						</label>
						<V2Button
							size="sm"
							variant="primary"
							disabled={s.busy || !s.confirmed}
							onClick={s.runApply}
							data-testid="v2-kn-modeb-apply-btn"
						>
							{t("memoryPage.v2.modeB.applyBtn")}
						</V2Button>
					</div>
				</>
			)}
			{s.result && (
				<ModeBResultBanner
					result={s.result}
					busy={s.busy}
					undone={s.undone}
					onBindNew={s.bindNewVault}
					onUndo={s.undoBatch}
				/>
			)}
		</div>
	);
}
