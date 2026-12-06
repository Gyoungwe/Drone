import { RESOURCE_BRIEF_MAX, type ResourceBriefInput, resourceBriefKey } from "@drone/shared";
import MarkdownRender from "markstream-react";
import { useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripYamlFrontmatter } from "../../lib/format";
import { useBriefStore } from "./brief-store";
import { DeleteButton, McpToggleButton, type RowEnv, SkillUpdateButton } from "./CapabilityRow";
import { type CapItem, formatRepoDisplay } from "./capability-items";
import { reportFailure } from "./skill-actions";
import { buildSkillZhSummary } from "./skill-zh-summary";

function SkillDocBody({ text }: { text: string }) {
	return (
		<div className="v2-cap-doc-md">
			<MarkdownRender content={text} final fade={false} deferNodesUntilVisible={false} />
		</div>
	);
}

function isLocalFilePath(value: string): boolean {
	return /^(?:[/~]|[A-Za-z]:[\\/])/u.test(value);
}

interface DocState {
	loading: boolean;
	text: string | null;
	error: string | null;
}

function useSkillMarkdown(item: CapItem, cwd: string | null): DocState {
	const [state, setState] = useState<DocState>({ loading: false, text: null, error: null });
	const path = item.isSkillDoc ? item.address : undefined;

	useEffect(() => {
		if (!path) {
			setState({ loading: false, text: null, error: null });
			return;
		}
		let active = true;
		setState({ loading: true, text: null, error: null });
		void getPi()
			.previewFile(path, cwd ?? undefined, false)
			.then((res) => {
				if (!active) return;
				setState({ loading: false, text: res.text ?? "", error: null });
			})
			.catch((err: unknown) => {
				if (!active) return;
				setState({ loading: false, text: null, error: err instanceof Error ? err.message : String(err) });
			});
		return () => {
			active = false;
		};
	}, [path, cwd]);

	return state;
}

function PreviewFact({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
	return (
		<div className="v2-cap-fact">
			<span>{label}</span>
			<span className={mono ? "v2-cap-mono" : undefined}>{value}</span>
		</div>
	);
}

function PreviewFacts({ item, cwd }: { item: CapItem; cwd: string | null }) {
	const t = useT();
	const { mcpMeta: mcp, repoUrl, address } = item;
	const localAddr = Boolean(address && isLocalFilePath(address));
	return (
		<div className="v2-cap-facts">
			{item.scopeLabel && (
				<PreviewFact label={t("skillsConnections.v2.preview.scope")} value={item.scopeLabel} />
			)}
			{repoUrl ? (
				<div className="v2-cap-fact">
					<span>{t("skillsConnections.v2.preview.repo")}</span>
					<button
						type="button"
						className="v2-cap-fact-link v2-cap-mono"
						title={repoUrl}
						onClick={() => void getPi().openResourceExternal(repoUrl)}
						data-testid="v2-skill-preview-repo-link"
					>
						{formatRepoDisplay(repoUrl)} ↗
					</button>
				</div>
			) : item.isSkillDoc ? (
				<PreviewFact
					label={t("skillsConnections.v2.preview.origin")}
					value={item.originLabel ?? t("skillsConnections.v2.originLocal")}
				/>
			) : null}
			{mcp && (
				<>
					<PreviewFact label={t("skillsConnections.v2.preview.transport")} value={mcp.transport} mono />
					<PreviewFact label={t("skillsConnections.v2.preview.status")} value={mcp.status} mono />
					<PreviewFact
						label={t("skillsConnections.v2.preview.tools")}
						value={t("skillsConnections.v2.mcpTools", { count: mcp.toolCount })}
					/>
					{mcp.command && (
						<PreviewFact label={t("skillsConnections.v2.url.command")} value={mcp.command} mono />
					)}
					{mcp.url && <PreviewFact label={t("skillsConnections.v2.url.address")} value={mcp.url} mono />}
					<PreviewFact label={t("skillsConnections.v2.preview.path")} value={mcp.sourcePath} mono />
				</>
			)}
			{!mcp && address && (
				<div className="v2-cap-fact">
					<span>
						{t(localAddr ? "skillsConnections.v2.preview.localPath" : "skillsConnections.v2.preview.path")}
					</span>
					<div className="v2-cap-fact-path">
						<span className="v2-cap-mono">{address}</span>
						{localAddr && (
							<button
								type="button"
								className="v2-cap-btn is-small"
								onClick={() => void getPi().fileAction("reveal", address, cwd, null)}
								data-testid="v2-skill-preview-reveal"
							>
								{t("skillsConnections.v2.preview.revealInFolder")}
							</button>
						)}
					</div>
				</div>
			)}
		</div>
	);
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
					if (e.key === "Enter") p.onSave();
					if (e.key === "Escape") p.onCancel();
				}}
			/>
			<div className="v2-cap-zh-brief-edit-actions">
				<button type="button" className="v2-cap-btn is-small" disabled={p.busy} onClick={p.onCancel}>
					{t("skillsConnections.previewBrief.cancel")}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-primary is-small"
					disabled={p.busy}
					onClick={p.onSave}
					data-testid="v2-skill-preview-brief-save"
				>
					{t("skillsConnections.previewBrief.save")}
				</button>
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

