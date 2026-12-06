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
import {
	DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES,
	isNonBioDefaultHiddenSkill,
	npmPackageName,
	researchSkillProfile,
} from "@drone/shared";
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

export const CATEGORIES = ["skill", "connector", "mcp", "plugin"] as const;
export type Category = (typeof CATEGORIES)[number];
export type NoStripReason = "builtin" | "webdav" | "repo";
export type ConfigTarget = "zotero" | "institutional" | "knowledge";
export type RemoveAction =
	| { kind: "skill"; path: string }
	| { kind: "repo"; id: string }
	| { kind: "package"; source: string; scope: "user" | "project" }
	| { kind: "mcp"; name: string };
export type SkillUpdateTarget =
	| { kind: "repo"; repoId: string; repoLabel: string }
	| { kind: "official"; repoLabel: string }
	| { kind: "github"; skillPath: string; repoUrl: string; repoLabel: string };

export interface CapItem {
	id: string;
	category: Category;
	name: string;
	type: string;
	description: string;
	assign: Assignment | null;
	noStrip?: NoStripReason;
	warn?: MessageKey;
	address?: string;
	repoUrl?: string;
	originLabel?: string;
	originShort?: string;
	skillUpdate?: SkillUpdateTarget;
	scopeLabel?: string;
	isSkillDoc?: boolean;
	nonBioHidden?: boolean;
	toggleMcp?: { name: string; disabled: boolean };
	mcpMeta?: {
		transport: string;
		status: string;
		toolCount: number;
		disabled: boolean;
		command?: string;
		url?: string;
		sourcePath: string;
	};
	config?: ConfigTarget;
	remove?: RemoveAction;
	repoId?: string;
	repoUpdateAvailable?: boolean;
	briefInput?: ResourceBriefInput;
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
	pluginSources: readonly PackageSourceRecord[];
}

const OWNER_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const GITHUB_ROOT_RE = /^https:\/\/github\.com\/[^/]+\/[^/]+$/iu;
const GITHUB_REPO_RE = /^https:\/\/github\.com\/[^/]+\/[^/]+(?:\/tree\/.+)?$/iu;
const REMOVABLE_SOURCES = new Set(["user", "project", "local", "auto", "settings", "cli"]);
const CONNECTOR_CONFIG: Partial<Record<BotConnectorSpec["id"], ConfigTarget>> = {
	zotero: "zotero",
	institutional: "institutional",
	webdav: "knowledge",
};

export function formatRepoDisplay(url: string): string {
	if (!URL.canParse(url)) return url;
	const parsed = new URL(url);
	const segs = parsed.pathname.split("/").filter(Boolean);
	if (parsed.hostname.toLowerCase() === "github.com" && segs.length >= 2) return `${segs[0]}/${segs[1]}`;
	return `${parsed.host}${parsed.pathname.replace(/\/+$/u, "")}`;
}

