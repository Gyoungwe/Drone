import {
	PROJECT_ITEM_DONE_MEANS_MAX,
	PROJECT_ITEM_NOTES_MAX,
	PROJECT_ITEM_TITLE_MAX,
	type ProjectItemStatus,
	type ProjectSpaceItem,
} from "@drone/shared";
import { type FormEvent, useState } from "react";
import { useT } from "../../i18n";
import { type ChipTone, StatusChip, V2Button } from "../primitives";
import { startSessionFromProjectItem } from "./project-space-actions";

const STATUS_TONE: Record<ProjectItemStatus, ChipTone> = {
	todo: "idle",
	in_progress: "working",
	done: "ok",
};

export interface ItemEditPatch {
	title: string;
	doneMeans: string;
	notes: string;
}

function ItemEditor(props: {
	item: ProjectSpaceItem;
	busy: boolean;
	onSave: (patch: ItemEditPatch) => void;
	onCancel: () => void;
}) {
	const t = useT();
	const [title, setTitle] = useState(props.item.title);
	const [doneMeans, setDoneMeans] = useState(props.item.doneMeans ?? "");
	const [notes, setNotes] = useState(props.item.notes ?? "");

	const handleSubmit = (e: FormEvent) => {
		e.preventDefault();
		const trimmedTitle = title.trim();
		if (!trimmedTitle) return;
		props.onSave({ title: trimmedTitle, doneMeans: doneMeans.trim(), notes: notes.trim() });
	};

	return (
		<form className="v2-proj-item-editor" onSubmit={handleSubmit} data-testid="v2-proj-item-editor">
			<input
				type="text"
				className="v2-proj-items-input"
				aria-label={t("workbench.v2Projects.itemTitlePlaceholder")}
				placeholder={t("workbench.v2Projects.itemTitlePlaceholder")}
				value={title}
				maxLength={PROJECT_ITEM_TITLE_MAX}
				disabled={props.busy}
				onChange={(e) => setTitle(e.target.value)}
			/>
			<input
				type="text"
				className="v2-proj-items-input"
				aria-label={t("workbench.v2Projects.itemDoneMeansLabel")}
				placeholder={t("workbench.v2Projects.itemDoneMeansPlaceholder")}
				value={doneMeans}
				maxLength={PROJECT_ITEM_DONE_MEANS_MAX}
				disabled={props.busy}
				onChange={(e) => setDoneMeans(e.target.value)}
			/>
			<textarea
				className="v2-proj-goal-textarea"
				aria-label={t("workbench.v2Projects.itemNotesLabel")}
				placeholder={t("workbench.v2Projects.itemNotesPlaceholder")}
				value={notes}
				maxLength={PROJECT_ITEM_NOTES_MAX}
				disabled={props.busy}
				onChange={(e) => setNotes(e.target.value)}
			/>
			<div className="v2-proj-item-editor-actions">
				<V2Button size="xs" variant="ghost" onClick={props.onCancel} disabled={props.busy}>
					{t("workbench.v2Projects.itemCancel")}
				</V2Button>
				<V2Button size="xs" variant="primary" type="submit" disabled={props.busy || !title.trim()}>
					{t("workbench.v2Projects.itemSave")}
				</V2Button>
			</div>
		</form>
	);
}

export function ProjectGoalItemsList(props: {
	cwd: string;
	visible: readonly ProjectSpaceItem[];
	totalCount: number;
	editingId: string | null;
	busy: boolean;
	onCycle: (item: ProjectSpaceItem) => void;
	onEdit: (id: string) => void;
	onSaveEdit: (id: string, patch: ItemEditPatch) => void;
	onCancelEdit: () => void;
	onDelete: (id: string) => void;
}) {
	const t = useT();
	if (props.visible.length === 0) {
		return (
			<p className="v2-proj-empty" data-testid="v2-proj-items-empty">
				{t(props.totalCount ? "workbench.v2Projects.itemEmptyFiltered" : "workbench.v2Projects.itemEmpty")}
			</p>
		);
	}
	return (
		<ul className="v2-proj-items-list" data-testid="v2-proj-items-list">
			{props.visible.map((item) => (
				<ProjectGoalItemRow
					key={item.id}
					cwd={props.cwd}
					item={item}
					editing={props.editingId === item.id}
					busy={props.busy}
					onCycle={() => props.onCycle(item)}
					onEdit={() => props.onEdit(item.id)}
					onSaveEdit={(patch) => props.onSaveEdit(item.id, patch)}
					onCancelEdit={props.onCancelEdit}
					onDelete={() => props.onDelete(item.id)}
				/>
			))}
		</ul>
	);
}

export function ProjectGoalItemRow(props: {
	cwd: string;
	item: ProjectSpaceItem;
	editing: boolean;
	busy: boolean;
	onCycle: () => void;
	onEdit: () => void;
	onSaveEdit: (patch: ItemEditPatch) => void;
	onCancelEdit: () => void;
	onDelete: () => void;
}) {
	const t = useT();
	const { item } = props;
	const statusLabel = t(`workbench.v2Projects.itemStatus.${item.status}`);
	if (props.editing) {
		return (
			<li className="v2-proj-item-row" data-testid={`v2-proj-item-${item.id}`}>
				<ItemEditor item={item} busy={props.busy} onSave={props.onSaveEdit} onCancel={props.onCancelEdit} />
			</li>
		);
	}
	return (
		<li
			className={`v2-proj-item-row${item.status === "done" ? " is-done" : ""}`}
			data-testid={`v2-proj-item-${item.id}`}
		>
			<button
				type="button"
				className="v2-proj-item-status-btn"
				aria-label={t("workbench.v2Projects.itemCycleStatus", { status: statusLabel })}
				disabled={props.busy}
				onClick={props.onCycle}
			>
				<StatusChip tone={STATUS_TONE[item.status]}>{statusLabel}</StatusChip>
			</button>
			<div className="v2-proj-item-body">
				<span className="v2-proj-item-title">{item.title}</span>
				{item.doneMeans && (
					<p className="v2-proj-item-sub">
						{t("workbench.v2Projects.itemDoneMeansPrefix")}
						{item.doneMeans}
					</p>
				)}
				{item.notes && <p className="v2-proj-item-sub">{item.notes}</p>}
			</div>
			<div className="v2-proj-item-actions">
				<V2Button size="xs" variant="ghost" disabled={props.busy} onClick={props.onEdit}>
					{t("workbench.v2Projects.itemEdit")}
				</V2Button>
				<V2Button
					size="xs"
					variant="ghost"
					disabled={props.busy}
					onClick={() =>
						startSessionFromProjectItem(props.cwd, item, t("workbench.v2Projects.itemDoneMeansPrefix"))
					}
				>
					{t("workbench.v2Projects.itemStartSession")}
				</V2Button>
				<V2Button size="xs" variant="ghost" disabled={props.busy} onClick={props.onDelete}>
					{t("workbench.v2Projects.itemDelete")}
				</V2Button>
			</div>
		</li>
	);
}
