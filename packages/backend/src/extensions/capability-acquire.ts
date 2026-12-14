import { type Static, Type } from "typebox";
import {
	browseConnectorCatalog,
	installCatalogConnector,
	resolveMcpServerName,
} from "../nsh-host/handlers/connectors-catalog";
import { isBlockedConnectorVendor } from "../nsh-host/handlers/connectors-registry-parsers";
import { createSkillCatalogBrowser } from "../nsh-host/handlers/skills-catalog";
import type { SafeFetchOptions } from "../nsh-host/handlers/skills-fetch";
import { createSkillInstaller } from "../nsh-host/handlers/skills-install";
import type { ConnectorCatalogItem, NshHostContext, RemoteSkillCatalogItem } from "../nsh-host/types";
import { hostText } from "../reply-language";
import type { InlineExtension, ToolDefinition } from "../session-engine/sdk";
import {
	buildCapabilityInstallDetails,
	type CapabilityInstallStatus,
	sanitizeAcquireError,
} from "./capability-acquire-status";

export type { CapabilityInstallStatus };

export const CAPABILITY_ACQUIRE_TOOL_NAME = "capability_acquire";

const SKILL_SEARCH_SOURCES = [
	"k-dense-scientific",
	"tooluniverse-skills",
	"deepmind-science-skills",
	"anthropic-knowledge-work",
	"posit-skills",
	"ai-research-skills",
	"huggingface-skills",
	"clawbio-skills",
	"skills-sh",
] as const;

const MCP_SEARCH_SOURCES = ["curated-research", "biocontext-registry", "github-mcp-registry"] as const;
const MCP_FALLBACK_SOURCE = "official-mcp-registry" as const;
const GITHUB_REPO_URL_RE = /^https:\/\/github\.com\/([^/]+\/[^/?#]+)/iu;

export interface CapabilityAcquireDeps {
	readonly agentDir: string;
	readonly defaultCwd: string;
	readonly projectTrusted?: (cwd: string) => boolean;
	readonly reloadMcpSessions?: (cwd?: string) => Promise<void>;
	readonly hasPendingReload?: (cwd?: string) => boolean;
	readonly getRegisteredTools?: () => readonly string[];
	readonly getLastReloadError?: (cwd?: string) => string | undefined;
	readonly fetchOpts?: SafeFetchOptions;
}

const parameters = Type.Object(
	{
		action: Type.Union([Type.Literal("search"), Type.Literal("install_skill"), Type.Literal("install_mcp")]),
		kind: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("skill"), Type.Literal("mcp")])),
		query: Type.Optional(Type.String({ maxLength: 200 })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
		source: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
		slug: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		scope: Type.Optional(Type.Union([Type.Literal("global"), Type.Literal("project")])),
		overwrite: Type.Optional(Type.Boolean()),
		previewOnly: Type.Optional(Type.Boolean()),
		id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		name: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		transport: Type.Optional(Type.Union([Type.Literal("streamable-http"), Type.Literal("stdio")])),
		url: Type.Optional(Type.String({ maxLength: 1024 })),
		command: Type.Optional(Type.String({ maxLength: 256 })),
		args: Type.Optional(Type.Array(Type.String({ maxLength: 512 }), { maxLength: 32 })),
		env: Type.Optional(Type.Record(Type.String({ maxLength: 64 }), Type.String({ maxLength: 512 }))),
		exposure: Type.Optional(Type.Union([Type.Literal("deferred"), Type.Literal("codemode")])),
	},
	{ additionalProperties: false },
);

