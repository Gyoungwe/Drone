import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { StaticMarkdown } from "../../components/StaticMarkdown";
import { useT } from "../../i18n";
import { stripYamlFrontmatter } from "../../lib/format";
import { V2Button } from "../primitives";
import { DeleteButton, McpToggleButton, type RowEnv, SkillUpdateButton } from "./CapabilityRow";
import { type CapItem, formatRepoDisplay } from "./capability-items";
import { PreviewZhBrief } from "./SkillPreviewBrief";

function SkillDocBody({ text }: { text: string }) {
	return (
		<div className="v2-cap-doc-md">
			<StaticMarkdown content={text} />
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
			{(item.domainLabel || item.domain) && (
				<div className="v2-cap-fact" data-testid="v2-skill-preview-domain">
					<span>{t("skillsConnections.v2.preview.domain")}</span>
					<span>{item.domainLabel || item.domain}</span>
				</div>
			)}
			{item.domainSource && (
				<div className="v2-cap-fact" data-testid="v2-skill-preview-domain-source">
					<span>{t("skillsConnections.v2.preview.domainSource")}</span>
					<span>{t(`skillsConnections.v2.domainSource.${item.domainSource}`)}</span>
				</div>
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
							<V2Button
								size="sm"
								onClick={() => void getPi().fileAction("reveal", address, cwd, null)}
								data-testid="v2-skill-preview-reveal"
							>
								{t("skillsConnections.v2.preview.revealInFolder")}
							</V2Button>
						)}
					</div>
				</div>
			)}
		</div>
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
						<V2Button size="sm" onClick={() => void getPi().openMcpConfig(env.cwd ?? undefined)}>
							{t("skillsConnections.v2.openConfigFile")}
						</V2Button>
					)}
					{configTarget && (
						<V2Button size="sm" variant="primary" onClick={() => env.onConfig(configTarget)}>
							{t("skillsConnections.v2.openSettings")}
						</V2Button>
					)}
				</div>
			</div>
		</div>
	);
}
