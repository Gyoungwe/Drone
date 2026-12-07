import type { BotSummary, MemoryCreateInput, MemoryEntryView, MemorySource } from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { cleanBotText } from "../../components/bots/BotText";
import { formatRunTime } from "../../components/bots/bot-format";
import { StaticMarkdown } from "../../components/StaticMarkdown";
import { useT } from "../../i18n";
import { askConfirm } from "../confirm-store";
import { MetaTag, Segmented, V2Button } from "../primitives";
import { TrashButton } from "./KnParts";
import { MemorySourcesEditor } from "./MemoryEditor";
import { entryKey, type MemoryLayerData } from "./use-memory-layer";

type Claim = MemoryCreateInput["claim"];

function textCounts(text: string): { lines: number; chars: number } {
	if (!text) return { lines: 0, chars: 0 };
	return { lines: text.split(/\r?\n/u).length, chars: text.length };
}

function sameSources(a: readonly MemorySource[], b: readonly MemorySource[]): boolean {
	if (a.length !== b.length) return false;
	return a.every((item, i) => {
		const other = b[i];
		return (
			other !== undefined &&
			item.kind === other.kind &&
			item.ref === other.ref &&
			(item.label ?? "") === (other.label ?? "")
		);
	});
}

function MemoryAuthor({ entry, bots }: { entry: MemoryEntryView; bots: readonly BotSummary[] }) {
	const t = useT();
	if (entry.authorKind !== "bot") return <span>{t(`memoryPage.author.${entry.authorKind}`)}</span>;
	const id = entry.botId ?? "";
	const bot = bots.find((item) => item.id === id);
	const name = cleanBotText(bot?.name ?? id, true);
	return (
		<span className="v2-kn-memory-author">
			<BotAvatar kind={resolveBotAvatar(bot?.avatar, name)} size={24} />
			{t("memoryPage.author.bot", { name })}
		</span>
	);
}

function MemoryMetaBar({ entry, bots }: { entry: MemoryEntryView; bots: readonly BotSummary[] }) {
	const t = useT();
	const at = entry.updatedAt ?? entry.createdAt;
	const layerLabel =
		entry.layer === "project" ? t("memoryPage.layer.projectShort") : t("memoryPage.layer.global");
	return (
		<div className="v2-kn-mem-meta">
			<MetaTag>{layerLabel}</MetaTag>
			{entry.claim ? (
				<span className={`v2-kn-claim is-${entry.claim}`}>{t(`memoryPage.claim.${entry.claim}`)}</span>
			) : (
				<span className="v2-kn-claim is-unset">
					{t("memoryPage.claim.unset")}
					{entry.reviewAs === "judgment" ? ` · ${t("memoryPage.claim.reviewAsJudgment")}` : ""}
				</span>
			)}
			<MemoryAuthor entry={entry} bots={bots} />
			<span className="v2-kn-mono">{at ? formatRunTime(at) : t("memoryPage.noTime")}</span>
			{entry.userEdited && <span>{t("memoryPage.userEdited")}</span>}
			{entry.promotedTo && <span>{t("memoryPage.v2.memory.promoted")}</span>}
			{entry.externallyModified && (
				<span className="v2-kn-memory-warn">{t("memoryPage.externallyModified")}</span>
			)}
		</div>
	);
}