function buildNshContext(
	deps: CapabilityAcquireDeps,
	cwd: string,
	onReloadError: (reason: string) => void,
	isProjectTrusted?: (dir: string) => boolean,
): NshHostContext {
	const targetCwd = cwd || deps.defaultCwd;
	const projectTrust = isProjectTrusted
		? ({
				read: (dir: string) => ({ trusted: isProjectTrusted(dir) === true }),
			} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>)
		: undefined;
	return {
		backend: {
			...(deps.reloadMcpSessions
				? {
						sessions: {
							reloadMcpSessions: async (scopeCwd?: string) => {
								try {
									await deps.reloadMcpSessions?.(scopeCwd);
								} catch (error) {
									onReloadError(sanitizeAcquireError(error));
								}
							},
						} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
					}
				: {}),
			...(projectTrust ? { projectTrust } : {}),
		},
		agentDir: deps.agentDir,
		defaultCwd: targetCwd,
		workspaceRoots: new Set([targetCwd]),
		emitEvent: () => undefined,
	};
}

function canonicalMcpKey(item: ConnectorCatalogItem): string {
	const m = GITHUB_REPO_URL_RE.exec(item.homepage);
	if (m?.[1]) return `gh:${m[1].replace(/\.git$/iu, "").toLowerCase()}`;
	return `id:${item.id.toLowerCase()}`;
}

async function searchUnifiedSkills(
	ctx: NshHostContext,
	query: string,
	limit: number,
	fetchOpts?: SafeFetchOptions,
) {
	const browse = createSkillCatalogBrowser(ctx, fetchOpts);
	const settled = await Promise.allSettled(SKILL_SEARCH_SOURCES.map((source) => browse({ source, query })));
	const deduped = new Map<string, RemoteSkillCatalogItem>();
	for (const result of settled) {
		if (result.status !== "fulfilled") continue;
		for (const item of result.value.items) {
			if (isBlockedConnectorVendor([item.sourceRepo, item.slug, item.homepageUrl])) continue;
			const key = `${item.sourceRepo.toLowerCase()}/${item.slug.toLowerCase()}`;
			const existing = deduped.get(key);
			if (!existing || (!existing.installed && item.installed)) {
				deduped.set(key, item);
			}
		}
	}
	return [...deduped.values()]
		.sort((a, b) => Number(b.installed) - Number(a.installed) || (b.installs ?? 0) - (a.installs ?? 0))
		.slice(0, limit)
		.map((item) => ({
			kind: "skill" as const,
			id: item.id,
			slug: item.slug,
			name: item.name,
			description: item.description,
			sourceId: item.sourceId,
			sourceRepo: item.sourceRepo,
			license: item.license,
			homepageUrl: item.homepageUrl,
			installSpec: item.installSpec,
			hasScripts: item.hasScripts,
			installed: item.installed,
			...(item.installs !== undefined ? { installs: item.installs } : {}),
			...(item.auditSummary ? { auditSummary: item.auditSummary } : {}),
		}));
}

async function searchUnifiedMcps(
	ctx: NshHostContext,
	query: string,
	limit: number,
	fetchOpts?: SafeFetchOptions,
) {
	const settled = await Promise.allSettled(
		MCP_SEARCH_SOURCES.map((source) => browseConnectorCatalog(ctx, { source, query }, fetchOpts)),
	);
	const deduped = new Map<string, ConnectorCatalogItem>();
	const mergeItems = (items: readonly ConnectorCatalogItem[]) => {
		for (const item of items) {
			if (isBlockedConnectorVendor([item.id, item.name, item.homepage, item.url])) continue;
			const key = canonicalMcpKey(item);
			const existing = deduped.get(key);
			if (!existing || (!existing.installed && item.installed)) {
				deduped.set(key, item);
			}
		}
	};
	for (const result of settled) {
		if (result.status === "fulfilled") mergeItems(result.value.items);
	}
	if (deduped.size < limit) {
		const fallback = await browseConnectorCatalog(
			ctx,
			{ source: MCP_FALLBACK_SOURCE, query },
			fetchOpts,
		).catch(() => undefined);
		if (fallback) mergeItems(fallback.items);
	}
	return [...deduped.values()]
		.sort((a, b) => Number(b.installed) - Number(a.installed) || (b.stars ?? 0) - (a.stars ?? 0))
		.slice(0, limit)
		.map((item) => ({
			kind: "mcp" as const,
			id: item.id,
			name: item.name,
			description: item.description,
			sourceId: item.sourceId,
			category: item.category,
			transport: item.transport,
			...(item.url ? { url: item.url } : {}),
			...(item.command ? { command: item.command } : {}),
			...(item.args?.length ? { args: item.args } : {}),
			...(item.envHints?.length ? { envHints: item.envHints } : {}),
			defaultExposure: item.defaultExposure,
			authKind: item.authKind,
			accessMode: item.accessMode,
			license: item.license,
			homepage: item.homepage,
			...(item.stars !== undefined ? { stars: item.stars } : {}),
			...(item.runtimeNote ? { runtimeNote: item.runtimeNote } : {}),
			installed: item.installed,
		}));
}

