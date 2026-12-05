import MarkdownRender from "markstream-react";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripYamlFrontmatter } from "../../lib/format";
import { DeleteButton, McpToggleButton, type RowEnv } from "./CapabilityRow";
import type { CapItem } from "./capability-items";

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

function formatRepoDisplay(url: string): string {
	if (!URL.canParse(url)) return url;
	const parsed = new URL(url);
	const segments = parsed.pathname.split("/").filter(Boolean);
	if (parsed.hostname.toLowerCase() === "github.com" && segments.length >= 2) {
		return `${segments[0]}/${segments[1]}`;
	}
	return `${parsed.host}${parsed.pathname.replace(/\/+$/u, "")}`;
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
	const mcp = item.mcpMeta;
	const repoUrl = item.repoUrl;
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
					label={t("skillsConnections.v2.preview.repo")}
					value={t("skillsConnections.v2.preview.repoCreatedByYou")}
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
			{!mcp && item.address && (
				<div className="v2-cap-fact">
					<span>
						{isLocalFilePath(item.address)
							? t("skillsConnections.v2.preview.localPath")
							: t("skillsConnections.v2.preview.path")}
					</span>
					<div className="v2-cap-fact-path">
						<span className="v2-cap-mono">{item.address}</span>
						{isLocalFilePath(item.address) && (
							<button
								type="button"
								className="v2-cap-btn is-small"
								onClick={() => {
									if (item.address) void getPi().fileAction("reveal", item.address, cwd, null);
								}}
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

/**
 * 技能与连接右侧详情预览栏：默认关闭，点击任意行展开。
 * - Skill：展示来源范围、来源仓库（或「用户自己」）、本地路径及完整 SKILL.md 正文；
 * - MCP / 连接器 / 插件 / 技能源：展示关键元数据、说明与底部操作。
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

			{!item.isSkillDoc && item.description && <p className="v2-cap-original">{item.description}</p>}

			<div className="v2-cap-preview-foot">
				<div className="v2-cap-drawer-left">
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
