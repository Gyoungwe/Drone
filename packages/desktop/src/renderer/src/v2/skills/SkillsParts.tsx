import { useState } from "react";
import { useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { CapabilityRow, type RowEnv } from "./CapabilityRow";
import { CATEGORIES, type CapItem, type Category } from "./capability-items";
import type { RecItem } from "./recommended";
import { installRecommended, reportFailure } from "./skill-actions";

export type ViewTab = "installed" | "recommended";

export function PageHead({
	onUrl,
	onCreateWithAi,
	onPlugin,
}: {
	onUrl: () => void;
	onCreateWithAi: () => void;
	onPlugin: () => void;
}) {
	const t = useT();
	return (
		<header className="v2-cap-head">
			<div>
				<h1 className="v2-cap-h1">{t("skillsConnections.v2.title")}</h1>
				<p className="v2-cap-sub">{t("skillsConnections.v2.subtitle")}</p>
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
	const bots = props.rows.filter((row) => row.bot.enabled);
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
						{t(`skillsConnections.v2.${tab}`)} <span className="v2-cap-count">{props.counts[tab]}</span>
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

function RecommendedRow({ item, env }: { item: RecItem; env: RowEnv }) {
	const t = useT();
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
					</div>
					<div className="v2-cap-desc">{item.description}</div>
				</div>
				<div className="v2-cap-actions">
					{item.added ? (
						<span className="v2-cap-ok">
							<span className="v2-cap-dot" aria-hidden="true" />
							{t("skillsConnections.v2.added")}
						</span>
					) : (
						<button type="button" className="v2-cap-btn is-primary" disabled={busy} onClick={add}>
							{busy ? t("skillsConnections.v2.adding") : t("skillsConnections.v2.add")}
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
	expandNonBio,
}: {
	items: readonly (CapItem | RecItem)[];
	env: RowEnv;
	expandNonBio?: boolean;
}) {
	const t = useT();
	const primary: (CapItem | RecItem)[] = [];
	const nonBio: CapItem[] = [];
	for (const item of items) {
		if (!isRec(item) && item.nonBioHidden) nonBio.push(item);
		else primary.push(item);
	}
	return (
		<>
			<Rows items={primary} env={env} />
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

/** 列表：「全部」下按分类分节（节标题），单个分类下平铺；非生信学科技能默认折叠在底部 `<details>`。 */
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
				<SkillAwareRows items={items} env={env} expandNonBio={expandNonBio} />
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
							<SkillAwareRows items={section} env={env} expandNonBio={expandNonBio} />
						) : (
							<Rows items={section} env={env} />
						)}
					</section>
				);
			})}
		</div>
	);
}
