import { useState } from "react";
import { getPi } from "../../api";
import { useI18nStore, useT } from "../../i18n";
import { CapabilityRow, type RowEnv } from "./CapabilityRow";
import type { CapItem } from "./capability-items";
import { RepoBotAssign } from "./RepoBotAssign";
import { RepoGroupActions } from "./SkillRepoActions";
import { buildSkillRepoGroups, type SkillRepoGroup } from "./skill-repo-groups";

function RepoGroupSection({
	group,
	env,
	expanded,
	onToggle,
}: {
	group: SkillRepoGroup;
	env: RowEnv;
	expanded: boolean;
	onToggle: () => void;
}) {
	const t = useT();
	const isZh = useI18nStore((s) => s.language === "zh");
	const panelId = `v2-repo-panel-${group.id.replaceAll(/[^a-z0-9_-]/giu, "-")}`;
	const testId = group.builtinPackItem
		? `v2-cap-${group.builtinPackItem.id}`
		: group.customRepoItem
			? `v2-cap-${group.customRepoItem.id}`
			: `v2-repo-group-${group.id}`;
	const isUndownloadedPack =
		group.kind === "builtin-pack" && group.skills.length === 0 && !group.builtinPack?.installed;
	const repoUrl = group.repoUrl;

	return (
		<section
			className={`v2-repo-group${expanded ? " is-open" : ""}`}
			data-testid={testId}
			data-repo-group={group.id}
		>
			<div className="v2-repo-head">
				<div className="v2-repo-head-left">
					<button
						type="button"
						className="v2-repo-toggle"
						aria-expanded={expanded}
						aria-controls={panelId}
						onClick={onToggle}
					>
						<svg
							className="v2-repo-chevron"
							width="12"
							height="12"
							viewBox="0 0 12 12"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.6"
							strokeLinecap="round"
							strokeLinejoin="round"
							aria-hidden="true"
						>
							<path d="M4.25 2.75L7.75 6L4.25 9.25" />
						</svg>
					</button>
					<h3 className="v2-repo-title">{group.title}</h3>
					{group.subtitle && <span className="v2-repo-subtitle">{group.subtitle}</span>}
					{repoUrl && (
						<button
							type="button"
							className="v2-repo-ext"
							title={t("skillsConnections.v2.jumpRepo", { url: repoUrl })}
							aria-label={t("skillsConnections.v2.jumpRepo", { url: repoUrl })}
							data-testid={`v2-repo-link-${group.id}`}
							onClick={() => void getPi().openResourceExternal(repoUrl)}
						>
							↗
						</button>
					)}
					{group.isBuiltinSource && (
						<span className="v2-repo-badge">{isZh ? "内置源" : "Built-in source"}</span>
					)}
					<span
						className="v2-repo-count"
						title={isZh ? `${group.skills.length} 个技能` : `${group.skills.length} skills`}
					>
						{group.skills.length}
					</span>
				</div>
				<div className="v2-repo-actions">
					<RepoBotAssign group={group} env={env} />
					<RepoGroupActions group={group} env={env} />
				</div>
			</div>
			<div id={panelId} className="v2-repo-body" hidden={!expanded}>
				{group.skills.length > 0 ? (
					group.skills.map((skill) => <CapabilityRow key={skill.id} item={skill} env={env} />)
				) : isUndownloadedPack ? (
					<div className="v2-repo-placeholder">
						{isZh
							? "尚未下载 · 点击上方「安装」按需写入 ~/.pi/agent/skills"
							: 'Not downloaded yet · Click "Install" above to write into ~/.pi/agent/skills'}
					</div>
				) : (
					<div className="v2-repo-placeholder">
						{group.builtinPackItem?.description ??
							group.customRepoItem?.description ??
							(isZh ? "当前仓库下暂无可显示的技能" : "No visible skills in this repository")}
					</div>
				)}
			</div>
		</section>
	);
}

/** 顶部轻量「仓库分类目录」快速跳转/筛选胶囊条 + 按来源仓库构建的两级目录列表。 */
export function SkillRepoGroupList({
	items,
	env,
	query = "",
}: {
	items: readonly CapItem[];
	env: RowEnv;
	query?: string;
}) {
	const language = useI18nStore((s) => s.language);
	const isZh = language === "zh";
	const groups = buildSkillRepoGroups(items, language);
	const [selectedRepoId, setSelectedRepoId] = useState<string | null>(null);
	const [collapsed, setCollapsed] = useState<Readonly<Record<string, boolean>>>({});

	const activeRepoId =
		selectedRepoId && groups.some((group) => group.id === selectedRepoId) ? selectedRepoId : null;
	const shownGroups = activeRepoId ? groups.filter((group) => group.id === activeRepoId) : groups;
	const forceExpand = query.trim().length > 0 || activeRepoId !== null;

	const toggleGroup = (id: string) => {
		setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));
	};

	return (
		<div className="v2-repo-directory">
			{groups.length > 0 && (
				<nav
					className="v2-repo-dir-bar"
					aria-label={isZh ? "仓库分类目录" : "Repository directory"}
					data-testid="v2-skill-repo-dir"
				>
					<button
						type="button"
						className={`v2-repo-pill${activeRepoId === null ? " is-on" : ""}`}
						aria-pressed={activeRepoId === null}
						onClick={() => setSelectedRepoId(null)}
					>
						<span>{isZh ? "全部仓库" : "All repos"}</span>
						<span className="v2-repo-pill-count">{groups.length}</span>
					</button>
					{groups.map((group) => {
						const active = activeRepoId === group.id;
						return (
							<button
								key={group.id}
								type="button"
								className={`v2-repo-pill${active ? " is-on" : ""}`}
								aria-pressed={active}
								data-testid={`v2-repo-dir-${group.id}`}
								onClick={() => setSelectedRepoId((prev) => (prev === group.id ? null : group.id))}
							>
								<span>{group.title}</span>
								<span className="v2-repo-pill-count">({group.skills.length})</span>
							</button>
						);
					})}
				</nav>
			)}
			<div className="v2-repo-groups">
				{shownGroups.map((group) => (
					<RepoGroupSection
						key={group.id}
						group={group}
						env={env}
						expanded={forceExpand ? true : !collapsed[group.id]}
						onToggle={() => toggleGroup(group.id)}
					/>
				))}
			</div>
		</div>
	);
}