function PreviewZhBrief({ item, docBody }: { item: CapItem; docBody: string | null }) {
	const t = useT();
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

	const badgeKey = curated
		? entry?.source === "user"
			? "skillsConnections.previewBrief.badgeUser"
			: "skillsConnections.previewBrief.badgeModel"
		: generating
			? "skillsConnections.previewBrief.badgeGenerating"
			: "skillsConnections.previewBrief.badgeLocal";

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
			<div className="v2-cap-zh-brief-head">
				<div className="v2-cap-zh-brief-title">
					<h3 className="v2-cap-preview-h3">{t("skillsConnections.previewBrief.title")}</h3>
					<span className="v2-cap-zh-brief-badge">{t(badgeKey)}</span>
				</div>
				{briefInput && !editing && (
					<div className="v2-cap-zh-brief-actions">
						<button
							type="button"
							className="v2-cap-zh-brief-link"
							disabled={busy}
							onClick={() => {
								setDraft(curated || fallback.summary);
								setEditing(true);
							}}
							data-testid="v2-skill-preview-brief-edit"
						>
							{t("skillsConnections.previewBrief.edit")}
						</button>
						<button
							type="button"
							className="v2-cap-zh-brief-link"
							disabled={busy}
							onClick={() => commit("")}
							data-testid="v2-skill-preview-brief-regen"
						>
							{t("skillsConnections.previewBrief.regenerate")}
						</button>
					</div>
				)}
			</div>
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

/**
 * 技能与连接右侧详情预览栏：默认关闭，点击任意行展开。
 * - 顶部统一展示整理好的中文简介（支持编辑保存与重新生成）及来源元数据；
 * - Skill 展示完整可滚动的 SKILL.md 正文，底部保留操作栏。
 */
export function SkillPreviewPane({ item, env }: { item: CapItem; env: RowEnv }) {
	const t = useT();
	const doc = useSkillMarkdown(item, env.cwd);
	const docBody = doc.text !== null ? stripYamlFrontmatter(doc.text) : null;
	const configTarget = item.config;

	return (
		<div className="v2-cap-preview" data-testid="v2-skill-preview-pane">
			<div className="v2-cap-preview-head">
				<span className="v2-cap-type">{item.type}</span>
				{item.warn && (
					<span className="v2-cap-warn">
						<span className="v2-cap-dot" aria-hidden="true" />
						{t(item.warn)}
					</span>
				)}
			</div>

			<PreviewZhBrief key={item.id} item={item} docBody={docBody} />

			<PreviewFacts item={item} cwd={env.cwd} />

			{item.isSkillDoc && (
				<section className="v2-cap-preview-sec v2-cap-preview-doc" data-testid="v2-skill-preview-doc">
					<h3 className="v2-cap-preview-h3">{t("skillsConnections.v2.preview.skillDoc")}</h3>
					{doc.loading && <p className="v2-cap-note">{t("skillsConnections.v2.preview.loadingDoc")}</p>}
					{doc.error && (
						<p className="v2-cap-error">
							{t("skillsConnections.v2.preview.docError", { detail: doc.error })}
						</p>
					)}
					{!doc.loading &&
						!doc.error &&
						docBody !== null &&
						(docBody.trim() ? (
							<SkillDocBody text={docBody} />
						) : (
							<p className="v2-cap-note">{t("skillsConnections.v2.preview.noDoc")}</p>
						))}
				</section>
			)}

			<div className="v2-cap-preview-foot">
				<div className="v2-cap-drawer-left">
					<SkillUpdateButton item={item} env={env} />
					<McpToggleButton item={item} env={env} />
					<DeleteButton item={item} env={env} />
				</div>
				<div className="v2-cap-drawer-left">
					{item.category === "mcp" && (
						<button
							type="button"
							className="v2-cap-btn is-small"
							onClick={() => void getPi().openMcpConfig(env.cwd ?? undefined)}
						>
							{t("skillsConnections.v2.openConfigFile")}
						</button>
					)}
					{configTarget && (
						<button
							type="button"
							className="v2-cap-btn is-primary is-small"
							onClick={() => env.onConfig(configTarget)}
						>
							{t("skillsConnections.v2.openSettings")}
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
