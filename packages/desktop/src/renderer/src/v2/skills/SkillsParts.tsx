import { useState } from "react";
import { getPi } from "../../api";
import { useI18nStore, useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { CapabilityRow, type RowEnv } from "./CapabilityRow";
import { CATEGORIES, type CapItem, type Category } from "./capability-items";
import type { RecItem } from "./recommended";
import { SkillRepoGroupList } from "./SkillRepoGroupList";
import { installRecommended, reportFailure } from "./skill-actions";

export type ViewTab = "installed" | "recommended";

function inferHomeDir(
	mcpConfigPath: string | null | undefined,
	skillPaths: readonly string[],
): string | null {
	if (mcpConfigPath) {
		const m = /^(.+)[\\/]\.pi[\\/]agent[\\/]mcp\.json$/iu.exec(mcpConfigPath);
		if (m?.[1]) return m[1];
	}
	for (const p of skillPaths) {
		const m = /^(.+)[\\/](?:\.pi[\\/]agent|\.agents)[\\/]skills(?:[\\/]|$)/iu.exec(p);
		if (m?.[1]) return m[1];
	}
	return null;
}

function openStoragePath(
	displayPath: string,
	opts: { resolvedPath: string | null; cwd: string | null; mcpScope?: "user" | "project" },
): void {
	const pi = getPi() as ReturnType<typeof getPi> & { openPath?: (target: string) => Promise<unknown> };
	if (typeof pi.openPath === "function") {
		void pi.openPath(opts.resolvedPath ?? displayPath).catch(reportFailure);
		return;
	}
	if (opts.mcpScope && typeof pi.openMcpConfig === "function") {
		void pi
			.openMcpConfig(opts.mcpScope === "project" ? (opts.cwd ?? undefined) : undefined)
			.catch(reportFailure);
		return;
	}
	if (typeof pi.fileAction === "function") {
		void pi.fileAction("openDefault", opts.resolvedPath ?? displayPath, opts.cwd, null).catch(reportFailure);
	}
}

export function PageHead({
	cwd,
	mcpConfigPath,
	skillPaths = [],
	onUrl,
	onCreateWithAi,
	onPlugin,
}: {
	cwd: string | null;
	mcpConfigPath?: string | null;
	skillPaths?: readonly string[];
	onUrl: () => void;
	onCreateWithAi: () => void;
	onPlugin: () => void;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const isZh = language === "zh";
	const home = inferHomeDir(mcpConfigPath, skillPaths);
	const piSkillsPath = home ? `${home}/.pi/agent/skills` : null;
	const agentSkillsPath = home ? `${home}/.agents/skills` : null;
	const projectSkillsPath = cwd ? `${cwd}/.agents/skills` : null;
	const userMcpPath = mcpConfigPath ?? (home ? `${home}/.pi/agent/mcp.json` : null);
	const projectMcpPath = cwd ? `${cwd}/.pi/mcp.json` : null;
	return (
		<header className="v2-cap-head">
			<div className="min-w-0 flex-1">
				<h1 className="v2-cap-h1">{t("skillsConnections.v2.title")}</h1>
				<p className="v2-cap-sub">{t("skillsConnections.v2.subtitle")}</p>
				<div className="v2-cap-sources-note" data-testid="v2-skills-storage-paths">
					<span>{isZh ? "Skill 读取目录：" : "Skills loaded from: "}</span>
					<button
						type="button"
						className="v2-cap-path-link"
						onClick={() => openStoragePath("~/.pi/agent/skills", { resolvedPath: piSkillsPath, cwd })}
					>
						~/.pi/agent/skills
					</button>
					<span>{isZh ? "、" : ", "}</span>
					<button
						type="button"
						className="v2-cap-path-link"
						onClick={() => openStoragePath("~/.agents/skills", { resolvedPath: agentSkillsPath, cwd })}
					>
						~/.agents/skills
					</button>
					{cwd && (
						<>
							<span>{isZh ? "、当前课题 " : ", project "}</span>
							<button
								type="button"
								className="v2-cap-path-link"
								onClick={() => openStoragePath(".agents/skills", { resolvedPath: projectSkillsPath, cwd })}
							>
								.agents/skills
							</button>
						</>
					)}
					<span>{isZh ? " 及内置扩展包；MCP 读取配置：" : " & built-in packages; MCP config: "}</span>
					<button
						type="button"
						className="v2-cap-path-link"
						onClick={() =>
							openStoragePath("~/.pi/agent/mcp.json", {
								resolvedPath: userMcpPath,
								cwd,
								mcpScope: "user",
							})
						}
					>
						~/.pi/agent/mcp.json
					</button>
					{cwd && (
						<>
							<span>{isZh ? " 与课题级 " : " & project "}</span>
							<button
								type="button"
								className="v2-cap-path-link"
								onClick={() =>
									openStoragePath(".pi/mcp.json", {
										resolvedPath: projectMcpPath,
										cwd,
										mcpScope: "project",
									})
								}
							>
								.pi/mcp.json
							</button>
						</>
					)}
				</div>
			</div>
			<div className="v2-cap-head-actions">
				<button type="button" className="v2-cap-btn is-round" onClick={onUrl}>
					{t("skillsConnections.v2.addFromUrl")}
				</button>
				<button type="button" className="v2-cap-btn is-round" onClick={onCreateWithAi}>
					{t("skillsConnections.v2.createWithAi")}
				</button>
				<button type="button" className="v2-cap-btn is-primary is-round" onClick={onPlugin}>
					+ {t("skillsConnections.v2.addPlugin")}
				</button>
			</div>
		</header>
	);
}

/** 已安装 / 精选推荐分段 + 搜索 + 按 bot 筛选（只在已安装下出现）。 */
export function Toolbar(props: {
	tab: ViewTab;
	onTab: (tab: ViewTab) => void;
	counts: Record<ViewTab, number>;
	query: string;
	onQuery: (q: string) => void;
	botKey: string;
	onBot: (key: string) => void;
	rows: readonly BotRow[];
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const bots = props.rows.filter((row) => row.bot.enabled);
	const tabLabel = (tab: ViewTab) =>
		tab === "recommended" ? (language === "zh" ? "推荐目录" : "Catalog") : t(`skillsConnections.v2.${tab}`);
	return (
		<div className="v2-cap-toolbar">
			<div className="v2-set-seg" role="tablist">
				{(["installed", "recommended"] as const).map((tab) => (
					<button
						key={tab}
						type="button"
						role="tab"
						aria-selected={props.tab === tab}
						className={props.tab === tab ? "is-on" : ""}
						onClick={() => props.onTab(tab)}
					>
						{tabLabel(tab)} <span className="v2-cap-count">{props.counts[tab]}</span>
					</button>
				))}
			</div>
			<div className="v2-cap-toolbar-right">
				<input
					className="v2-cap-search"
					type="search"
					value={props.query}
					placeholder={t("skillsConnections.v2.search")}
					aria-label={t("skillsConnections.v2.search")}
					onChange={(e) => props.onQuery(e.target.value)}
				/>
				{props.tab === "installed" && (
					<select
						className="v2-set-select"
						aria-label={t("skillsConnections.v2.botFilter")}
						value={props.botKey}
						onChange={(e) => props.onBot(e.target.value)}
					>
						<option value="">{t("skillsConnections.v2.allBots")}</option>
						{bots.map((row) => (
							<option key={row.key} value={row.key}>
								{row.bot.name}
							</option>
						))}
					</select>
				)}
			</div>
		</div>
	);
}

/** 细线下划线分类条：全部 / 技能 / 连接 / MCP / 插件 / 其他 + 计数。 */
export function CategoryBar({
	value,
	counts,
	onChange,
}: {
	value: Category | "all";
	counts: Record<Category | "all", number>;
	onChange: (c: Category | "all") => void;
}) {
	const t = useT();
	return (
		<div className="v2-cap-cats" role="tablist" aria-label={t("skillsConnections.v2.categories")}>
			{(["all", ...CATEGORIES] as const).map((cat) => (
				<button
					key={cat}
					type="button"
					role="tab"
					aria-selected={value === cat}
					className={value === cat ? "is-on" : ""}
					onClick={() => onChange(cat)}
				>
					{t(`skillsConnections.v2.cat.${cat}`)}
					<span className="v2-cap-count">{counts[cat]}</span>
				</button>
			))}
		</div>
	);
}

/** 推荐目录页签顶部的按需安装说明。 */
export function RecommendedNotice() {
	const language = useI18nStore((s) => s.language);
	return (
		<p className="v2-cap-rec-note" data-testid="v2-recommended-note">
			{language === "zh"
				? "升级至原生 Pi 共享目录架构后，第三方科研技能不再随安装包强制预装占体积；以下精选目录按需点「一键安装」即写入 ~/.pi/agent/skills 或 ~/.pi/agent/mcp.json，已装项自动标为「本机已安装」。"
				: "With the native Pi shared directory, third-party skills and extensions are no longer bundled by default. Click Install on demand to write into ~/.pi/agent/skills or ~/.pi/agent/mcp.json; installed items are marked automatically."}
		</p>
	);
}

function RecommendedRow({ item, env }: { item: RecItem; env: RowEnv }) {
	const language = useI18nStore((s) => s.language);
	const isZh = language === "zh";
	const [busy, setBusy] = useState(false);
	const add = () => {
		setBusy(true);
		void installRecommended(item)
			.then(env.onChanged)
			.catch(reportFailure)
			.finally(() => setBusy(false));
	};
	return (
		<div className="v2-cap-item">
			<div className="v2-cap-row">
				<div className="v2-cap-main">
					<div className="v2-cap-title">
						<span className="v2-cap-name">{item.name}</span>
						<span className="v2-cap-type">{item.type}</span>
						{!item.added && <span className="v2-cap-pending-tag">{isZh ? "未下载" : "Not downloaded"}</span>}
					</div>
					<div className="v2-cap-desc">{item.description}</div>
				</div>
				<div className="v2-cap-actions">
					{item.added ? (
						<span className="v2-cap-ok">
							<span className="v2-cap-dot" aria-hidden="true" />
							{isZh ? "本机已安装" : "Installed locally"}
						</span>
					) : (
						<button type="button" className="v2-cap-btn is-primary" disabled={busy} onClick={add}>
							{busy ? (isZh ? "安装中…" : "Installing…") : isZh ? "一键安装" : "Install"}
						</button>
					)}
				</div>
			</div>
		</div>
	);
}

const isRec = (item: CapItem | RecItem): item is RecItem => "install" in item;

function Rows({ items, env }: { items: readonly (CapItem | RecItem)[]; env: RowEnv }) {
	return items.map((item) =>
		isRec(item) ? (
			<RecommendedRow key={item.id} item={item} env={env} />
		) : (
			<CapabilityRow key={item.id} item={item} env={env} />
		),
	);
}

function SkillAwareRows({
	items,
	env,
	query = "",
	expandNonBio,
}: {
	items: readonly (CapItem | RecItem)[];
	env: RowEnv;
	query?: string;
	expandNonBio?: boolean;
}) {
	const t = useT();
	const installedSkills: CapItem[] = [];
	const otherPrimary: (CapItem | RecItem)[] = [];
	const nonBio: CapItem[] = [];
	for (const item of items) {
		if (!isRec(item) && item.nonBioHidden) nonBio.push(item);
		else if (!isRec(item) && item.category === "skill") installedSkills.push(item);
		else otherPrimary.push(item);
	}
	return (
		<>
			{installedSkills.length > 0 && <SkillRepoGroupList items={installedSkills} env={env} query={query} />}
			{otherPrimary.length > 0 && <Rows items={otherPrimary} env={env} />}
			{nonBio.length > 0 && (
				<details
					className="v2-cap-nonbio"
					data-testid="v2-nonbio-skills-details"
					open={expandNonBio || undefined}
				>
					<summary className="v2-cap-nonbio-summary">
						{t("skillsConnections.v2.nonBioSection", { count: nonBio.length })}
					</summary>
					<Rows items={nonBio} env={env} />
				</details>
			)}
		</>
	);
}

/** 列表：「全部」下按分类分节（节标题），单个分类下平铺；技能按来源仓库建两级目录，非生信学科技能默认折叠在底部 `<details>`。 */
export function CapabilityList({
	items,
	grouped,
	env,
	query = "",
}: {
	items: readonly (CapItem | RecItem)[];
	grouped: boolean;
	env: RowEnv;
	query?: string;
}) {
	const t = useT();
	const expandNonBio = query.trim().length > 0;
	if (items.length === 0) return <p className="v2-cap-empty">{t("skillsConnections.v2.empty")}</p>;
	if (!grouped)
		return (
			<div className="v2-cap-list">
				<SkillAwareRows items={items} env={env} query={query} expandNonBio={expandNonBio} />
			</div>
		);
	return (
		<div className="v2-cap-list">
			{CATEGORIES.map((cat) => {
				const section = items.filter((item) => item.category === cat);
				if (section.length === 0) return null;
				return (
					<section key={cat} aria-label={t(`skillsConnections.v2.section.${cat}`)}>
						<h2 className="v2-cap-section">{t(`skillsConnections.v2.section.${cat}`)}</h2>
						{cat === "skill" ? (
							<SkillAwareRows items={section} env={env} query={query} expandNonBio={expandNonBio} />
						) : (
							<Rows items={section} env={env} />
						)}
					</section>
				);
			})}
		</div>
	);
}