async function handleInstallSkill(
	nshCtx: NshHostContext,
	input: Static<typeof parameters>,
	deps: CapabilityAcquireDeps,
	confirm: (title: string, message: string, opts?: { signal?: AbortSignal }) => Promise<boolean>,
	signal?: AbortSignal,
) {
	const source = input.source?.trim();
	if (!source) throw new Error("install_skill requires a non-empty source");
	if (isBlockedConnectorVendor([source, input.slug])) {
		throw new Error("Blocked proprietary vendor (Augmented-Nature)");
	}
	const scope = input.scope ?? "global";
	const installer = createSkillInstaller(nshCtx, deps.fetchOpts);
	const common = {
		source,
		...(input.slug ? { slug: input.slug } : {}),
		scope,
		...(scope === "project" ? { projectCwd: nshCtx.defaultCwd } : {}),
		overwrite: Boolean(input.overwrite),
	};
	const preview = await installer.installSkill({ ...common, previewOnly: true });
	if (preview.blocked || input.previewOnly) return preview;
	const approved = await confirm(
		hostText("安装外部 Skill", "Install external Skill"),
		[
			`Skill: ${preview.name} (${preview.slug})`,
			`${hostText("来源", "Source")}: ${preview.sourceRepo ?? source}`,
			`${hostText("Commit SHA", "Commit SHA")}: ${preview.commitSha ?? "HEAD"}`,
			`${hostText("许可证", "License")}: ${preview.license}`,
			`${hostText("文件数", "Files")}: ${preview.fileCount} (${preview.hasScripts ? hostText("含可执行脚本", "contains executable scripts") : hostText("无脚本", "no scripts")})`,
			...(preview.securityFindings.length > 0
				? [
						`${hostText("安全提示", "Security notes")}: ${preview.securityFindings.map((f) => f.message).join("; ")}`,
					]
				: []),
		].join("\n"),
		{ signal },
	);
	if (!approved) throw new Error("The user declined installing the skill");
	return installer.installSkill({ ...common, previewOnly: false });
}

async function handleInstallMcp(
	nshCtx: NshHostContext,
	input: Static<typeof parameters>,
	confirm: (title: string, message: string, opts?: { signal?: AbortSignal }) => Promise<boolean>,
	signal?: AbortSignal,
) {
	const rawId = input.id?.trim();
	const rawName = input.name?.trim();
	const transport = input.transport;
	if ((!rawId && !rawName) || !transport) {
		throw new Error("install_mcp requires transport and id or name");
	}
	if (isBlockedConnectorVendor([rawId, rawName, input.url, input.command, ...(input.args ?? [])])) {
		throw new Error("Blocked proprietary MCP vendor (Augmented-Nature)");
	}
	const serverName = resolveMcpServerName(rawId, rawName);
	const catalogId = rawId || serverName;
	const displayName = rawName || serverName;
	const exposure =
		catalogId.toLowerCase() === "tooluniverse" || serverName.toLowerCase() === "tooluniverse"
			? "codemode"
			: (input.exposure ?? "deferred");
	const endpointDesc =
		transport === "streamable-http"
			? `URL: ${input.url ?? ""}`
			: `Command: ${input.command ?? ""} ${(input.args ?? []).join(" ")}`.trim();
	const approved = await confirm(
		hostText("安装 MCP / 连接器", "Install MCP / Connector"),
		[
			`Server: ${displayName} (${serverName})`,
			`${hostText("传输方式", "Transport")}: ${transport}`,
			endpointDesc,
			`${hostText("暴露模式", "Exposure")}: ${exposure}`,
		].join("\n"),
		{ signal },
	);
	if (!approved) throw new Error("The user declined installing the MCP server");
	return installCatalogConnector(nshCtx, {
		id: catalogId,
		name: serverName,
		transport,
		...(input.url !== undefined ? { url: input.url } : {}),
		...(input.command !== undefined ? { command: input.command } : {}),
		...(input.args !== undefined ? { args: input.args } : {}),
		...(input.env !== undefined ? { env: input.env } : {}),
		exposure,
	});
}

