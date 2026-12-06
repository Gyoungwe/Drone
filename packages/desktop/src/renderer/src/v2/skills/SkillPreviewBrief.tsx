import { RESOURCE_BRIEF_MAX, type ResourceBriefInput, resourceBriefKey } from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n";
import { StatusChip, V2Button } from "../primitives";
import { useBriefStore } from "./brief-store";
import type { CapItem } from "./capability-items";
import { reportFailure } from "./skill-actions";
import { buildSkillZhSummary } from "./skill-zh-summary";

type BriefBadgeKey =
	| "skillsConnections.previewBrief.badgeUser"
	| "skillsConnections.previewBrief.badgeModel"
	| "skillsConnections.previewBrief.badgeGenerating"
	| "skillsConnections.previewBrief.badgeLocal";

function resolveBriefBadgeKey(
	curated: string,
	source: string | undefined,
	generating: boolean,
): BriefBadgeKey {
	if (curated) {
		return source === "user"
			? "skillsConnections.previewBrief.badgeUser"
			: "skillsConnections.previewBrief.badgeModel";
	}
	return generating
		? "skillsConnections.previewBrief.badgeGenerating"
		: "skillsConnections.previewBrief.badgeLocal";
}

function PreviewZhBriefEditor(p: {
	draft: string;
	busy: boolean;
	onChange: (value: string) => void;
	onSave: () => void;
	onCancel: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-cap-zh-brief-editor">
			<input
				className="v2-cap-field is-plain"
				value={p.draft}
				maxLength={RESOURCE_BRIEF_MAX}
				placeholder={t("skillsConnections.previewBrief.placeholder")}
				aria-label={t("skillsConnections.previewBrief.title")}
				data-testid="v2-skill-preview-brief-input"
				onChange={(e) => p.onChange(e.target.value)}
				onKeyDown={(e) => {
					if (e.nativeEvent.isComposing || e.keyCode === 229) return;
					if (e.key === "Enter") p.onSave();
					if (e.key === "Escape") p.onCancel();
				}}
			/>
			<div className="v2-cap-zh-brief-edit-actions">
				<V2Button size="sm" disabled={p.busy} onClick={p.onCancel}>
					{t("skillsConnections.previewBrief.cancel")}
				</V2Button>
				<V2Button
					size="sm"
					variant="primary"
					disabled={p.busy}
					onClick={p.onSave}
					data-testid="v2-skill-preview-brief-save"
				>
					{t("skillsConnections.previewBrief.save")}
				</V2Button>
			</div>
		</div>
	);
}

function PreviewZhBriefBody(p: {
	curated: string;
	generating: boolean;
	fallback: ReturnType<typeof buildSkillZhSummary>;
	original?: string;
}) {
	const t = useT();
	return (
		<>
			<p className="v2-cap-zh-brief-text">{p.curated || p.fallback.summary}</p>
			{!p.curated && p.generating && (
				<p className="v2-cap-note">{t("skillsConnections.previewBrief.generatingHint")}</p>
			)}
			{!p.curated && p.fallback.trigger && (
				<p className="v2-cap-zh-brief-meta">
					<span className="v2-cap-zh-brief-meta-label">
						{t("skillsConnections.previewBrief.triggerLabel")}
					</span>
					{p.fallback.trigger}
				</p>
			)}
			{!p.curated && p.fallback.highlights.length > 0 && (
				<div className="v2-cap-zh-brief-tags">
					<span className="v2-cap-zh-brief-meta-label">
						{t("skillsConnections.previewBrief.highlightsLabel")}
					</span>
					{p.fallback.highlights.map((tag) => (
						<span key={tag} className="v2-cap-zh-brief-tag">
							{tag}
						</span>
					))}
				</div>
			)}
			{p.original && (
				<p className="v2-cap-zh-brief-orig" title={p.original}>
					<span className="v2-cap-zh-brief-meta-label">
						{t("skillsConnections.previewBrief.originalLabel")}
					</span>
					{p.original}
				</p>
			)}
		</>
	);
}

function PreviewZhBriefHead(p: {
	badgeKey: BriefBadgeKey;
	canEdit: boolean;
	busy: boolean;
	onEdit: () => void;
	onRegenerate: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-cap-zh-brief-head">
			<div className="v2-cap-zh-brief-title">
				<h3 className="v2-cap-preview-h3">{t("skillsConnections.previewBrief.title")}</h3>
				<StatusChip tone={p.badgeKey === "skillsConnections.previewBrief.badgeGenerating" ? "working" : "ok"}>
					{t(p.badgeKey)}
				</StatusChip>
			</div>
			{p.canEdit && (
				<div className="v2-cap-zh-brief-actions">
					<button
						type="button"
						className="v2-cap-zh-brief-link"
						disabled={p.busy}
						onClick={p.onEdit}
						data-testid="v2-skill-preview-brief-edit"
					>
						{t("skillsConnections.previewBrief.edit")}
					</button>
					<button
						type="button"
						className="v2-cap-zh-brief-link"
						disabled={p.busy}
						onClick={p.onRegenerate}
						data-testid="v2-skill-preview-brief-regen"
					>
						{t("skillsConnections.previewBrief.regenerate")}
					</button>
				</div>
			)}
		</div>
	);
}

export function PreviewZhBrief({ item, docBody }: { item: CapItem; docBody: string | null }) {
	const briefInput: ResourceBriefInput | undefined = item.briefInput;
	const briefKey = briefInput ? resourceBriefKey(briefInput) : null;
	const entry = useBriefStore((s) => (briefKey ? s.briefs[briefKey] : undefined));
	const generating = useBriefStore((s) => s.progress !== null);
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState("");
	const [busy, setBusy] = useState(false);

	const curated = item.brief?.trim() || (entry?.fresh ? entry.zh.trim() : "");
	const fallback = useMemo(
		() =>
			buildSkillZhSummary({
				name: item.name,
				category: item.category,
				description: item.description,
				docBody,
			}),
		[item.name, item.category, item.description, docBody],
	);
	useEffect(() => setDraft(curated || fallback.summary), [curated, fallback.summary]);
	useEffect(() => {
		if (briefInput && !curated) useBriefStore.getState().enqueue([briefInput]);
	}, [briefInput, curated]);

	const commit = (value: string) => {
		if (!briefInput) return;
		setBusy(true);
		void useBriefStore
			.getState()
			.save(briefInput, value.trim())
			.then(() => setEditing(false))
			.catch(reportFailure)
			.finally(() => setBusy(false));
	};

	const desc = item.description.trim();
	const original = curated ? (desc && desc !== curated ? desc : undefined) : fallback.originalDesc;
	return (
		<section className="v2-cap-zh-brief" data-testid="v2-skill-preview-zh-brief">
			<PreviewZhBriefHead
				badgeKey={resolveBriefBadgeKey(curated, entry?.source, generating)}
				canEdit={Boolean(briefInput && !editing)}
				busy={busy}
				onEdit={() => {
					setDraft(curated || fallback.summary);
					setEditing(true);
				}}
				onRegenerate={() => commit("")}
			/>
			{editing ? (
				<PreviewZhBriefEditor
					draft={draft}
					busy={busy}
					onChange={setDraft}
					onSave={() => commit(draft)}
					onCancel={() => setEditing(false)}
				/>
			) : (
				<PreviewZhBriefBody
					curated={curated}
					generating={generating}
					fallback={fallback}
					original={original}
				/>
			)}
		</section>
	);
}