function MemoryPreviewContent({
	entry,
	bots,
	onPickSource,
}: {
	entry: MemoryEntryView;
	bots: readonly BotSummary[];
	onPickSource?: (source: MemorySource) => void;
}) {
	const t = useT();
	const sources = entry.sources ?? [];
	return (
		<>
			<MemoryMetaBar entry={entry} bots={bots} />
			<div className="v2-kn-mem-md markdown-body select-text" data-testid="v2-kn-mem-rendered">
				{entry.body.trim() ? (
					<StaticMarkdown content={entry.body} />
				) : (
					<p className="v2-kn-faint">{t("memoryPage.v2.inspector.memoryNoBody")}</p>
				)}
			</div>
			{sources.length > 0 && (
				<section className="v2-kn-mem-sources" aria-label={t("memoryPage.v2.inspector.memorySources")}>
					<div className="v2-kn-mem-section-label">{t("memoryPage.v2.inspector.memorySources")}</div>
					<div className="v2-kn-memory-sources">
						{sources.map((src) => (
							<button
								key={`${src.kind}:${src.ref}:${src.label ?? ""}`}
								type="button"
								className="v2-kn-source-chip"
								data-testid="v2-kn-mem-source-chip"
								title={`${src.kind}: ${src.ref}`}
								onClick={() => onPickSource?.(src)}
							>
								<span className="v2-kn-source-kind">{t(`memoryPage.v2.memory.sourceKind.${src.kind}`)}</span>
								<span className="v2-kn-source-ref">{src.label || src.ref}</span>
							</button>
						))}
					</div>
				</section>
			)}
		</>
	);
}

function entrySignature(entry: MemoryEntryView): string {
	return JSON.stringify([
		entryKey(entry),
		entry.title,
		entry.body,
		entry.claim,
		entry.reviewAs,
		entry.sources ?? [],
	]);
}

function useMemoryDraft(entry: MemoryEntryView) {
	const supportsSources = entry.kind === "file";
	const baseClaim: Claim = entry.claim ?? entry.reviewAs;
	const baseSources = supportsSources ? (entry.sources ?? []) : [];
	const [editing, setEditing] = useState(false);
	const [claim, setClaim] = useState<Claim>(baseClaim);
	const [title, setTitle] = useState(entry.title);
	const [body, setBody] = useState(entry.body);
	const [sources, setSources] = useState<MemorySource[]>(() => [...baseSources]);
	const sig = entrySignature(entry);
	const prevSigRef = useRef(sig);

	useEffect(() => {
		if (prevSigRef.current === sig) return;
		prevSigRef.current = sig;
		setClaim(entry.claim ?? entry.reviewAs);
		setTitle(entry.title);
		setBody(entry.body);
		setSources(entry.kind === "file" ? [...(entry.sources ?? [])] : []);
		setEditing(false);
	}, [sig, entry]);

	const dirty =
		title.trim() !== entry.title.trim() ||
		body !== entry.body ||
		claim !== baseClaim ||
		(supportsSources && !sameSources(sources, baseSources));
	const previewEntry: MemoryEntryView = dirty
		? { ...entry, title, body, claim, ...(supportsSources ? { sources } : {}) }
		: entry;
	return {
		supportsSources,
		editing,
		setEditing,
		claim,
		setClaim,
		title,
		setTitle,
		body,
		setBody,
		sources,
		setSources,
		dirty,
		previewEntry,
	};
}

type MemoryDraft = ReturnType<typeof useMemoryDraft>;

function MemoryEditForm({ draft }: { draft: MemoryDraft }) {
	const t = useT();
	return (
		<div className="v2-kn-mem-form" data-testid="v2-kn-mem-edit-form">
			<div className="v2-cap-form-row">
				<span>{t("memoryPage.v2.memory.claimLabel")}</span>
				<Segmented
					size="sm"
					label={t("memoryPage.v2.memory.claimLabel")}
					value={draft.claim}
					options={[
						{ value: "fact" as Claim, label: t("memoryPage.claim.fact") },
						{ value: "judgment" as Claim, label: t("memoryPage.claim.judgment") },
					]}
					onChange={draft.setClaim}
				/>
			</div>
			<label className="v2-cap-label">
				{t("memoryPage.fieldTitle")}
				<input
					className="v2-cap-field is-plain"
					data-testid="v2-kn-mem-title-input"
					maxLength={160}
					placeholder={t("memoryPage.v2.memory.titlePlaceholder")}
					value={draft.title}
					onChange={(e) => draft.setTitle(e.target.value)}
				/>
			</label>
			<label className="v2-cap-label">
				{t("memoryPage.fieldBody")}
				<textarea
					className="v2-cap-field is-plain v2-kn-mem-textarea"
					data-testid="v2-kn-mem-body-input"
					maxLength={20000}
					placeholder={t("memoryPage.v2.memory.bodyPlaceholder")}
					value={draft.body}
					onChange={(e) => draft.setBody(e.target.value)}
				/>
			</label>
			{draft.supportsSources && <MemorySourcesEditor sources={draft.sources} onChange={draft.setSources} />}
		</div>
	);
}

