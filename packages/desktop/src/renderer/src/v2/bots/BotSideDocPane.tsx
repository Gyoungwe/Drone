import MarkdownRender from "markstream-react";
import { type ReactNode, useEffect, useState } from "react";
import { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { type BotMemory, docCounts } from "./BotSideMemorySection";

/** 右栏检视目标：soul.md 或合成后的总 MEMORY.md 文档（两者共用同一套渲染 / 编辑 / 保存面板）。 */
export type BotDocTarget = { kind: "soul" } | { kind: "memory-doc" };

function DocShell(props: {
	title: string;
	editing: boolean;
	busy: boolean;
	saveBlock: string | null;
	counts: { lines: number; chars: number };
	onBack: () => void;
	onToggle: () => void;
	onSave: () => void;
	children: ReactNode;
}) {
	const t = useT();
	return (
		<div className="v2-side-pane v2-bot-doc" data-testid="v2-bot-side-doc">
			<div className="v2-bot-doc-bar" role="toolbar" aria-label={props.title}>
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

/** 合成后的总 MEMORY.md 编辑器：复用 DocShell，默认进入整篇编辑态，底栏实时显示总行数与总字数。 */
export function UnifiedMemoryDoc(props: { memory: BotMemory; onBack: () => void }) {
	const t = useT();
	const { memory } = props;
	const [draft, setDraft] = useState(memory.unifiedDoc);
	const [editing, setEditing] = useState(memory.canWrite);
	useEffect(() => setDraft(memory.unifiedDoc), [memory.unifiedDoc]);

	const save = async () => {
		if (memory.busy || !memory.canWrite) return;
		const ok = await memory.saveUnifiedDoc(draft);
		if (ok) setEditing(false);
	};

	let saveBlock: string | null = null;
	if (!memory.canWrite) saveBlock = t("bots.v2.doc.readOnly");
	else if (draft === memory.unifiedDoc) saveBlock = t("bots.v2.doc.unchanged");

	return (
		<DocShell
			title="MEMORY.md"
			editing={editing}
			busy={memory.busy}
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
					aria-label={t("bots.v2.memoryDocLabel")}
					readOnly={!memory.canWrite}
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
				/>
			) : (
				<Rendered content={draft} />
			)}
		</DocShell>
	);
}
