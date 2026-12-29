import { redactSecrets } from "@gyoungwe/drone-contracts";
import type { McpReloadReceipt } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { PermissionConfirm } from "@gyoungwe/drone-contracts/permissions";
import { auditBioContextStdioConfig } from "../nsh-host/handlers/biocontext-stdio-audit";
import {
	browseConnectorCatalog,
	installCatalogConnector,
	resolveMcpServerName,
} from "../nsh-host/handlers/connectors-catalog";
import { isBlockedConnectorVendor } from "../nsh-host/handlers/connectors-registry-parsers";
import { validateHttpsUrl } from "../nsh-host/handlers/mcp-validation";
import { createSkillCatalogBrowser } from "../nsh-host/handlers/skills-catalog";
import { PRESET_SKILL_CATALOG_SOURCES } from "../nsh-host/handlers/skills-catalog-data";
import type { SafeFetchOptions } from "../nsh-host/handlers/skills-fetch";
import { createSkillInstaller } from "../nsh-host/handlers/skills-install";
import { parseOwnerRepo } from "../nsh-host/handlers/skills-repo-update";
import type { ConnectorCatalogItem, NshHostContext, RemoteSkillCatalogItem } from "../nsh-host/types";
import type { GrantService } from "../plugins/grant-service";
import { isIsolatedCredentialSkill } from "../plugins/managed-env-hint";
import {
	type CatalogInspectKind,
	createResourceProposalSessionState,
	executeResourceProposal,
	inspectResourceCatalog,
	type ResourceProposalSessionState,
} from "../plugins/resource-proposal-engine";
import type { ScienceArchiveFetcher, ScienceSkillFetcher } from "../plugins/science-fetch";
import type { EventBus } from "./host-events";

export const CAPABILITY_ACQUIRE_CHANNEL = "drone:capability-acquire/v1" as const;

