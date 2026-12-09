import {
	PROJECT_GOAL_MAX,
	PROJECT_ITEM_TITLE_MAX,
	PROJECT_ITEMS_MAX,
	type ProjectItemStatus,
	type ProjectSpaceItem,
} from "@drone/shared";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import type { SidebarProjectGroupData } from "../../components/workbench/SidebarSessions";
import { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { CountBadge, FilterPillGroup, type FilterPillItem, V2Button } from "../primitives";
import { type ItemEditPatch, ProjectGoalItemsList } from "./ProjectGoalItemRow";
import { failToast } from "./project-space-actions";
import { setProjectMeta, useProjectMeta } from "./use-project-meta";
import "./project-goals.css";

type ItemFilter = "all" | ProjectItemStatus;
type T = ReturnType<typeof useT>;

const NEXT_STATUS: Record<ProjectItemStatus, ProjectItemStatus> = {
	todo: "in_progress",
	in_progress: "done",
	done: "todo",
};

const createItemId = () => `item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

function sortItemsForDisplay(items: readonly ProjectSpaceItem[]): ProjectSpaceItem[] {
	const rank: Record<ProjectItemStatus, number> = { in_progress: 0, todo: 1, done: 2 };
	return items.toSorted((a, b) => rank[a.status] - rank[b.status]);
}

function buildFilterPills(
	items: readonly ProjectSpaceItem[],
	filter: ItemFilter,
	t: T,
): FilterPillItem<ItemFilter>[] {
	const count = (status: ProjectItemStatus) => items.filter((item) => item.status === status).length;
	return [
		{
			id: "all",
			label: t("workbench.v2Projects.itemFilterAll"),
			count: items.length,
			active: filter === "all",
		},
		{
			id: "todo",
			label: t("workbench.v2Projects.itemFilterTodo"),
			count: count("todo"),
			active: filter === "todo",
		},
		{
			id: "in_progress",
			label: t("workbench.v2Projects.itemFilterInProgress"),
			count: count("in_progress"),
			active: filter === "in_progress",
		},
		{
			id: "done",
			label: t("workbench.v2Projects.itemFilterDone"),
			count: count("done"),
			active: filter === "done",
		},
	];
}

function GoalBlock({ cwd, goal }: { cwd: string; goal: string | undefined }) {
	const t = useT();
	const id = useId();
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(goal ?? "");
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		if (editing) inputRef.current?.focus();
	}, [editing]);

	const commit = async () => {
		const trimmed = draft.trim();
		setEditing(false);
		if (trimmed === (goal?.trim() ?? "")) return;
		setSaving(true);
		try {
			await setProjectMeta(cwd, { goal: trimmed });
		} catch (error) {
			failToast(error);
		} finally {
			setSaving(false);
		}
	};

	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
			e.preventDefault();
			void commit();
		} else if (e.key === "Escape") {
			setDraft(goal ?? "");
			setEditing(false);
		}
	};

	return (
		<div className="v2-proj-goal-block" data-testid="v2-proj-goal-block">
			<div className="v2-proj-goal-head">
				<label htmlFor={id}>{t("workbench.v2Projects.goalsTitle")}</label>
				{editing && <span className="v2-proj-goal-hint">{t("workbench.v2Projects.goalEditHint")}</span>}
			</div>
			{editing ? (
				<textarea
					ref={inputRef}
					id={id}
					className="v2-proj-goal-textarea"
					data-testid="v2-proj-goal-input"
					value={draft}
					maxLength={PROJECT_GOAL_MAX}
					placeholder={t("workbench.v2Projects.goalPlaceholder")}
					disabled={saving}
					onChange={(e) => setDraft(e.target.value)}
					onBlur={() => void commit()}
					onKeyDown={onKeyDown}
				/>
			) : (
				<button
					type="button"
					className={`v2-proj-goal-display${goal ? "" : " is-empty"}`}
					data-testid="v2-proj-goal-display"
					disabled={saving}
					onClick={() => {
						setDraft(goal ?? "");
						setEditing(true);
					}}
				>
					{goal || t("workbench.v2Projects.goalPlaceholder")}
				</button>
			)}
		</div>
	);
}

function ItemAddForm({ busy, onAdd }: { busy: boolean; onAdd: (title: string) => void }) {
	const t = useT();
	const id = useId();
	const [title, setTitle] = useState("");
	const onSubmit = (e: FormEvent) => {
		e.preventDefault();
		const trimmed = title.trim();
		if (!trimmed || busy) return;
		setTitle("");
		onAdd(trimmed);
	};
	return (
		<form className="v2-proj-items-add" onSubmit={onSubmit}>
			<label htmlFor={id} className="sr-only">
				{t("workbench.v2Projects.itemAddLabel")}
			</label>
			<input
				id={id}
				type="text"
				className="v2-proj-items-input"
				data-testid="v2-proj-item-add-input"
				value={title}
				maxLength={PROJECT_ITEM_TITLE_MAX}
				placeholder={t("workbench.v2Projects.itemAddPlaceholder")}
				disabled={busy}
				onChange={(e) => setTitle(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault();
				}}
			/>
			<V2Button size="sm" type="submit" disabled={busy || !title.trim()}>
				{t("workbench.v2Projects.itemAddButton")}
			</V2Button>
		</form>
	);
}

function applyItemEdit(
	items: readonly ProjectSpaceItem[],
	id: string,
	patch: ItemEditPatch,
): ProjectSpaceItem[] {
	return items.map((it) =>
		it.id === id
			? {
					id: it.id,
					title: patch.title,
					status: it.status,
					...(patch.doneMeans ? { doneMeans: patch.doneMeans } : {}),
					...(patch.notes ? { notes: patch.notes } : {}),
					updatedAt: Date.now(),
				}
			: it,
	);
}

/** 课题「当前阶段目标 + 具体事项清单」区块；日常空间不显示 */
export function ProjectGoalsSection({ group }: { group: SidebarProjectGroupData }) {
	const t = useT();
	const meta = useProjectMeta(group.daily ? null : group.cwd);
	const [filter, setFilter] = useState<ItemFilter>("all");
	const [editingId, setEditingId] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const items = meta.items ?? [];
	const openCount = useMemo(() => items.filter((item) => item.status !== "done").length, [items]);
	const visible = useMemo(() => {
		const filtered = filter === "all" ? items : items.filter((item) => item.status === filter);
		return filter === "all" ? sortItemsForDisplay(filtered) : filtered;
	}, [items, filter]);

	if (group.daily) return null;

	const persist = async (next: ProjectSpaceItem[]): Promise<boolean> => {
		setBusy(true);
		try {
			await setProjectMeta(group.cwd, { items: next });
			return true;
		} catch (error) {
			failToast(error);
			return false;
		} finally {
			setBusy(false);
		}
	};

	const handleAdd = (title: string) => {
		if (items.length >= PROJECT_ITEMS_MAX) {
			pushToast("info", "workbench.v2Projects.itemLimitReached", String(PROJECT_ITEMS_MAX));
			return;
		}
		void persist([...items, { id: createItemId(), title, status: "todo", updatedAt: Date.now() }]);
	};

	return (
		<section className="v2-proj-goals" data-testid="v2-proj-goals">
			<GoalBlock cwd={group.cwd} goal={meta.goal} />
			<div className="v2-proj-items-head">
				<span className="v2-proj-items-title">
					<span>{t("workbench.v2Projects.itemsTitle")}</span>
					<CountBadge count={openCount} testId="v2-proj-items-open-count" />
				</span>
				<FilterPillGroup
					items={buildFilterPills(items, filter, t)}
					ariaLabel={t("workbench.v2Projects.itemsFilterLabel")}
					testId="v2-proj-items-filter"
					onToggle={setFilter}
				/>
			</div>
			<ItemAddForm busy={busy} onAdd={handleAdd} />
			<ProjectGoalItemsList
				cwd={group.cwd}
				visible={visible}
				totalCount={items.length}
				editingId={editingId}
				busy={busy}
				onCycle={(item) =>
					void persist(
						items.map((it) =>
							it.id === item.id ? { ...it, status: NEXT_STATUS[it.status], updatedAt: Date.now() } : it,
						),
					)
				}
				onEdit={setEditingId}
				onSaveEdit={(id, patch) => {
					setEditingId(null);
					void persist(applyItemEdit(items, id, patch));
				}}
				onCancelEdit={() => setEditingId(null)}
				onDelete={(id) => {
					if (editingId === id) setEditingId(null);
					void persist(items.filter((it) => it.id !== id)).then((ok) => {
						if (ok) pushToast("info", "workbench.v2Projects.itemDeleted");
					});
				}}
			/>
		</section>
	);
}
