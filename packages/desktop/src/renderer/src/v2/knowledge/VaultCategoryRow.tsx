import type { VaultCategoryView } from "@drone/shared";
import { useT } from "../../i18n";
import { CountBadge, InlineBanner, MetaTag, Select, V2Button } from "../primitives";
import { resolveCategoryDisplayLabel } from "./knowledge-categories";

export interface CategoryRowProps {
	entry: VaultCategoryView;
	kind: "discovered" | "custom" | "builtin";
	busy: boolean;
	editing: boolean;
	merging: boolean;
	confirmingDelete: boolean;
	editLabel: string;
	editAliases: string;
	mergeTargetId: string;
	mergeRewrite: boolean;
	mergeTargets: ReadonlyArray<{ value: string; label: string }>;
	onStartEdit: () => void;
	onStartMerge: () => void;
	onStartDelete?: () => void;
	onPromote?: () => void;
	onConfirmDelete?: () => void;
	onEditLabel: (v: string) => void;
	onEditAliases: (v: string) => void;
	onSaveEdit: () => void;
	onMergeTarget: (v: string) => void;
	onMergeRewrite: (v: boolean) => void;
	onConfirmMerge: () => void;
	onCancelInline: () => void;
}

function InlineEditPanel(props: {
	label: string;
	aliases: string;
	busy: boolean;
	onLabelChange: (v: string) => void;
	onAliasesChange: (v: string) => void;
	onSave: () => void;
	onCancel: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-kn-cat-inline" data-testid="v2-kn-cat-edit-panel">
			<div className="v2-kn-cat-inline-fields">
				<input
					type="text"
					className="v2-kn-cat-input"
					value={props.label}
					placeholder={t("memoryPage.v2.categoriesModal.labelInputPlaceholder")}
					disabled={props.busy}
					onChange={(e) => props.onLabelChange(e.target.value)}
					data-testid="v2-kn-cat-edit-label"
				/>
				<input
					type="text"
					className="v2-kn-cat-input"
					value={props.aliases}
					placeholder={t("memoryPage.v2.categoriesModal.aliasesInputPlaceholder")}
					disabled={props.busy}
					onChange={(e) => props.onAliasesChange(e.target.value)}
					data-testid="v2-kn-cat-edit-aliases"
				/>
			</div>
			<div className="v2-kn-cat-actions">
				<V2Button
					size="xs"
					variant="primary"
					disabled={props.busy}
					onClick={props.onSave}
					data-testid="v2-kn-cat-edit-save"
				>
					{t("memoryPage.v2.categoriesModal.saveBtn")}
				</V2Button>
				<V2Button size="xs" variant="ghost" disabled={props.busy} onClick={props.onCancel}>
					{t("memoryPage.v2.categoriesModal.cancelBtn")}
				</V2Button>
			</div>
		</div>
	);
}

function InlineMergePanel(props: {
	sourceCount: number;
	targetId: string;
	targetOptions: ReadonlyArray<{ value: string; label: string }>;
	rewriteNotes: boolean;
	busy: boolean;
	onTargetChange: (v: string) => void;
	onRewriteChange: (v: boolean) => void;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-kn-cat-inline" data-testid="v2-kn-cat-merge-panel">
			<Select
				size="sm"
				label={t("memoryPage.v2.categoriesModal.mergeTargetLabel")}
				value={props.targetId}
				options={props.targetOptions}
				disabled={props.busy}
				onChange={props.onTargetChange}
			/>
			<label className="v2-kn-cat-check">
				<input
					type="checkbox"
					checked={props.rewriteNotes}
					disabled={props.busy}
					onChange={(e) => props.onRewriteChange(e.target.checked)}
					data-testid="v2-kn-cat-merge-rewrite"
				/>
				<span>{t("memoryPage.v2.categoriesModal.rewriteNotesLabel", { count: props.sourceCount })}</span>
			</label>
			{props.rewriteNotes && (
				<InlineBanner tone="warn" testId="v2-kn-cat-merge-rewrite-warn">
					{t("memoryPage.v2.categoriesModal.rewriteNotesWarn")}
				</InlineBanner>
			)}
			<div className="v2-kn-cat-actions">
				<V2Button
					size="xs"
					variant={props.rewriteNotes ? "destructive" : "primary"}
					disabled={props.busy || !props.targetId}
					onClick={props.onConfirm}
					data-testid="v2-kn-cat-merge-confirm"
				>
					{t(
						props.rewriteNotes
							? "memoryPage.v2.categoriesModal.confirmMergeRewriteBtn"
							: "memoryPage.v2.categoriesModal.confirmMergeBtn",
					)}
				</V2Button>
				<V2Button size="xs" variant="ghost" disabled={props.busy} onClick={props.onCancel}>
					{t("memoryPage.v2.categoriesModal.cancelBtn")}
				</V2Button>
			</div>
		</div>
	);
}

