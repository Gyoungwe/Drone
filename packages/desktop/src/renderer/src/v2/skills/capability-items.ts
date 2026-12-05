import type {
	ConfiguredPackageInfo,
	InstitutionalStatus,
	LoadedSkill,
	McpConfigSnapshot,
	McpStatus,
	PackageSourceRecord,
	ResourceBriefInput,
	SkillRepositoryRecord,
	ZoteroStatus,
} from "@drone/shared";
import { DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES, npmPackageName } from "@drone/shared";
import { BOT_CONNECTOR_SPECS, type BotConnectorSpec } from "../../components/bots/BotConnectorPicker";
import type { MessageKey, useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { type AssignContext, type Assignment, isLit } from "./assignment";
import {
	mcpBriefInput,
	pluginBriefInput,
	pluginName,
	pluginOrigin,
	repoBriefInput,
	skillBriefInput,
} from "./brief-inputs";

type T = ReturnType<typeof useT>;

/** Bot 自带工具不在这里列：它们归各 Bot 的「内置工具」折叠区管理。 */
export const CATEGORIES = ["skill", "connector", "mcp", "plugin"] as const;
export type Category = (typeof CATEGORIES)[number];

/** 没有逐 bot 点亮条的原因（行右侧显示一句说明）。 */
export type NoStripReason = "builtin" | "webdav" | "repo";
/** 「配置」打开的现有配置入口。 */
export type ConfigTarget = "zotero" | "institutional" | "knowledge";
export type RemoveAction =
	| { kind: "skill"; path: string }
	| { kind: "repo"; id: string }
	| { kind: "package"; source: string; scope: "user" | "project" }
	| { kind: "mcp"; name: string };

export interface McpPreviewMeta {
	transport: string;
	status: string;
	toolCount: number;
	disabled: boolean;
	command?: string;
	url?: string;
	sourcePath: string;
}

/** 已安装列表的一行。 */
export interface CapItem {
	id: string;
	category: Category;
	name: string;
	/** 等宽小字类型：Skill / MCP / 连接器 / 插件来源 */
	type: string;
	description: string;
	assign: Assignment | null;
	noStrip?: NoStripReason;
	warn?: MessageKey;
	/** 抽屉与右侧预览栏里只读的地址 / 路径 / 命令 */
	address?: string;
	/** 可在浏览器打开的上游仓库 / 包主页地址（Skill / 技能源 / Pi 插件） */
	repoUrl?: string;
	/** 来源范围标签（用户级 / 本项目 / 内置） */
	scopeLabel?: string;
	/** 是否可作为 SKILL.md 正文预览 */
	isSkillDoc?: boolean;
	/** MCP 启停开关（与删除分离） */
	toggleMcp?: { name: string; disabled: boolean };
	/** MCP 详情预览元信息 */
	mcpMeta?: McpPreviewMeta;
	config?: ConfigTarget;
	remove?: RemoveAction;
	/** 自定义技能源 ID：供行内「检查更新 / 更新」按钮调用。 */
	repoId?: string;
	/** 该技能源当前是否已检测到上游更新。 */
	repoUpdateAvailable?: boolean;
	/** 资源简介薄层的输入（连接器与宿主工具本来就是中文说明，没有）。 */
	briefInput?: ResourceBriefInput;
	/** 已生成且未过期的中文简介：有就作为行说明，原文放进悬停与管理抽屉。 */
	brief?: string;
}

export interface CapSources {
	skills: readonly LoadedSkill[] | null;
	repositories: readonly SkillRepositoryRecord[];
	mcpConfig: McpConfigSnapshot | null;
	mcpStatus: McpStatus | null;
	zotero: ZoteroStatus | null;
	institutional: InstitutionalStatus | null;
	configured: readonly ConfiguredPackageInfo[] | null;
	/** Git / 本地装的插件记录（按安装目录对上 configured 的 source） */
	pluginSources: readonly PackageSourceRecord[];
}

const OWNER_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const GITHUB_REPO_RE = /^https:\/\/github\.com\/[^/]+\/[^/]+$/iu;

function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

function normalizeWebRepoUrl(raw: string | undefined, allowShorthand = false): string | undefined {
	if (!raw || hasControlChars(raw)) return undefined;
	const text = raw.trim();
	if (!text) return undefined;
	const withoutGitPlus = text.startsWith("git+") ? text.slice(4) : text;
	if (/^github:/iu.test(withoutGitPlus)) {
		const slug = withoutGitPlus
			.slice(7)
			.replace(/\.git$/u, "")
			.replaceAll(/^\/+|\/+$/gu, "");
		return OWNER_REPO_RE.test(slug) ? `https://github.com/${slug}` : undefined;
	}
	const scp = withoutGitPlus.match(/^(?:[A-Za-z0-9_.-]+@)([A-Za-z0-9.-]+):([^#\s?]+)$/u);
	const candidate =
		scp?.[1] && scp[2]
			? `https://${scp[1]}/${scp[2].replace(/\.git$/u, "").replaceAll(/^\/+|\/+$/gu, "")}`
			: withoutGitPlus;
	if (!scp && allowShorthand) {
		const cleaned = withoutGitPlus.replace(/\.git$/u, "");
		if (OWNER_REPO_RE.test(cleaned)) return `https://github.com/${cleaned}`;
	}
	if (!URL.canParse(candidate)) return undefined;
	const parsed = new URL(candidate);
	if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) return undefined;
	const cleanPath = parsed.pathname.replace(/\/+$/u, "").replace(/\.git$/u, "");
	return `${parsed.protocol}//${parsed.host}${cleanPath}`;
}

function resolveSkillRepoUrl(skill: LoadedSkill): string | undefined {
	const repo = normalizeWebRepoUrl(skill.repository);
	if (!repo) return undefined;
	if (!skill.repositoryPath || !GITHUB_REPO_RE.test(repo)) return repo;
	const dirPath = skill.repositoryPath
		.replaceAll("\\", "/")
		.replaceAll(/^\/+|\/+$/gu, "")
		.replace(/(?:^|\/)SKILL\.md$/iu, "");
	if (!dirPath) return repo;
	const segments = dirPath.split("/").filter(Boolean);
	if (segments.some((segment) => segment === "." || segment === "..")) return repo;
	const encoded = segments.map(encodeURIComponent).join("/");
	return encoded ? `${repo}/tree/HEAD/${encoded}` : repo;
}

function resolvePluginRepoUrl(
	pkg: ConfiguredPackageInfo,
	record: PackageSourceRecord | undefined,
): string | undefined {
	const fromRecord = normalizeWebRepoUrl(record?.source, true);
	if (fromRecord) return fromRecord;
	const npm = npmPackageName(pkg.source);
	if (npm) return `https://www.npmjs.com/package/${npm}`;
	return normalizeWebRepoUrl(pkg.source, false);
}

const REMOVABLE_SKILL_SOURCES = new Set(["user", "project", "local", "auto", "settings", "cli"]);

const isRemovableSkill = (skill: LoadedSkill, managedRepoSources: ReadonlySet<string>): boolean => {
	if (skill.repository && managedRepoSources.has(skill.repository)) return false;
	if (skill.source === "builtin" || isHostPlugin(skill.source)) return false;
	const normPath = skill.path.replaceAll("\\", "/");
	if (normPath.includes("/node_modules/") || normPath.includes("/extension-packages/")) return false;
	const hasUserOrProjectScope =
		skill.scope === "user" ||
		skill.scope === "project" ||
		skill.source === "user" ||
		skill.source === "project";
	if (!hasUserOrProjectScope) return false;
	return REMOVABLE_SKILL_SOURCES.has(skill.source);
};

function skillItems(src: CapSources, t: T): CapItem[] {
	const managedRepoSources = new Set(src.repositories.map((repo) => repo.source));
	const seen = new Set<string>();
	const items: CapItem[] = [];
	for (const skill of src.skills ?? []) {
		if (seen.has(skill.name)) continue;
		seen.add(skill.name);
		const removable = isRemovableSkill(skill, managedRepoSources);
		items.push({
			id: `skill:${skill.name}`,
			category: "skill",
			name: skill.name,
			type: "Skill",
			description: skill.description,
			assign: { kind: "skill", name: skill.name },
			address: skill.path,
			repoUrl: resolveSkillRepoUrl(skill),
			scopeLabel:
				removable && (skill.scope === "project" || skill.source === "project")
					? t("skillsConnections.v2.scopeProject")
					: removable
						? t("skillsConnections.v2.scopeUser")
						: t("skillsConnections.v2.preview.scopeBuiltin"),
			isSkillDoc: true,
			remove: removable ? { kind: "skill", path: skill.path } : undefined,
			briefInput: skillBriefInput(skill),
		});
	}
	const repos = src.repositories.map<CapItem>((repo) => ({
		id: `repo:${repo.id}`,
		category: "skill",
		name: repo.name,
		type: `${t("skillsConnections.v2.type.repo")} · ${repo.kind}`,
		description: t("skillsConnections.repositoryMeta", { count: repo.skillCount, license: repo.license }),
		assign: null,
		noStrip: "repo",
		warn: repo.updateAvailable ? "skillsConnections.v2.repoUpdateAvailable" : undefined,
		address: repo.source,
		repoUrl: normalizeWebRepoUrl(repo.source, true),
		scopeLabel: t("skillsConnections.v2.scopeUser"),
		remove: { kind: "repo", id: repo.id },
		repoId: repo.id,
		repoUpdateAvailable: Boolean(repo.updateAvailable),
		briefInput: repoBriefInput(repo),
	}));
	return [...items, ...repos];
}

function connectorWarn(spec: BotConnectorSpec, src: CapSources): MessageKey | undefined {
	if (spec.id === "zotero" && src.zotero && !src.zotero.localApiReachable)
		return "skillsConnections.v2.zoteroOffline";
	if (spec.id === "institutional" && src.institutional && !src.institutional.config.configured)
		return "skillsConnections.v2.needsSetup";
	return undefined;
}

const CONNECTOR_CONFIG: Partial<Record<BotConnectorSpec["id"], ConfigTarget>> = {
	zotero: "zotero",
	institutional: "institutional",
	webdav: "knowledge",
};

function connectorItems(src: CapSources, t: T): CapItem[] {
	return BOT_CONNECTOR_SPECS.map((spec) => ({
		id: `connector:${spec.id}`,
		category: "connector" as const,
		name: t(`bots.connectors.${spec.id}`),
		type: t("skillsConnections.v2.type.connector"),
		description: `${t(`bots.connectors.${spec.id}Hint`)} · ${t(`bots.connectors.${spec.id}Scope`)}`,
		// WebDAV 跟随知识库权限，没有独立的 bot 白名单（与 Bot 页连接器选择一致）
		assign: spec.followsKnowledge ? null : { kind: "tools" as const, tools: spec.tools },
		...(spec.followsKnowledge ? { noStrip: "webdav" as const } : {}),
		warn: connectorWarn(spec, src),
		address: spec.tools.join(" · "),
		scopeLabel: t("skillsConnections.v2.preview.scopeBuiltin"),
		config: CONNECTOR_CONFIG[spec.id],
	}));
}

function mcpItems(src: CapSources, t: T): CapItem[] {
	const status = new Map((src.mcpStatus?.servers ?? []).map((s) => [s.name, s]));
	return (src.mcpConfig?.servers ?? []).map((server) => {
		const live = status.get(server.name);
		const state = server.disabled
			? t("skillsConnections.v2.mcpDisabled")
			: t("skillsConnections.v2.mcpTools", { count: live?.toolCount ?? 0 });
		const scopeLabel =
			server.scope === "project"
				? t("skillsConnections.v2.scopeProject")
				: t("skillsConnections.v2.scopeUser");
		return {
			id: `mcp:${server.name}`,
			category: "mcp" as const,
			name: server.name,
			type: `MCP · ${server.transport}`,
			description: `${state} · ${scopeLabel}`,
			assign: { kind: "mcp" as const, name: server.name },
			warn: live?.status === "needs-auth" ? ("skillsConnections.v2.needsSetup" as const) : undefined,
			address: server.command ?? server.url ?? server.sourcePath,
			scopeLabel,
			toggleMcp: { name: server.name, disabled: server.disabled },
			mcpMeta: {
				transport: server.transport,
				status: live?.status ?? (server.disabled ? "disabled" : "not-connected"),
				toolCount: live?.toolCount ?? 0,
				disabled: server.disabled,
				command: server.command,
				url: server.url,
				sourcePath: server.sourcePath,
			},
			remove: { kind: "mcp" as const, name: server.name },
			briefInput: mcpBriefInput(server),
		};
	});
}

/** 宿主内置 / 第一方插件（`@gyoungwe/*`、内置包）：不受 bot 的 `extensions` 名单管，所有助手都加载。 */
export const isHostPlugin = (name: string) =>
	name.startsWith("@gyoungwe/") || DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES.includes(name);

/** 第三方插件按包名分配（与后端 `extensions:` 的认包方式一致）。 */
function pluginItems(src: CapSources, t: T): CapItem[] {
	return (src.configured ?? []).map((pkg) => {
		const record = src.pluginSources.find((r) => r.installPath === pkg.source);
		const origin = pluginOrigin(pkg, record);
		const name = pluginName(pkg, record);
		const host = isHostPlugin(name);
		return {
			id: `plugin:${pkg.scope}:${pkg.source}`,
			category: "plugin" as const,
			name,
			type: `${t("skillsConnections.v2.type.plugin")} · ${record?.kind ?? pkg.scope}${record?.version ? ` · ${record.version}` : ""}`,
			description: origin,
			assign: host ? null : { kind: "extension" as const, name },
			...(host ? { noStrip: "builtin" as const } : {}),
			address: origin,
			repoUrl: resolvePluginRepoUrl(pkg, record),
			scopeLabel: host
				? t("skillsConnections.v2.preview.scopeBuiltin")
				: pkg.scope === "project"
					? t("skillsConnections.v2.scopeProject")
					: t("skillsConnections.v2.scopeUser"),
			remove: host ? undefined : { kind: "package" as const, source: pkg.source, scope: pkg.scope },
			briefInput: pluginBriefInput(pkg, record),
		};
	});
}

export function buildInstalled(src: CapSources, t: T): CapItem[] {
	return [...skillItems(src, t), ...connectorItems(src, t), ...mcpItems(src, t), ...pluginItems(src, t)];
}

export function assignContext(src: CapSources): AssignContext {
	return {
		skillNames: [...new Set((src.skills ?? []).map((s) => s.name))],
		extensionNames: [
			...new Set(
				(src.configured ?? [])
					.map((pkg) =>
						pluginName(
							pkg,
							src.pluginSources.find((r) => r.installPath === pkg.source),
						),
					)
					.filter((name) => !isHostPlugin(name)),
			),
		],
		mcpNames: (src.mcpConfig?.servers ?? []).map((s) => s.name),
	};
}

export interface ListFilter {
	category: Category | "all";
	query: string;
	/** 行键；空 = 全部 bot */
	botKey: string;
}

interface Searchable {
	category: Category;
	name: string;
	type: string;
	description: string;
	brief?: string;
}

/** 搜索 + 分类；按 bot 筛选时只留给这个 bot 点亮的（没有点亮条的对所有助手可用，保留）。 */
export function filterItems<I extends Searchable & { assign?: Assignment | null }>(
	items: readonly I[],
	filter: ListFilter,
	rows: readonly BotRow[],
	ctx: AssignContext,
): I[] {
	const q = filter.query.trim().toLowerCase();
	const bot = filter.botKey ? rows.find((row) => row.key === filter.botKey)?.bot : undefined;
	return items.filter((item) => {
		if (filter.category !== "all" && item.category !== filter.category) return false;
		if (q && !`${item.name} ${item.type} ${item.description} ${item.brief ?? ""}`.toLowerCase().includes(q))
			return false;
		return !bot || !item.assign || isLit(item.assign, bot, ctx);
	});
}

export function countByCategory(items: readonly { category: Category }[]): Record<Category | "all", number> {
	const counts = { all: items.length, skill: 0, connector: 0, mcp: 0, plugin: 0 };
	for (const item of items) counts[item.category] += 1;
	return counts;
}