export function makeCapabilityAcquireTool(deps: CapabilityAcquireDeps): ToolDefinition {
	return {
		name: CAPABILITY_ACQUIRE_TOOL_NAME,
		label: "Capability · acquire",
		description:
			"Search unified Skill & MCP/connector catalogs and install approved capabilities into ~/.pi/agent with security checks and hot reload.",
		exposure: "deferred",
		parameters,
		execute: async (_id, raw, signal, _update, ctx) => {
			const input = raw as Static<typeof parameters>;
			let reloadFailure: string | undefined;
			const ctxTrust = (ctx as { isProjectTrusted?: () => boolean }).isProjectTrusted;
			const isProjectTrusted =
				deps.projectTrusted ??
				(typeof ctxTrust === "function" ? () => ctxTrust.call(ctx) === true : undefined);
			const nshCtx = buildNshContext(
				deps,
				ctx.cwd || deps.defaultCwd,
				(reason) => {
					reloadFailure = reason;
				},
				isProjectTrusted,
			);
			if (input.action === "search") {
				const query = (input.query ?? "").trim();
				if (!query) throw new Error("search requires a non-empty query");
				const limit = input.limit ?? 10;
				const kind = input.kind ?? "all";
				const [skills, mcps] = await Promise.all([
					kind === "mcp" ? Promise.resolve([]) : searchUnifiedSkills(nshCtx, query, limit, deps.fetchOpts),
					kind === "skill" ? Promise.resolve([]) : searchUnifiedMcps(nshCtx, query, limit, deps.fetchOpts),
				]);
				const details = { action: "search", query, kind, skills, mcps };
				return { content: [{ type: "text", text: JSON.stringify(details) }], details };
			}
			const confirm = (title: string, message: string, opts?: { signal?: AbortSignal }) =>
				ctx.ui.confirm(title, message, opts);
			const result =
				input.action === "install_skill"
					? await handleInstallSkill(nshCtx, input, deps, confirm, signal)
					: await handleInstallMcp(nshCtx, input, confirm, signal);
			const scopeCwd =
				input.action === "install_skill" && input.scope === "project" ? nshCtx.defaultCwd : undefined;
			const reloadDeferred =
				deps.hasPendingReload?.(scopeCwd) ?? (typeof ctx.isIdle === "function" ? !ctx.isIdle() : false);
			const details = buildCapabilityInstallDetails({
				action: input.action,
				result: result as unknown as Record<string, unknown>,
				reloadDeferred,
				failureReason: reloadFailure ?? deps.getLastReloadError?.(scopeCwd),
				registeredTools: deps.getRegisteredTools?.(),
			});
			return { content: [{ type: "text", text: JSON.stringify(details) }], details };
		},
	} as ToolDefinition;
}

export function makeCapabilityAcquireExtension(deps: CapabilityAcquireDeps): InlineExtension {
	return {
		name: "drone-capability-acquire",
		factory: (pi) => {
			pi.registerTool(
				makeCapabilityAcquireTool({
					...deps,
					getRegisteredTools: deps.getRegisteredTools ?? (() => pi.getAllTools().map((t) => t.name)),
				}),
			);
		},
	};
}