function InlineDeleteConfirmPanel(props: { busy: boolean; onConfirm: () => void; onCancel: () => void }) {
	const t = useT();
	return (
		<div className="v2-kn-cat-inline" data-testid="v2-kn-cat-delete-panel">
			<InlineBanner tone="warn">{t("memoryPage.v2.categoriesModal.confirmDeleteHint")}</InlineBanner>
			<div className="v2-kn-cat-actions">
				<V2Button
					size="xs"
					variant="destructive"
					disabled={props.busy}
					onClick={props.onConfirm}
					data-testid="v2-kn-cat-delete-confirm"
				>
					{t("memoryPage.v2.categoriesModal.confirmDeleteBtn")}
				</V2Button>
				<V2Button size="xs" variant="ghost" disabled={props.busy} onClick={props.onCancel}>
					{t("memoryPage.v2.categoriesModal.cancelBtn")}
				</V2Button>
			</div>
		</div>
	);
}

function CategoryRowActions(props: {
	entryId: string;
	kind: "discovered" | "custom" | "builtin";
	busy: boolean;
	canMerge: boolean;
	onPromote?: () => void;
	onStartEdit: () => void;
	onStartMerge: () => void;
	onStartDelete?: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-kn-cat-actions">
			{props.kind === "discovered" && props.onPromote && (
				<V2Button
					size="xs"
					variant="secondary"
					disabled={props.busy}
					onClick={props.onPromote}
					data-testid={`v2-kn-cat-promote-${props.entryId}`}
				>
					{t("memoryPage.v2.categoriesModal.promoteBtn")}
				</V2Button>
			)}
			{props.kind !== "discovered" && (
				<V2Button
					size="xs"
					variant="ghost"
					disabled={props.busy}
					onClick={props.onStartEdit}
					data-testid={`v2-kn-cat-edit-${props.entryId}`}
				>
					{props.kind === "builtin"
						? t("memoryPage.v2.categoriesModal.editAliasesBtn")
						: t("memoryPage.v2.categoriesModal.renameBtn")}
				</V2Button>
			)}
			{props.kind !== "builtin" && (
				<V2Button
					size="xs"
					variant="ghost"
					disabled={props.busy || !props.canMerge}
					onClick={props.onStartMerge}
					data-testid={`v2-kn-cat-merge-${props.entryId}`}
				>
					{t("memoryPage.v2.categoriesModal.mergeBtn")}
				</V2Button>
			)}
			{props.kind === "custom" && props.onStartDelete && (
				<V2Button
					size="xs"
					variant="destructive"
					disabled={props.busy}
					onClick={props.onStartDelete}
					data-testid={`v2-kn-cat-delete-${props.entryId}`}
				>
					{t("memoryPage.v2.categoriesModal.deleteBtn")}
				</V2Button>
			)}
		</div>
	);
}

export function VaultCategoryRow(props: CategoryRowProps) {
	const t = useT();
	const display = resolveCategoryDisplayLabel(props.entry.id, props.entry, t, "cat");
	return (
		<div className="v2-kn-cat-row" data-testid={`v2-kn-cat-row-${props.entry.id}`}>
			<div className="v2-kn-cat-row-main">
				<div className="v2-kn-cat-meta">
					<span className="v2-kn-cat-name">{display}</span>
					<MetaTag>{props.entry.id}</MetaTag>
					{props.entry.aliases.length > 0 && <MetaTag>{props.entry.aliases.join(", ")}</MetaTag>}
					<CountBadge count={props.entry.count} />
				</div>
				<CategoryRowActions
					entryId={props.entry.id}
					kind={props.kind}
					busy={props.busy}
					canMerge={props.mergeTargets.length > 0}
					onPromote={props.onPromote}
					onStartEdit={props.onStartEdit}
					onStartMerge={props.onStartMerge}
					onStartDelete={props.onStartDelete}
				/>
			</div>
			{props.editing && (
				<InlineEditPanel
					label={props.editLabel}
					aliases={props.editAliases}
					busy={props.busy}
					onLabelChange={props.onEditLabel}
					onAliasesChange={props.onEditAliases}
					onSave={props.onSaveEdit}
					onCancel={props.onCancelInline}
				/>
			)}
			{props.merging && (
				<InlineMergePanel
					sourceCount={props.entry.count}
					targetId={props.mergeTargetId}
					targetOptions={props.mergeTargets}
					rewriteNotes={props.mergeRewrite}
					busy={props.busy}
					onTargetChange={props.onMergeTarget}
					onRewriteChange={props.onMergeRewrite}
					onConfirm={props.onConfirmMerge}
					onCancel={props.onCancelInline}
				/>
			)}
			{props.confirmingDelete && props.onConfirmDelete && (
				<InlineDeleteConfirmPanel
					busy={props.busy}
					onConfirm={props.onConfirmDelete}
					onCancel={props.onCancelInline}
				/>
			)}
		</div>
	);
}
