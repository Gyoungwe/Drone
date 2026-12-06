import MarkdownRender from "markstream-react";
import { type ReactNode, useEffect, useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { type BotMemory, docCounts } from "./BotSideMemorySection";
import { cleanMemoryMarkdownForPreview, type MemoryLayer } from "./unified-memory-doc";

/** 右栏检视目标：SOUL.md 或按作用域拆分的全局/项目 MEMORY.md 文档（共用同一套渲染 / 编辑 / 保存面板）。 */
export type BotDocTarget = { kind: "soul" } | { kind: "memory-doc"; scope: MemoryLayer };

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
				<MarkdownRender content={content} final fade={false} deferNodesUntilVisible={false} />
			) : (
				<p className="v2-side-empty">{t("bots.v2.doc.empty")}</p>
			)}
		</div>
	);
}

/** SOUL.md 检视与编辑器：默认展示干净的 Markdown 预览态，顶栏可切编辑并保存，底栏实时显示行数与字数。 */
export function SoulDoc(props: {
	prompt: string;
	readOnly: boolean;
	onSave: (prompt: string) => Promise<boolean>;
	onBack: () => void;
}) {
	const t = useT();
	const [draft, setDraft] = useState(props.prompt);
	const [editing, setEditing] = useState(false);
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
	const toggle = () => {
		if (!editing && props.readOnly) {
			pushToast("info", "bots.v2.doc.readOnly");
			return;
		}
		setEditing((on) => !on);
	};
	let saveBlock: string | null = null;
	if (props.readOnly) saveBlock = t("bots.v2.doc.readOnly");
	else if (draft === props.prompt) saveBlock = t("bots.v2.doc.unchanged");
	return (
		<DocShell
			title="SOUL.md"
			editing={editing}
			busy={busy}
			saveBlock={saveBlock}
			counts={docCounts(draft)}
			onBack={props.onBack}
			onToggle={toggle}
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

/** 分域 MEMORY.md 检视与编辑器：仅加载与保存指定作用域（global / project），互不串改。 */
export function UnifiedMemoryDoc(props: { scope: MemoryLayer; memory: BotMemory; onBack: () => void }) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const { memory, scope } = props;
	const sourceDoc = scope === "global" ? memory.globalDoc : memory.projectDoc;
	const [draft, setDraft] = useState(sourceDoc);
	const [editing, setEditing] = useState(false);
	useEffect(() => {
		setDraft(sourceDoc);
		setEditing(false);
	}, [sourceDoc]);

	const projectUnavailable = scope === "project" && !memory.projectAvailable;
	const writable = memory.canWrite && !projectUnavailable;
	const isZh = language === "zh";
	const title =
		scope === "global"
			? isZh
				? "MEMORY.md（全局）"
				: "MEMORY.md (Global)"
			: isZh
				? "MEMORY.md（项目）"
				: "MEMORY.md (Project)";

	const save = async () => {
		if (memory.busy || !writable) return;
		const ok = await memory.saveScopedDoc(scope, draft);
		if (ok) setEditing(false);
	};
	const toggle = () => {
		if (!editing && !writable) {
			pushToast("info", "bots.v2.doc.readOnly");
			return;
		}
		setEditing((on) => !on);
	};

	const previewContent = cleanMemoryMarkdownForPreview(draft);
	let saveBlock: string | null = null;
	if (projectUnavailable) {
		saveBlock = isZh ? "当前处于日常空间，未选择项目目录" : "No active project workspace selected";
	} else if (!memory.canWrite) {
		saveBlock = t("bots.v2.doc.readOnly");
	} else if (draft === sourceDoc) {
		saveBlock = t("bots.v2.doc.unchanged");
	}

	return (
		<DocShell
			title={title}
			editing={editing}
			busy={memory.busy}
			saveBlock={saveBlock}
			counts={docCounts(editing ? draft : previewContent)}
			onBack={props.onBack}
			onToggle={toggle}
			onSave={() => void save()}
		>
			{editing ? (
				<textarea
					className="v2-bot-doc-text"
					spellCheck={false}
					aria-label={t("bots.v2.memoryDocLabel")}
					readOnly={!writable}
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
				/>
			) : (
				<Rendered content={previewContent} />
			)}
		</DocShell>
	);
}