function MemoryToolbar(props: {
	label: string;
	editing: boolean;
	busy: boolean;
	saveBlock: string | null;
	onToggle: () => void;
	onSave: () => void;
	onRemove: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-kn-mem-bar" role="toolbar" aria-label={props.label}>
			<div className="v2-kn-mem-bar-left">
				<V2Button
					size="sm"
					aria-pressed={props.editing}
					data-testid="v2-kn-mem-toggle-edit"
					onClick={props.onToggle}
				>
					{props.editing ? t("bots.v2.doc.preview") : t("bots.v2.doc.edit")}
				</V2Button>
				<V2Button
					size="sm"
					variant="primary"
					data-testid="v2-kn-mem-save"
					disabled={props.busy || props.saveBlock !== null}
					title={props.saveBlock ?? undefined}
					onClick={props.onSave}
				>
					{props.busy ? t("bots.v2.doc.saving") : t("bots.v2.doc.save")}
				</V2Button>
			</div>
			<TrashButton label={t("memoryPage.delete")} disabled={props.busy} compact onClick={props.onRemove} />
		</div>
	);
}

export function MemoryInspectorPane({
	entry,
	memory,
	onPickSource,
}: {
	entry: MemoryEntryView;
	memory: MemoryLayerData;
	onPickSource?: (source: MemorySource) => void;
}) {
	const t = useT();
	const draft = useMemoryDraft(entry);
	const valid = draft.title.trim().length > 0;
	const busy = memory.page.busy;
	const saveBlock = !valid
		? t("memoryPage.v2.memory.titlePlaceholder")
		: !draft.dirty
			? t("bots.v2.doc.unchanged")
			: null;

	const save = async () => {
		if (!valid || !draft.dirty || busy) return;
		const ok = await memory.page.edit(entry, {
			title: draft.title.trim(),
			body: draft.body,
			claim: draft.claim,
			...(draft.supportsSources ? { sources: draft.sources } : {}),
		});
		if (ok) draft.setEditing(false);
	};

	const remove = () => {
		void askConfirm({
			title: t("memoryPage.v2.delete.memoryTitle", { title: entry.title }),
			body: t("memoryPage.v2.delete.memoryBody"),
			confirmLabel: t("memoryPage.v2.delete.memoryConfirm"),
			danger: true,
		}).then((ok) => {
			if (ok) void memory.page.remove(entry);
		});
	};

	const counts = textCounts(draft.dirty || draft.editing ? draft.body : entry.body);
	return (
		<div className="v2-kn-mem-pane" data-testid="v2-kn-mem-inspector">
			<MemoryToolbar
				label={cleanBotText(entry.title, true)}
				editing={draft.editing}
				busy={busy}
				saveBlock={saveBlock}
				onToggle={() => draft.setEditing((on) => !on)}
				onSave={() => void save()}
				onRemove={remove}
			/>
			<div className="v2-kn-mem-body">
				{draft.editing ? (
					<MemoryEditForm draft={draft} />
				) : (
					<MemoryPreviewContent
						entry={draft.previewEntry}
						bots={memory.page.bots}
						onPickSource={onPickSource}
					/>
				)}
			</div>
			<div className="v2-kn-mem-foot">
				<span className="v2-kn-mem-counts tabular-nums" data-testid="v2-kn-mem-counts">
					{t("bots.v2.soulCount", counts)}
				</span>
			</div>
		</div>
	);
}
