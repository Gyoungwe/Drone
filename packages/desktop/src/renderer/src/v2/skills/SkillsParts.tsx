import { useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { FilterPillGroup, Fold, Select, UnderlineTabs, V2Button } from "../primitives";
import { CapabilityRow, type RowEnv } from "./CapabilityRow";
import { CATEGORIES, type CapItem, type Category } from "./capability-items";
import type { RecItem } from "./recommended";
import { SkillRepoGroupList } from "./SkillRepoGroupList";
import { PageHead } from "./SkillsPageHead";
import { installRecommended, reportFailure, resetBotCapabilityOverrides } from "./skill-actions";

export { PageHead };
export type ViewTab = "installed" | "recommended";

/** 已安装 / 精选推荐页面级 1px 下划线页签 + 搜索 + 按 bot 筛选（只在已安装下出现）。 */
export function Toolbar(props: {
	tab: ViewTab;
	onTab: (tab: ViewTab) => void;
	counts: Record<ViewTab, number>;
	query: string;
	onQuery: (q: string) => void;
	botKey: string;
	onBot: (key: string) => void;
	rows: readonly BotRow[];
	cwd?: string | null;
}) {
	const t = useT();
	const [resetting, setResetting] = useState(false);
	const bots = props.rows.filter((row) => row.bot.enabled);
	const overriddenBuiltinIds = props.rows
		.filter((row) => row.bot.source === "builtin" && row.bot.hasCapabilityOverrides)
		.map((row) => row.bot.id);
	const tabLabel = (tab: ViewTab) =>
		tab === "recommended" ? t("skillsConnections.v2.recommendedCatalog") : t(`skillsConnections.v2.${tab}`);
	const handleResetDefaults = () => {
		if (resetting || overriddenBuiltinIds.length === 0) return;
		setResetting(true);
		void resetBotCapabilityOverrides(overriddenBuiltinIds, props.cwd ?? null)
			.catch(reportFailure)
			.finally(() => setResetting(false));
	};
	return (
		<div className="v2-cap-toolbar">
			<UnderlineTabs
				ariaLabel={t("skillsConnections.v2.title")}
				value={props.tab}
				tabs={(["installed", "recommended"] as const).map((tab) => ({
					id: tab,
					label: tabLabel(tab),
					count: props.counts[tab],
				}))}
				onChange={props.onTab}
			/>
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
					<>
						<Select
							size="sm"
							label={t("skillsConnections.v2.botFilter")}
							value={props.botKey}
							options={[
								{ value: "", label: t("skillsConnections.v2.allBots") },
								...bots.map((row) => ({ value: row.key, label: row.bot.name })),
							]}
							onChange={props.onBot}
						/>
						{overriddenBuiltinIds.length > 0 && (
							<V2Button
								size="sm"
								variant="ghost"
								disabled={resetting}
								title={t("skillsConnections.v2.resetDefaultsTitle")}
								data-testid="v2-skills-reset-defaults"
								onClick={handleResetDefaults}
							>
								{t("skillsConnections.v2.resetDefaultsBtn")}
							</V2Button>
						)}
					</>
				)}
			</div>
		</div>
	);
}

/** 分类筛选胶囊条：全部 / 技能 / 连接 / MCP / 插件 / 其他 + 计数（与顶层 UnderlineTabs 分层）。 */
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
		<FilterPillGroup
			mode="single"
			className="v2-cap-cats"
			ariaLabel={t("skillsConnections.v2.categories")}
			items={(["all", ...CATEGORIES] as const).map((cat) => ({
				id: cat,
				label: t(`skillsConnections.v2.cat.${cat}`),
				count: counts[cat],
				active: cat === value,
			}))}
			onToggle={onChange}
		/>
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
						<V2Button size="sm" variant="primary" disabled={busy} onClick={add}>
							{busy ? (isZh ? "安装中…" : "Installing…") : isZh ? "一键安装" : "Install"}
						</V2Button>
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
				<Fold
					className="v2-cap-nonbio"
					testId="v2-nonbio-skills-details"
					open={expandNonBio || undefined}
					summary={t("skillsConnections.v2.nonBioSection", { count: nonBio.length })}
				>
					<Rows items={nonBio} env={env} />
				</Fold>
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
