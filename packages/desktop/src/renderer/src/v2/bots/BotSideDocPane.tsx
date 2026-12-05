import type { MemoryCreateInput, MemoryEntryRef, MemoryEntryView } from "@drone/shared";
import MarkdownRender from "markstream-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { formatRunTime } from "../../components/bots/bot-format";
import { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { useMemoryTypeLabel } from "../knowledge/MemorySortBar";
import { Segmented } from "../settings/parts";
import { type BotMemory, docCounts, memoryFileName } from "./BotSideMemorySection";

interface MemoryDraft {
	layer: MemoryCreateInput["layer"];
	claim: MemoryCreateInput["claim"];
	title: string;
	body: string;
}

/** 右栏检视目标：soul.md、某条记忆、或新建记忆（三者共用同一套「渲染 / 编辑 / 保存」面板）。 */
export type BotDocTarget =
	| { kind: "soul" }
	| { kind: "memory"; entry: MemoryEntryView; editing?: boolean }
	| { kind: "memory-create"; projectAvailable: boolean };

type Layer = MemoryDraft["layer"];
type Claim = MemoryDraft["claim"];

function DocShell(props: {
	title: string;
	editing: boolean;
	busy: boolean;
	saveBlock: string | null;
	counts: { lines: number; chars: number };
	footerActions?: ReactNode;
	onBack: () => void;
	onToggle: () => void;
	onSave: () => void;
	children: ReactNode;
}) {
	const t = useT();
	return (
		<div className="v2-side-pane v2-bot-doc" data-testid="v2-bot-side-doc">
			<div className="v2-bot-doc-bar">
				<button type="button" className="v2-side-action" onClick={props.onBack}>
					{t("bots.v2.doc.back")}
				</button>
				<span className="v2-bot-doc-title" title={props.title}>
					{props.title}
				</span>
				<button
					type="button"
					className="v2-side-action"
					aria-pressed={props.editing}
					onClick={props.onToggle}
				>
					{props.editing ? t("bots.v2.doc.preview") : t("bots.v2.doc.edit")}
				</button>
				<button
					type="button"
					className="v2-side-action is-primary"
					data-testid="v2-bot-doc-save"
					disabled={props.busy || props.saveBlock !== null}
					title={props.saveBlock ?? undefined}
					onClick={props.onSave}
				>
					{props.busy ? t("bots.v2.doc.saving") : t("bots.v2.doc.save")}
				</button>
			</div>
			<div className="v2-bot-doc-body">{props.children}</div>
			<div className="v2-bot-doc-foot">
				<span className="v2-bot-doc-counts tabular-nums" data-testid="v2-bot-doc-counts">
					{t("bots.v2.soulCount", props.counts)}
				</span>
				{props.footerActions && <span className="v2-bot-doc-foot-actions">{props.footerActions}</span>}
			</div>
		</div>
	);
}

function Rendered({ content }: { content: string }) {
	const t = useT();
	return (
		<div className="v2-bot-doc-md markdown-body select-text" data-testid="v2-bot-doc-rendered">
			{content.trim() ? (
				<MarkdownRender content={content} final fade={false} />
			) : (
				<p className="v2-side-empty">{t("bots.v2.doc.empty")}</p>
			)}
		</div>
	);
}

/** soul.md 编辑器：点击直接进入编辑（只读除外），顶栏可切预览，底栏实时显示行数与字数。 */
export function SoulDoc(props: {
	prompt: string;
	readOnly: boolean;
	onSave: (prompt: string) => Promise<boolean>;
	onBack: () => void;
}) {
	const t = useT();
	const [draft, setDraft] = useState(props.prompt);
	const [editing, setEditing] = useState(!props.readOnly);
	const [busy, setBusy] = useState(false);
	useEffect(() => setDraft(props.prompt), [props.prompt]);
	const save = async () => {
		setBusy(true);
		const ok = await props.onSave(draft);
		setBusy(false);
		if (!ok) return;
		pushToast("info", "bots.v2.doc.soulSaved");
		setEditing(false);
	};
	let saveBlock: string | null = null;
	if (props.readOnly) saveBlock = t("bots.v2.doc.readOnly");
	else if (draft === props.prompt) saveBlock = t("bots.v2.doc.unchanged");
	return (
		<DocShell
			title="soul.md"
			editing={editing}
			busy={busy}
			saveBlock={saveBlock}
			counts={docCounts(draft)}
			onBack={props.onBack}
			onToggle={() => setEditing((on) => !on)}
			onSave={() => void save()}
		>
			{editing ? (
				<textarea
					className="v2-bot-doc-text"
					spellCheck={false}
					aria-label={t("bots.v2.soulLabel")}
					readOnly={props.readOnly}
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
				/>
			) : (
				<Rendered content={draft} />
			)}
		</DocShell>
	);
}

function draftPreviewEntry(ref: MemoryEntryRef, draft: MemoryDraft): MemoryEntryView {
	const now = Date.now();
	return {
		ref,
		layer: draft.layer,
		kind: "file",
		title: draft.title.trim(),
		description: "",
		body: draft.body,
		type: "project",
		author: null,
		authorKind: "user",
		claim: draft.claim,
		legacy: false,
		reviewAs: draft.claim,
		externallyModified: false,
		userEdited: false,
		createdAt: now,
		updatedAt: now,
	};
}

function initialForm(target: Exclude<BotDocTarget, { kind: "soul" }>): MemoryDraft {
	if (target.kind === "memory-create")
		return { layer: target.projectAvailable ? "project" : "global", claim: "fact", title: "", body: "" };
	const { entry } = target;
	return { layer: entry.layer, claim: entry.claim ?? entry.reviewAs, title: entry.title, body: entry.body };
}

const sameDraft = (a: MemoryDraft, b: MemoryDraft) =>
	a.title === b.title && a.body === b.body && a.claim === b.claim && a.layer === b.layer;

function MemoryFields({
	form,
	layers,
	onChange,
	onSubmit,
}: {
	form: MemoryDraft;
	layers: readonly Layer[] | null;
	onChange: (form: MemoryDraft) => void;
	onSubmit: () => void;
}) {
	const t = useT();
	const id = useId();
	const layerName = (l: Layer) =>
		t(l === "project" ? "memoryPage.layer.projectShort" : "memoryPage.layer.global");
	return (
		<form
			className="v2-bot-doc-form"
			onSubmit={(e) => {
				e.preventDefault();
				onSubmit();
			}}
		>
			<label htmlFor={`${id}-title`}>{t("bots.v2.doc.titleLabel")}</label>
			<input
				id={`${id}-title`}
				name="title"
				className="v2-bot-input"
				required
				maxLength={160}
				value={form.title}
				onChange={(e) => onChange({ ...form, title: e.target.value })}
			/>
			{layers && (
				<Segmented
					label={t("bots.v2.doc.layerLabel")}
					value={form.layer}
					options={layers.map((value) => ({ value, label: layerName(value) }))}
					onChange={(layer) => onChange({ ...form, layer })}
				/>
			)}
			<Segmented
				label={t("bots.v2.doc.claimLabel")}
				value={form.claim}
				options={[
					{ value: "fact" as Claim, label: t("memoryPage.claim.fact") },
					{ value: "judgment" as Claim, label: t("memoryPage.claim.judgment") },
				]}
				onChange={(claim) => onChange({ ...form, claim })}
			/>
			<label htmlFor={`${id}-body`}>{t("bots.v2.doc.bodyLabel")}</label>
			<textarea
				id={`${id}-body`}
				name="body"
				className="v2-bot-doc-text"
				maxLength={20000}
				value={form.body}
				onChange={(e) => onChange({ ...form, body: e.target.value })}
			/>
		</form>
	);
}

/** 记忆编辑器：与 soul.md 共用面板，点开默认进入编辑；顶栏显示 .md 文件名，底栏实时显示行数/字数与删除。 */
export function MemoryDoc(props: {
	target: Exclude<BotDocTarget, { kind: "soul" }>;
	memory: BotMemory;
	onTarget: (next: BotDocTarget | null) => void;
}) {
	const t = useT();
	const typeLabel = useMemoryTypeLabel();
	const { target, memory } = props;
	const entry = target.kind === "memory" ? target.entry : null;
	const [form, setForm] = useState(() => initialForm(target));
	const [editing, setEditing] = useState(
		target.kind === "memory" ? (target.editing ?? memory.canEdit) : true,
	);
	const save = async () => {
		if (!form.title.trim() || memory.busy) return;
		const fields = { title: form.title.trim(), body: form.body, claim: form.claim };
		if (!entry) {
			const ref = await memory.create({ ...fields, layer: form.layer, kind: "file", type: "project" });
			if (ref) props.onTarget({ kind: "memory", entry: draftPreviewEntry(ref, form), editing: false });
			return;
		}
		if (!(await memory.edit(entry, fields))) return;
		setEditing(false);
		props.onTarget({ kind: "memory", entry: { ...entry, ...fields, updatedAt: Date.now() } });
	};
	const canWrite = entry ? memory.canEdit : memory.canCreate;
	let saveBlock: string | null = null;
	if (!canWrite) saveBlock = t("bots.v2.doc.readOnly");
	else if (!form.title.trim()) saveBlock = t("bots.v2.doc.titleLabel");
	else if (entry && sameDraft(form, initialForm(target))) saveBlock = t("bots.v2.doc.unchanged");
	const at = entry?.updatedAt ?? entry?.createdAt;
	const deleteBtn = entry && memory.canDelete && (
		<button
			type="button"
			className="v2-side-action is-danger"
			disabled={memory.busy}
			onClick={() => void memory.remove(entry).then((ok) => ok && props.onTarget(null))}
		>
			{t("bots.v2.side.memoryDelete")}
		</button>
	);
	return (
		<DocShell
			title={entry ? memoryFileName(entry) : t("bots.v2.doc.newMemory")}
			editing={editing}
			busy={memory.busy}
			saveBlock={saveBlock}
			counts={docCounts(form.body)}
			footerActions={deleteBtn}
			onBack={() => props.onTarget(null)}
			onToggle={() => setEditing((on) => !on)}
			onSave={() => void save()}
		>
			{entry && (
				<div className="v2-bot-doc-chips">
					<span className="v2-side-badge">
						{t(entry.layer === "project" ? "memoryPage.layer.projectShort" : "memoryPage.layer.global")}
					</span>
					<span className="v2-side-badge">{typeLabel(entry.type)}</span>
					<span className="v2-side-time">{at ? formatRunTime(at) : t("bots.v2.doc.noTime")}</span>
				</div>
			)}
			{editing ? (
				<MemoryFields
					form={form}
					layers={target.kind === "memory-create" && target.projectAvailable ? ["project", "global"] : null}
					onChange={setForm}
					onSubmit={() => void save()}
				/>
			) : (
				<Rendered content={form.body} />
			)}
		</DocShell>
	);
}
