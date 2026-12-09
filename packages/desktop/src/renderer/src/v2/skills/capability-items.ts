import type {
	BuiltinResearchSkillSource,
	ConfiguredPackageInfo,
	InstitutionalStatus,
	KnowledgeVaultConfig,
	LoadedSkill,
	McpConfigSnapshot,
	McpStatus,
	PackageSourceRecord,
	ResourceBriefInput,
	SkillDomainSource,
	SkillRepositoryRecord,
	ZoteroStatus,
} from "@drone/shared";
import { isNonBioDefaultHiddenSkill, MCP_PRESETS, npmPackageName } from "@drone/shared";
import type { Language, MessageKey, useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { domainLabel as resolveDomainLabel } from "../conversation/process-context-steps";
import { type AssignContext, type Assignment, isLit } from "./assignment";
import {
	mcpBriefInput,
	pluginBriefInput,
	pluginName,
	pluginOrigin,
	repoBriefInput,
	skillBriefInput,
} from "./brief-inputs";
import {
	formatRepoDisplay,
	isHostPlugin,
	isRemovableSkill,
	normalizeWebRepoUrl,
	resolveBuiltinOrigin,
	resolveSkillOrigin,
	resolveSkillRepoUrl,
	resolveSkillUpdate,
	scopeText,
} from "./capability-urls";
import { connectorItems } from "./connector-items";

export { formatRepoDisplay, isHostPlugin };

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
	| { kind: "official"; sourceId?: BuiltinResearchSkillSource; repoLabel: string }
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
	builtinOrigin?: "drone" | "extensions";
	skillUpdate?: SkillUpdateTarget;
	npmUpdate?: { source: string; packageName: string; scope: "user" | "project" };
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
	builtinPack?: {
		id: BuiltinResearchSkillSource;
		installed: boolean;
		updateAvailable: boolean;
		busy: boolean;
		busyPhase?: "checking" | "downloading";
		percent?: number;
	};
	briefInput?: ResourceBriefInput;
	brief?: string;
	searchText?: string;
	domain?: string;
	domainLabel?: string;
	domainSource?: SkillDomainSource;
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
	knowledgeVault?: KnowledgeVaultConfig | null;
}

function resolveSkillDomain(skill: LoadedSkill, language: Language) {
	const resolvedDomainLabel =
		language === "en" && skill.domain
			? resolveDomainLabel(skill.domain, "en")
			: (skill.domainLabel ?? (skill.domain ? resolveDomainLabel(skill.domain, language) : undefined));
	const searchText = [skill.domain, skill.domainLabel, resolvedDomainLabel].filter(Boolean).join(" ");
	return {
		...(skill.domain ? { domain: skill.domain } : {}),
		...(resolvedDomainLabel ? { domainLabel: resolvedDomainLabel } : {}),
		...(skill.domainSource ? { domainSource: skill.domainSource } : {}),
		...(searchText ? { searchText } : {}),
	};
}

function skillItems(src: CapSources, t: T, language: Language): CapItem[] {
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
			builtinOrigin: resolveBuiltinOrigin(skill),
			skillUpdate: resolveSkillUpdate(skill, repoUrl, matched),
			scopeLabel,
			isSkillDoc: true,
			...(isNonBioDefaultHiddenSkill(skill.name) ? { nonBioHidden: true } : {}),
			...resolveSkillDomain(skill, language),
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

const MCP_PRESET_BY_NAME = new Map(MCP_PRESETS.map((preset) => [preset.name, preset]));

function mcpItems(src: CapSources, t: T, language: Language): CapItem[] {
	const status = new Map((src.mcpStatus?.servers ?? []).map((s) => [s.name, s]));
	return (src.mcpConfig?.servers ?? []).map((server) => {
		const live = status.get(server.name);
		const state = server.disabled
			? t("skillsConnections.v2.mcpDisabled")
			: t("skillsConnections.v2.mcpTools", { count: live?.toolCount ?? 0 });
		const scopeLabel = scopeText(server.scope === "project", t);
		const preset = MCP_PRESET_BY_NAME.get(server.name);
		const presetLabel = preset?.label[language];
		const description = presetLabel
			? `${presetLabel} · ${state} · ${scopeLabel}`
			: `${state} · ${scopeLabel}`;
		const searchText = preset
			? `${preset.label.zh} ${preset.label.en} ${preset.description.zh} ${preset.description.en} ${preset.packageName}`
			: undefined;
		return {
			id: `mcp:${server.name}`,
			category: "mcp" as const,
			name: server.name,
			type: `MCP · ${server.transport}`,
			description,
			...(searchText ? { searchText } : {}),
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

function pluginItems(src: CapSources, t: T): CapItem[] {
	return (src.configured ?? []).map((pkg) => {
		const record = src.pluginSources.find((r) => r.installPath === pkg.source);
		const origin = pluginOrigin(pkg, record);
		const name = pluginName(pkg, record);
		const host = isHostPlugin(name);
		const npm = npmPackageName(pkg.source);
		const isThirdPartyNpm = Boolean(
			!host && !record && pkg.source.startsWith("npm:") && npm && !npm.startsWith("@gyoungwe/"),
		);
		return {
			id: `plugin:${pkg.scope}:${pkg.source}`,
			category: "plugin" as const,
			name,
			type: `${t("skillsConnections.v2.type.plugin")} · ${record?.kind ?? pkg.scope}${record?.version ? ` · ${record.version}` : ""}`,
			description: origin,
			assign: host ? null : { kind: "extension" as const, name },
			...(host ? { noStrip: "builtin" as const } : {}),
			...(isThirdPartyNpm && npm
				? { npmUpdate: { source: pkg.source, packageName: npm, scope: pkg.scope } }
				: {}),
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

export function buildInstalled(src: CapSources, t: T, language: Language = "zh"): CapItem[] {
	return [
		...skillItems(src, t, language),
		...connectorItems(src, t),
		...mcpItems(src, t, language),
		...pluginItems(src, t),
	];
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
		searchText?: string;
		assign?: Assignment | null;
	},
>(items: readonly I[], filter: ListFilter, rows: readonly BotRow[], ctx: AssignContext): I[] {
	const q = filter.query.trim().toLowerCase();
	const bot = filter.botKey ? rows.find((row) => row.key === filter.botKey)?.bot : undefined;
	return items.filter(
		(it) =>
			(filter.category === "all" || it.category === filter.category) &&
			(!q ||
				`${it.name} ${it.type} ${it.description} ${it.brief ?? ""} ${it.searchText ?? ""}`
					.toLowerCase()
					.includes(q)) &&
			(!bot || !it.assign || isLit(it.assign, bot, ctx)),
	);
}

export function countByCategory(items: readonly { category: Category }[]): Record<Category | "all", number> {
	const counts = { all: items.length, skill: 0, connector: 0, mcp: 0, plugin: 0 };
	for (const item of items) counts[item.category] += 1;
	return counts;
}