function normalizeWebRepoUrl(raw: string | undefined, allowShorthand = false): string | undefined {
	if (!raw || [...raw].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) return undefined;
	const body = raw.trim().replace(/^git\+/u, "");
	if (!body) return undefined;
	if (/^github:/iu.test(body)) {
		const slug = body
			.slice(7)
			.replace(/\.git$/u, "")
			.replaceAll(/^\/+|\/+$/gu, "");
		return OWNER_REPO_RE.test(slug) ? `https://github.com/${slug}` : undefined;
	}
	const scp = body.match(/^(?:[A-Za-z0-9_.-]+@)([A-Za-z0-9.-]+):([^#\s?]+)$/u);
	const clean = body.replace(/\.git$/u, "");
	if (!scp && allowShorthand && OWNER_REPO_RE.test(clean)) return `https://github.com/${clean}`;
	const cand =
		scp?.[1] && scp[2]
			? `https://${scp[1]}/${scp[2].replace(/\.git$/u, "").replaceAll(/^\/+|\/+$/gu, "")}`
			: body;
	if (!URL.canParse(cand)) return undefined;
	const u = new URL(cand);
	return (u.protocol === "https:" || u.protocol === "http:") && u.hostname
		? `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/u, "").replace(/\.git$/u, "")}`
		: undefined;
}

function resolveSkillRepoUrl(skill: LoadedSkill): string | undefined {
	const repo = normalizeWebRepoUrl(skill.repository);
	if (!repo || !skill.repositoryPath || !GITHUB_ROOT_RE.test(repo)) return repo;
	const dir = skill.repositoryPath
		.replaceAll("\\", "/")
		.replaceAll(/^\/+|\/+$/gu, "")
		.replace(/(?:^|\/)SKILL\.md$/iu, "");
	const segs = dir ? dir.split("/").filter(Boolean) : [];
	if (!segs.length || segs.some((s) => s === "." || s === "..")) return repo;
	return `${repo}/tree/HEAD/${segs.map(encodeURIComponent).join("/")}`;
}

function resolveSkillOrigin(skill: LoadedSkill, t: T) {
	const p = skill.path.replaceAll("\\", "/");
	const key =
		skill.source === "builtin" ||
		isHostPlugin(skill.source) ||
		/\/(?:node_modules|extension-packages|app\/resources)\//u.test(p)
			? "Builtin"
			: skill.scope === "project" || skill.source === "project"
				? "Project"
				: p.includes("/.config/magpie/") || p.includes("/skill-router/")
					? "ExternalSync"
					: "Local";
	return {
		label: t(`skillsConnections.v2.origin${key}`),
		short: t(`skillsConnections.v2.origin${key}Short`),
	};
}

function resolveSkillUpdate(
	skill: LoadedSkill,
	repoUrl: string | undefined,
	matchedRepo: SkillRepositoryRecord | undefined,
): SkillUpdateTarget | undefined {
	if (matchedRepo)
		return {
			kind: "repo",
			repoId: matchedRepo.id,
			repoLabel: formatRepoDisplay(repoUrl ?? matchedRepo.source),
		};
	if (researchSkillProfile(skill.name))
		return { kind: "official", repoLabel: formatRepoDisplay(repoUrl ?? skill.name) };
	if (!repoUrl || !GITHUB_REPO_RE.test(repoUrl)) return undefined;
	return /\/(?:\.agents|\.pi\/agent)\/skills\//u.test(skill.path.replaceAll("\\", "/"))
		? { kind: "github", skillPath: skill.path, repoUrl, repoLabel: formatRepoDisplay(repoUrl) }
		: undefined;
}

const scopeText = (project: boolean, t: T) =>
	t(project ? "skillsConnections.v2.scopeProject" : "skillsConnections.v2.scopeUser");

const isRemovableSkill = (s: LoadedSkill, managed: ReadonlySet<string>) =>
	!(s.repository && managed.has(s.repository)) &&
	s.source !== "builtin" &&
	!isHostPlugin(s.source) &&
	!/\/(?:node_modules|extension-packages)\//u.test(s.path.replaceAll("\\", "/")) &&
	(s.scope === "user" || s.scope === "project" || s.source === "user" || s.source === "project") &&
	REMOVABLE_SOURCES.has(s.source);

function skillItems(src: CapSources, t: T): CapItem[] {
	const managed = new Set(src.repositories.map((r) => r.source));
	const repoByUrl = new Map(
		src.repositories.flatMap((r) => {
			const u = normalizeWebRepoUrl(r.source, true);
			return u ? [[u, r] as const] : [];
		}),
	);
	const seen = new Set<string>();
	const items: CapItem[] = [];
	for (const skill of src.skills ?? []) {
		if (seen.has(skill.name)) continue;
		seen.add(skill.name);
		const removable = isRemovableSkill(skill, managed);
		const normRepo = normalizeWebRepoUrl(skill.repository);
		const matched =
			(normRepo ? repoByUrl.get(normRepo) : undefined) ?? src.repositories.find((r) => r.name === skill.name);
		const repoUrl =
			resolveSkillRepoUrl(skill) ?? (matched ? normalizeWebRepoUrl(matched.source, true) : undefined);
		const origin = repoUrl ? undefined : resolveSkillOrigin(skill, t);
		const scopeLabel = removable
			? scopeText(skill.scope === "project" || skill.source === "project", t)
			: t("skillsConnections.v2.preview.scopeBuiltin");
		items.push({
			id: `skill:${skill.name}`,
			category: "skill",
			name: skill.name,
			type: "Skill",
			description: skill.description,
			assign: { kind: "skill", name: skill.name },
			address: skill.path,
			repoUrl,
			originLabel: origin?.label,
			originShort: origin?.short,
			skillUpdate: resolveSkillUpdate(skill, repoUrl, matched),
			scopeLabel,
			isSkillDoc: true,
			...(isNonBioDefaultHiddenSkill(skill.name) ? { nonBioHidden: true } : {}),
			remove: removable ? { kind: "skill", path: skill.path } : undefined,
			briefInput: skillBriefInput(skill),
		});
	}
	return [
		...items,
		...src.repositories.map<CapItem>((repo) => ({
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
		})),
	];
}

function connectorItems(src: CapSources, t: T): CapItem[] {
	return BOT_CONNECTOR_SPECS.map((spec) => ({
		id: `connector:${spec.id}`,
		category: "connector" as const,
		name: t(`bots.connectors.${spec.id}`),
		type: t("skillsConnections.v2.type.connector"),
		description: `${t(`bots.connectors.${spec.id}Hint`)} · ${t(`bots.connectors.${spec.id}Scope`)}`,
		assign: spec.followsKnowledge ? null : { kind: "tools" as const, tools: spec.tools },
		...(spec.followsKnowledge ? { noStrip: "webdav" as const } : {}),
		warn:
			spec.id === "zotero" && src.zotero && !src.zotero.localApiReachable
				? "skillsConnections.v2.zoteroOffline"
				: spec.id === "institutional" && src.institutional && !src.institutional.config.configured
					? "skillsConnections.v2.needsSetup"
					: undefined,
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
		const scopeLabel = scopeText(server.scope === "project", t);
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

export const isHostPlugin = (name: string) =>
	name.startsWith("@gyoungwe/") || DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES.includes(name);

function pluginItems(src: CapSources, t: T): CapItem[] {
	return (src.configured ?? []).map((pkg) => {
		const record = src.pluginSources.find((r) => r.installPath === pkg.source);
		const origin = pluginOrigin(pkg, record);
		const name = pluginName(pkg, record);
		const host = isHostPlugin(name);
		const npm = npmPackageName(pkg.source);
		return {
			id: `plugin:${pkg.scope}:${pkg.source}`,
			category: "plugin" as const,
			name,
			type: `${t("skillsConnections.v2.type.plugin")} · ${record?.kind ?? pkg.scope}${record?.version ? ` · ${record.version}` : ""}`,
			description: origin,
			assign: host ? null : { kind: "extension" as const, name },
			...(host ? { noStrip: "builtin" as const } : {}),
			address: origin,
			repoUrl:
				normalizeWebRepoUrl(record?.source, true) ??
				(npm ? `https://www.npmjs.com/package/${npm}` : normalizeWebRepoUrl(pkg.source, false)),
			scopeLabel: host
				? t("skillsConnections.v2.preview.scopeBuiltin")
				: scopeText(pkg.scope === "project", t),
			remove: host ? undefined : { kind: "package" as const, source: pkg.source, scope: pkg.scope },
			briefInput: pluginBriefInput(pkg, record),
		};
	});
}

export function buildInstalled(src: CapSources, t: T): CapItem[] {
	return [...skillItems(src, t), ...connectorItems(src, t), ...mcpItems(src, t), ...pluginItems(src, t)];
}

export function assignContext(src: CapSources): AssignContext {
	const exts = (src.configured ?? [])
		.map((p) =>
			pluginName(
				p,
				src.pluginSources.find((r) => r.installPath === p.source),
			),
		)
		.filter((n) => !isHostPlugin(n));
	return {
		skillNames: [...new Set((src.skills ?? []).map((s) => s.name))],
		extensionNames: [...new Set(exts)],
		mcpNames: (src.mcpConfig?.servers ?? []).map((s) => s.name),
	};
}

export interface ListFilter {
	category: Category | "all";
	query: string;
	botKey: string;
}

export function filterItems<
	I extends {
		category: Category;
		name: string;
		type: string;
		description: string;
		brief?: string;
		assign?: Assignment | null;
	},
>(items: readonly I[], filter: ListFilter, rows: readonly BotRow[], ctx: AssignContext): I[] {
	const q = filter.query.trim().toLowerCase();
	const bot = filter.botKey ? rows.find((row) => row.key === filter.botKey)?.bot : undefined;
	return items.filter(
		(it) =>
			(filter.category === "all" || it.category === filter.category) &&
			(!q || `${it.name} ${it.type} ${it.description} ${it.brief ?? ""}`.toLowerCase().includes(q)) &&
			(!bot || !it.assign || isLit(it.assign, bot, ctx)),
	);
}

export function countByCategory(items: readonly { category: Category }[]): Record<Category | "all", number> {
	const counts = { all: items.length, skill: 0, connector: 0, mcp: 0, plugin: 0 };
	for (const item of items) counts[item.category] += 1;
	return counts;
}