const SKILL_SOURCES = [
	"k-dense-scientific",
	"deepmind-science-skills",
	"gptomics-bioskills",
	"nvidia-bionemo",
	"posit-skills",
	"ai-research-skills",
	"k-dense-writer",
	"skills-sh",
] as const;
const MCP_SOURCES = ["curated-research", "biocontext-registry", "github-mcp-registry"] as const;
const GITHUB_REPO_RE = /^https:\/\/github\.com\/([^/]+\/[^/?#]+)/iu;
const VALID_ACTIONS = new Set([
	"inspect_catalog",
	"propose",
	"search",
	"preview_skill",
	"install_skill",
	"install_mcp",
]);
const VALID_INSPECT_KINDS = new Set<CatalogInspectKind>(["pack", "skill", "mcp", "update", "redundancy"]);

export interface CapabilityAcquireBridgeDeps {
	readonly agentDir: string;
	readonly defaultCwd: string;
	readonly projectTrusted?: (cwd: string) => boolean;
	readonly confirm?: PermissionConfirm;
	readonly reloadResourceLoader?: () => Promise<void>;
	readonly getLoadedSkills?: () => readonly string[];
	readonly getRegisteredTools?: () => readonly string[];
	readonly reloadMcpSessions?: (cwd?: string) => Promise<McpReloadReceipt | undefined>;
	readonly hasPendingReload?: (cwd?: string) => boolean;
	readonly getLastReloadError?: (cwd?: string) => string | undefined;
	readonly fetchOpts?: SafeFetchOptions;
	readonly grantService?: GrantService;
	readonly sciencePackFetcher?: ScienceSkillFetcher;
	readonly scienceArchiveFetcher?: ScienceArchiveFetcher;
	readonly localAgPluginsDir?: string;
	readonly onRegisterTurnReset?: (reset: () => void) => () => void;
}

export interface CapabilityAcquireSessionInfo {
	readonly cwd: string;
	readonly projectTrusted: boolean;
}

interface HostResponse {
	readonly ok: boolean;
	readonly data?: Record<string, unknown>;
	readonly reloadDeferred?: boolean;
	readonly failureReason?: string;
	readonly error?: string;
}

const sanitizeError = (error: unknown): string =>
	redactSecrets(error instanceof Error ? error.message : String(error), undefined, "[redacted]", {
		highEntropy: false,
	}).slice(0, 240);

const str = (v: unknown): string | undefined => (typeof v === "string" ? v.trim() || undefined : undefined);

const TRUSTED_SKILL_REPOS = new Set(PRESET_SKILL_CATALOG_SOURCES.map((s) => s.repo.toLowerCase()));

function validateWhitelistedSkillSource(source: string, slug?: string): string | null {
	const atIdx = source.indexOf("@");
	const repoPart = (atIdx > 0 ? source.slice(0, atIdx) : source).replace(/\/(?:tree|blob)\/.*$/iu, "");
	const embeddedSlug = atIdx > 0 ? source.slice(atIdx + 1).trim() : undefined;
	if (isIsolatedCredentialSkill(slug ?? "") || isIsolatedCredentialSkill(embeddedSlug ?? "")) {
		return "Isolated credentials skill cannot be installed via capability_acquire";
	}
	const parsed = parseOwnerRepo(repoPart);
	if (!parsed || !TRUSTED_SKILL_REPOS.has(parsed.normalized.toLowerCase())) {
		return `Skill source "${source}" is not in the trusted catalog whitelist`;
	}
	return null;
}

function buildNshContext(
	deps: CapabilityAcquireBridgeDeps,
	session: CapabilityAcquireSessionInfo,
	onReloadOutcome: (receipt?: McpReloadReceipt, err?: string) => void,
): NshHostContext {
	const targetCwd = session.cwd || deps.defaultCwd;
	// Fail-closed: trust decision always comes from host-side callback or session, never from payload.
	const isTrusted = deps.projectTrusted
		? (dir: string) => deps.projectTrusted?.(dir) === true
		: () => session.projectTrusted === true;
	const reloadMcpSessions = deps.reloadMcpSessions;
	return {
		backend: {
			...(reloadMcpSessions
				? {
						sessions: {
							reloadMcpSessions: async (scopeCwd?: string) => {
								try {
									const res = await reloadMcpSessions(scopeCwd);
									if (res) onReloadOutcome(res, undefined);
									return res;
								} catch (err) {
									const msg = sanitizeError(err);
									onReloadOutcome(undefined, msg);
									return { reloaded: 0, deferred: 0, failed: [{ sessionId: "host", error: msg }] };
								}
							},
						} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
					}
				: {}),
			projectTrust: {
				read: (dir: string) => ({ trusted: isTrusted(dir) }),
			} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>,
		},
		agentDir: deps.agentDir,
		defaultCwd: targetCwd,
		workspaceRoots: new Set([targetCwd]),
		emitEvent: () => undefined,
	};
}

async function searchSkills(ctx: NshHostContext, query: string, limit: number, fetchOpts?: SafeFetchOptions) {
	const browse = createSkillCatalogBrowser(ctx, fetchOpts);
	const settled = await Promise.allSettled(SKILL_SOURCES.map((source) => browse({ source, query })));
	const deduped = new Map<string, RemoteSkillCatalogItem>();
	for (const res of settled) {
		if (res.status !== "fulfilled") continue;
		for (const item of res.value.items) {
			if (isBlockedConnectorVendor([item.sourceRepo, item.slug, item.homepageUrl])) continue;
			const key = `${item.sourceRepo.toLowerCase()}/${item.slug.toLowerCase()}`;
			const existing = deduped.get(key);
			if (!existing || (!existing.installed && item.installed)) deduped.set(key, item);
		}
	}
	return [...deduped.values()]
		.sort((a, b) => Number(b.installed) - Number(a.installed) || (b.installs ?? 0) - (a.installs ?? 0))
		.slice(0, limit)
		.map((item) => ({ kind: "skill" as const, ...item }));
}

async function searchMcps(ctx: NshHostContext, query: string, limit: number, fetchOpts?: SafeFetchOptions) {
	const settled = await Promise.allSettled(
		MCP_SOURCES.map((source) => browseConnectorCatalog(ctx, { source, query }, fetchOpts)),
	);
	const deduped = new Map<string, ConnectorCatalogItem>();
	const merge = (items: readonly ConnectorCatalogItem[]) => {
		for (const item of items) {
			if (isBlockedConnectorVendor([item.id, item.name, item.homepage, item.url])) continue;
			const m = GITHUB_REPO_RE.exec(item.homepage);
			const key = m?.[1] ? `gh:${m[1].replace(/\.git$/iu, "").toLowerCase()}` : `id:${item.id.toLowerCase()}`;
			const existing = deduped.get(key);
			if (!existing || (!existing.installed && item.installed)) deduped.set(key, item);
		}
	};
	for (const res of settled) if (res.status === "fulfilled") merge(res.value.items);
	if (deduped.size < limit) {
		const fb = await browseConnectorCatalog(ctx, { source: "official-mcp-registry", query }, fetchOpts).catch(
			() => undefined,
		);
		if (fb) merge(fb.items);
	}
	return [...deduped.values()]
		.sort((a, b) => Number(b.installed) - Number(a.installed) || (b.stars ?? 0) - (a.stars ?? 0))
		.slice(0, limit)
		.map((item) => ({ kind: "mcp" as const, ...item }));
}

function installReply(
	data: unknown,
	deps: CapabilityAcquireBridgeDeps,
	scopeCwd: string | undefined,
	reloadState: { receipt?: McpReloadReceipt; error?: string },
): HostResponse {
	const receiptErr =
		reloadState.receipt?.failed.map((f) => `${f.sessionId}: ${f.error}`).join("; ") || undefined;
	const failureReason = reloadState.error ?? receiptErr ?? deps.getLastReloadError?.(scopeCwd);
	const deferred =
		reloadState.receipt !== undefined ? reloadState.receipt.deferred > 0 : deps.hasPendingReload?.(scopeCwd);
	return {
		ok: true,
		data: data as Record<string, unknown>,
		...(deferred !== undefined ? { reloadDeferred: deferred } : {}),
		...(failureReason ? { failureReason } : {}),
	};
}

async function executeInstallMcp(
	nshCtx: NshHostContext,
	input: Record<string, unknown>,
	deps: CapabilityAcquireBridgeDeps,
	reloadState: { receipt?: McpReloadReceipt; error?: string },
	signal?: AbortSignal,
): Promise<HostResponse> {
	if (signal?.aborted) return { ok: false, error: "Operation cancelled" };
	const [rawId, rawName] = [str(input.id), str(input.name)];
	const transport =
		input.transport === "streamable-http" || input.transport === "stdio" ? input.transport : undefined;
	if ((!rawId && !rawName) || !transport)
		return { ok: false, error: "install_mcp requires transport and id or name" };
	const args = Array.isArray(input.args)
		? input.args.filter((a): a is string => typeof a === "string")
		: undefined;
	const [url, command] = [typeof input.url === "string" ? input.url : undefined, str(input.command)];
	if (isBlockedConnectorVendor([rawId, rawName, url, command, ...(args ?? [])]))
		return { ok: false, error: "Blocked proprietary MCP vendor (Augmented-Nature)" };
	if (transport === "streamable-http") {
		if (!url) return { ok: false, error: "install_mcp streamable-http requires a valid HTTPS url" };
		validateHttpsUrl(url, { allowLoopback: false });
	} else {
		const audited = auditBioContextStdioConfig(command ?? "", args ?? []);
		if (!audited.ok) return { ok: false, error: `Untrusted MCP stdio command: ${audited.reason}` };
	}
	const serverName = resolveMcpServerName(rawId, rawName);
	const catalogId = rawId || serverName;
	const isTu = catalogId.toLowerCase() === "tooluniverse" || serverName.toLowerCase() === "tooluniverse";
	const env =
		input.env && typeof input.env === "object" && !Array.isArray(input.env)
			? (input.env as Record<string, string>)
			: undefined;
	const result = await installCatalogConnector(nshCtx, {
		id: catalogId,
		name: serverName,
		transport,
		...(url !== undefined ? { url } : {}),
		...(command !== undefined ? { command } : {}),
		...(args !== undefined ? { args } : {}),
		...(env !== undefined ? { env } : {}),
		exposure: isTu || input.exposure === "codemode" ? "codemode" : "deferred",
	});
	return installReply(result, deps, undefined, reloadState);
}

function executeInspectCatalog(
	nshCtx: NshHostContext,
	input: Record<string, unknown>,
	deps: CapabilityAcquireBridgeDeps,
	session: CapabilityAcquireSessionInfo,
): HostResponse {
	const kinds = Array.isArray(input.kinds)
		? input.kinds.filter(
				(k): k is CatalogInspectKind =>
					typeof k === "string" && VALID_INSPECT_KINDS.has(k as CatalogInspectKind),
			)
		: undefined;
	const limit = typeof input.limit === "number" ? Math.min(25, Math.max(1, Math.trunc(input.limit))) : 10;
	const isTrusted = deps.projectTrusted
		? deps.projectTrusted(nshCtx.defaultCwd) === true
		: session.projectTrusted === true;
	const data = inspectResourceCatalog(deps.agentDir, nshCtx.defaultCwd, {
		query: str(input.query),
		domain: str(input.domain),
		...(kinds?.length ? { kinds } : {}),
		limit,
		projectTrusted: isTrusted,
	});
	return { ok: true, data };
}

async function executePropose(
	nshCtx: NshHostContext,
	input: Record<string, unknown>,
	deps: CapabilityAcquireBridgeDeps,
	session: CapabilityAcquireSessionInfo,
	proposalState: ResourceProposalSessionState,
	signal?: AbortSignal,
): Promise<HostResponse> {
	const isTrusted = deps.projectTrusted
		? deps.projectTrusted(nshCtx.defaultCwd) === true
		: session.projectTrusted === true;
	const data = await executeResourceProposal(
		input,
		{
			agentDir: deps.agentDir,
			cwd: nshCtx.defaultCwd,
			projectTrusted: isTrusted,
			nshCtx,
			confirm: deps.confirm,
			...(signal ? { signal } : {}),
			reloadResourceLoader: deps.reloadResourceLoader,
			reloadMcpSessions: deps.reloadMcpSessions,
			getLoadedSkills: deps.getLoadedSkills,
			getRegisteredTools: deps.getRegisteredTools,
			fetchOpts: deps.fetchOpts,
			grantService: deps.grantService,
			sciencePackFetcher: deps.sciencePackFetcher,
			scienceArchiveFetcher: deps.scienceArchiveFetcher,
			localAgPluginsDir: deps.localAgPluginsDir,
		},
		proposalState,
	);
	return { ok: true, data };
}

async function executeAction(
	action: string,
	input: Record<string, unknown>,
	deps: CapabilityAcquireBridgeDeps,
	session: CapabilityAcquireSessionInfo,
	proposalState: ResourceProposalSessionState,
	signal?: AbortSignal,
): Promise<HostResponse> {
	const reloadState: { receipt?: McpReloadReceipt; error?: string } = {};
	const nshCtx = buildNshContext(deps, session, (receipt, err) => {
		if (receipt) reloadState.receipt = receipt;
		if (err) reloadState.error = err;
	});
	if (action === "inspect_catalog") return executeInspectCatalog(nshCtx, input, deps, session);
	if (action === "propose") return executePropose(nshCtx, input, deps, session, proposalState, signal);
	if (action === "search") {
		const query = str(input.query) ?? "";
		if (!query) return { ok: false, error: "search requires a non-empty query" };
		const kind = input.kind === "skill" || input.kind === "mcp" ? input.kind : "all";
		const limit = typeof input.limit === "number" ? Math.min(25, Math.max(1, Math.trunc(input.limit))) : 10;
		const [skills, mcps] = await Promise.all([
			kind === "mcp" ? [] : searchSkills(nshCtx, query, limit, deps.fetchOpts),
			kind === "skill" ? [] : searchMcps(nshCtx, query, limit, deps.fetchOpts),
		]);
		return { ok: true, data: { action: "search", query, kind, skills, mcps } };
	}
	if (action === "preview_skill" || action === "install_skill") {
		if (signal?.aborted) return { ok: false, error: "Operation cancelled" };
		const [source, slug] = [str(input.source) ?? "", str(input.slug)];
		if (!source) return { ok: false, error: "install_skill requires a non-empty source" };
		if (isBlockedConnectorVendor([source, slug])) {
			return { ok: false, error: "Blocked proprietary vendor (Augmented-Nature)" };
		}
		const whitelistErr = validateWhitelistedSkillSource(source, slug);
		if (whitelistErr) return { ok: false, error: whitelistErr };
		const scope = input.scope === "project" ? ("project" as const) : ("global" as const);
		const result = await createSkillInstaller(nshCtx, deps.fetchOpts).installSkill({
			source,
			...(slug ? { slug } : {}),
			scope,
			...(scope === "project" ? { projectCwd: nshCtx.defaultCwd } : {}),
			overwrite: Boolean(input.overwrite),
			previewOnly: action === "preview_skill",
		});
		return installReply(result, deps, scope === "project" ? nshCtx.defaultCwd : undefined, reloadState);
	}
	return executeInstallMcp(nshCtx, input, deps, reloadState, signal);
}

/** Attaches the host-side `drone:capability-acquire/v1` event bridge to a session bus. */
export function attachCapabilityAcquireBridge(
	bus: EventBus,
	session: CapabilityAcquireSessionInfo,
	deps: CapabilityAcquireBridgeDeps,
): () => void {
	const proposalState = createResourceProposalSessionState();
	const unsubTurnReset = deps.onRegisterTurnReset?.(() => proposalState.resetTurn());
	const offBus = bus.on(CAPABILITY_ACQUIRE_CHANNEL, (raw) => {
		const p = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
		if (p?.v !== 1 || typeof p.claim !== "function") return;
		if (typeof p.action !== "string" || !VALID_ACTIONS.has(p.action)) return;
		const reply = (p.claim as () => (res: HostResponse) => void)();
		const input =
			p.input && typeof p.input === "object" && !Array.isArray(p.input)
				? (p.input as Record<string, unknown>)
				: {};
		const signal = p.signal instanceof AbortSignal ? p.signal : undefined;
		void executeAction(p.action, input, deps, session, proposalState, signal)
			.then(reply)
			.catch((error) => reply({ ok: false, error: sanitizeError(error) }));
	});
	return () => {
		offBus();
		unsubTurnReset?.();
	};
}
