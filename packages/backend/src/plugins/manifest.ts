import type {
	PluginAuthMethod,
	PluginCommandDto,
	PluginLocalizedText,
	PluginPreviewRiskDto,
	PluginProviderRequirementDto,
	PluginSecretDelivery,
	PluginSourceKind,
	PluginViewerKind,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { isBlockedEnvKey, isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { isExecutableScriptPath } from "../nsh-host/handlers/skills-security";
import { NshHostError } from "../nsh-host/types";
import { isIsolatedCredentialSkill } from "./managed-env-hint";
import { normalizeSuggestedPrompts } from "./science-prompts";
import { isHijackEnvKey } from "./secret-injector";
import { assertSafeTreeRelativePath, detectLicenseFromTree } from "./source-tree";

export type ManifestFormat = "antigravity" | "claude" | "drone_builtin";
export interface ManifestSkillEntry {
	readonly id: string;
	readonly name: string;
	readonly relativePath: string;
	readonly hasScripts: boolean;
	readonly license?: string;
}
export interface ManifestMcpEntry {
	readonly id: string;
	readonly transport: "stdio" | "streamable-http" | "https";
	readonly exposure: "deferred" | "codemode";
	readonly url?: string;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly provider?: string;
	readonly sourcePath: string;
}
export interface ManifestSidecarEntry {
	readonly id: PluginViewerKind;
	readonly name: string;
	readonly command: string;
	readonly args: readonly string[];
	readonly sandbox?: string;
	readonly uiPath?: string;
	readonly entrypoint?: string;
	readonly sourcePath: string;
}
export interface DronePluginManifest {
	readonly format: ManifestFormat;
	readonly sourceKind: PluginSourceKind;
	readonly sourceKey: string;
	readonly pluginKey: string;
	readonly name: string;
	readonly displayName: PluginLocalizedText;
	readonly category: PluginLocalizedText;
	readonly description: PluginLocalizedText;
	readonly version: string;
	readonly license: string;
	readonly logo?: string;
	readonly prompts: readonly PluginLocalizedText[];
	readonly commands: readonly PluginCommandDto[];
	readonly skills: readonly ManifestSkillEntry[];
	readonly providers: readonly PluginProviderRequirementDto[];
	readonly mcpServers: readonly ManifestMcpEntry[];
	readonly sidecars: readonly ManifestSidecarEntry[];
	readonly domains: readonly string[];
	readonly executableFiles: readonly string[];
	readonly writePermissions: readonly string[];
	readonly risks: readonly PluginPreviewRiskDto[];
	readonly subPackages?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}
export type ManifestTreeFile = { readonly relativePath: string; readonly content: Buffer };

const isRecord = (v: unknown): v is Record<string, unknown> =>
	Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const SIDECAR_VIEW_ALIASES: Readonly<Record<string, PluginViewerKind>> = {
	citations_viewer: "citations",
	citations_viewer_mcp: "citations",
	curated_dataset_viewer: "dataset",
	dataset_viewer: "dataset",
};
const VALID_DELIVERIES = new Set<string>(["bearer", "env", "header", "email_param"]);
const SAFE_AUTH_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

function parseJsonFile(files: Map<string, ManifestTreeFile>, path: string): Record<string, unknown> | null {
	const file = files.get(path);
	if (!file) return null;
	let parsed: unknown;
	try {
		parsed = safeJsonParse(file.content.toString("utf8"));
	} catch {
		throw new NshHostError("INVALID_MANIFEST", `Malformed JSON in ${path}`);
	}
	if (!isRecord(parsed)) throw new NshHostError("INVALID_MANIFEST", `Expected JSON object in ${path}`);
	return parsed;
}

function assertNoConflict(seen: Map<string, string>, kind: string, id: string, sourcePath: string): void {
	const key = id.trim().toLowerCase();
	if (!key || isPrototypeKey(key))
		throw new NshHostError("INVALID_MANIFEST", `Invalid ${kind} identifier "${id}" in ${sourcePath}`);
	const prev = seen.get(key);
	if (prev)
		throw new NshHostError(
			"COMPONENT_CONFLICT",
			`Duplicate ${kind} "${id}" conflicts between ${prev} and ${sourcePath}`,
		);
	seen.set(key, sourcePath);
}

function parseLocalized(raw: unknown, fallback: string): PluginLocalizedText {
	if (Array.isArray(raw) && typeof raw[0] === "string" && typeof raw[1] === "string") {
		return [raw[0].trim() || fallback, raw[1].trim() || fallback];
	}
	const text = str(raw) ?? fallback;
	return [text, text];
}

function parseHttpsUrl(raw: unknown): string | undefined {
	const trimmed = str(raw);
	if (!trimmed || !/^https:\/\//iu.test(trimmed) || !URL.canParse(trimmed)) return undefined;
	const u = new URL(trimmed);
	return u.protocol === "https:" && !u.username && !u.password ? trimmed : undefined;
}

function parseAuthProviders(authObj: Record<string, unknown> | null): PluginProviderRequirementDto[] {
	if (!authObj) return [];
	const table = isRecord(authObj.providers) ? authObj.providers : authObj;
	const out: PluginProviderRequirementDto[] = [];
	for (const [provider, cfg] of Object.entries(table)) {
		if (isPrototypeKey(provider) || isPrototypeKey(provider.toLowerCase()) || !isRecord(cfg)) continue;
		const domains = Array.isArray(cfg.domains) ? cfg.domains.filter((d): d is string => Boolean(str(d))) : [];
		const envSrc = cfg.envKeys ?? cfg.env;
		const rawKeys = Array.isArray(envSrc)
			? envSrc.filter((k): k is string => typeof k === "string")
			: isRecord(envSrc)
				? Object.entries(envSrc).flatMap(([k, v]) => (typeof v === "string" ? [k] : []))
				: [];
		const envKeys = rawKeys
			.map((k) => k.trim())
			.filter(
				(k) =>
					SAFE_AUTH_ENV_KEY_RE.test(k) &&
					!isPrototypeKey(k.toLowerCase()) &&
					!isBlockedEnvKey(k) &&
					!isHijackEnvKey(k),
			);
		const rawM = String(cfg.method ?? cfg.type ?? "api_key").toLowerCase();
		const method: PluginAuthMethod = rawM === "oauth" ? "oauth" : rawM === "email" ? "email" : "api_key";
		const rawDel = str(cfg.delivery)?.toLowerCase();
		const defDel: PluginSecretDelivery =
			method === "oauth" ? "bearer" : method === "email" ? "email_param" : "env";
		const delivery = rawDel && VALID_DELIVERIES.has(rawDel) ? (rawDel as PluginSecretDelivery) : defDel;
		const keyGuideUrl = parseHttpsUrl(cfg.keyGuideUrl ?? cfg.setupUrl);
		const note =
			str(cfg.privacyNote) ??
			([str(cfg.description), str(cfg.setupInstructions)].filter(Boolean).join(" ") || undefined);
		out.push({
			provider,
			domains,
			method,
			delivery,
			envKeys,
			required: cfg.required === true || cfg.optional === false,
			...(keyGuideUrl ? { keyGuideUrl } : {}),
			...(note ? { privacyNote: note } : {}),
		});
	}
	return out;
}

function collectMcpEntries(
	files: Map<string, ManifestTreeFile>,
	paths: readonly string[],
	seenMcp: Map<string, string>,
	domains: Set<string>,
): ManifestMcpEntry[] {
	const out: ManifestMcpEntry[] = [];
	for (const path of paths) {
		const doc = parseJsonFile(files, path);
		if (!doc) continue;
		const table = isRecord(doc.mcpServers) ? doc.mcpServers : doc;
		for (const [id, cfg] of Object.entries(table)) {
			if (!isRecord(cfg)) continue;
			assertNoConflict(seenMcp, "mcpServer", id, path);
			const url = str(cfg.url);
			if (url && URL.canParse(url)) domains.add(new URL(url).hostname.toLowerCase());
			out.push({
				id,
				transport: url ? "streamable-http" : "stdio",
				exposure: cfg.exposure === "codemode" ? "codemode" : "deferred",
				...(url ? { url } : {}),
				...(typeof cfg.command === "string" ? { command: cfg.command } : {}),
				...(Array.isArray(cfg.args) ? { args: cfg.args.map(String) } : {}),
				...(typeof cfg.provider === "string" ? { provider: cfg.provider } : {}),
				sourcePath: path,
			});
		}
	}
	return out;
}

function collectSidecars(
	files: Map<string, ManifestTreeFile>,
	seenViews: Map<string, string>,
	risks: PluginPreviewRiskDto[],
): ManifestSidecarEntry[] {
	const out: ManifestSidecarEntry[] = [];
	for (const [path] of files) {
		if (!/^sidecars\/[^/]+\/sidecar\.json$/u.test(path)) continue;
		const doc = parseJsonFile(files, path);
		if (!doc) continue;
		const sidecarId = path.split("/")[1] ?? "sidecar";
		const uiConfig = isRecord(doc.ui_config) ? doc.ui_config : null;
		const views = Array.isArray(uiConfig?.views) ? uiConfig.views : [{ id: sidecarId, name: sidecarId }];
		const command = typeof doc.command === "string" ? doc.command : "";
		const args = Array.isArray(doc.args) ? doc.args.map(String) : [];
		const sandbox = typeof doc.sandbox === "string" ? doc.sandbox : undefined;
		if (sandbox && sandbox !== "none" && sandbox !== "process") {
			const msg = `Sidecar requests sandbox="${sandbox}"; host must verify enforcement before launch.`;
			risks.push({ severity: "warn", code: "SANDBOX_REQUIREMENT", path, message: msg });
		}
		for (const v of views) {
			const vRec = isRecord(v) ? v : {};
			const rawId = String(vRec.id ?? sidecarId).trim();
			const id = SIDECAR_VIEW_ALIASES[rawId.toLowerCase()] ?? rawId;
			assertNoConflict(seenViews, "view", id, path);
			const name = str(vRec.name ?? vRec.title ?? uiConfig?.display_name ?? doc.display_name) ?? id;
			const rawUiPath = str(vRec.path);
			const uiPath = rawUiPath?.startsWith("/") && !rawUiPath.includes("..") ? rawUiPath : undefined;
			const entrypoint = str(vRec.entrypoint);
			const opt = {
				...(sandbox ? { sandbox } : {}),
				...(uiPath ? { uiPath } : {}),
				...(entrypoint ? { entrypoint } : {}),
			};
			out.push({ id, name, command, args, ...opt, sourcePath: path });
		}
	}
	return out;
}

function parseSkillLicensesMd(files: Map<string, ManifestTreeFile>): Map<string, string> {
	const map = new Map<string, string>();
	const doc = files.get("SKILL_LICENSES.md");
	if (!doc) return map;
	for (const line of doc.content.toString("utf8").split(/\r?\n/u)) {
		const sep = line.indexOf("|");
		if (sep <= 0) continue;
		const key = line.slice(0, sep).trim().toLowerCase().replaceAll("-", "_");
		const val = line.slice(sep + 1).trim();
		if (key && key !== "skill" && !/^-+$/u.test(key) && val) map.set(key, val);
	}
	return map;
}

function collectSkills(
	files: Map<string, ManifestTreeFile>,
	seenSkills: Map<string, string>,
	executableFiles: string[],
	risks: PluginPreviewRiskDto[],
): ManifestSkillEntry[] {
	const skillLicenses = parseSkillLicensesMd(files);
	const dirs = new Map<string, { path: string; hasScripts: boolean }>();
	for (const [path] of files) {
		if (isExecutableScriptPath(path)) {
			executableFiles.push(path);
			risks.push({
				severity: "warn",
				code: "EXECUTABLE_SCRIPT",
				path,
				message: `Contains executable script ${path}; requires explicit user review.`,
			});
		}
		const m = /^skills\/([^/]+)\/(.+)$/u.exec(path);
		if (!m) continue;
		const slug = m[1] ?? "";
		const cur = dirs.get(slug) ?? { path: `skills/${slug}/SKILL.md`, hasScripts: false };
		if (isExecutableScriptPath(m[2] ?? "")) cur.hasScripts = true;
		dirs.set(slug, cur);
	}
	const out: ManifestSkillEntry[] = [];
	for (const [slug, info] of dirs) {
		if (!files.has(`skills/${slug}/SKILL.md`)) continue;
		if (isIsolatedCredentialSkill(slug)) {
			risks.push({
				severity: "info",
				code: "CREDENTIAL_SKILL_ISOLATED",
				path: info.path,
				message: `Skill "${slug}" is isolated and replaced by Drone host-managed credentials (no ~/.env writes).`,
			});
			continue;
		}
		assertNoConflict(seenSkills, "skill", slug, info.path);
		const license = skillLicenses.get(slug.toLowerCase().replaceAll("-", "_"));
		out.push({
			id: slug,
			name: slug,
			relativePath: `skills/${slug}`,
			hasScripts: info.hasScripts,
			...(license ? { license } : {}),
		});
	}
	return out;
}

function collectCommands(
	primary: Record<string, unknown> | null,
	format: ManifestFormat,
): PluginCommandDto[] {
	const commands: PluginCommandDto[] = [];
	const seen = new Map<string, string>();
	const src = format === "antigravity" ? "plugin.json" : ".claude-plugin/plugin.json";
	for (const c of Array.isArray(primary?.commands) ? primary.commands : []) {
		if (!isRecord(c)) continue;
		const name = str(c.name);
		if (!name) continue;
		assertNoConflict(seen, "command", name, src);
		commands.push({ name, task: parseLocalized(c.task ?? c.description, name) });
	}
	return commands;
}

export function parsePluginManifestFromTree(input: {
	readonly sourceKind: PluginSourceKind;
	readonly sourceKey: string;
	readonly files: readonly ManifestTreeFile[];
	readonly subPackage?: string;
}): DronePluginManifest {
	const fileMap = new Map(input.files.map((f) => [f.relativePath, f]));
	const rootPlugins = parseJsonFile(fileMap, "plugins.json");
	const claudeMarket = parseJsonFile(fileMap, ".claude-plugin/marketplace.json");
	const subPackages = (Array.isArray(rootPlugins?.plugins) ? rootPlugins.plugins : [])
		.filter(isRecord)
		.map((r) => ({ id: String(r.id ?? r.name ?? ""), name: String(r.displayName ?? r.name ?? r.id ?? "") }))
		.filter((p) => p.id.length > 0);
	const agyPlugin = parseJsonFile(fileMap, "plugin.json");
	const claudePlugin = parseJsonFile(fileMap, ".claude-plugin/plugin.json");
	const format: ManifestFormat = agyPlugin || rootPlugins ? "antigravity" : "claude";
	const primary = agyPlugin ?? claudePlugin ?? claudeMarket ?? rootPlugins;
	if (!primary && !fileMap.has(".mcp.json") && !fileMap.has("mcp_config.json")) {
		throw new NshHostError("INVALID_MANIFEST", "No recognized plugin manifest found");
	}
	const rawName = str(primary?.name ?? input.subPackage) ?? "unnamed-plugin";
	if (isPrototypeKey(rawName.toLowerCase())) {
		throw new NshHostError("INVALID_MANIFEST", `Invalid plugin name "${rawName}"`);
	}
	const displayName = parseLocalized(primary?.displayName ?? rawName, rawName);
	const risks: PluginPreviewRiskDto[] = [];
	const executableFiles: string[] = [];
	const domains = new Set<string>();
	const providers = parseAuthProviders(parseJsonFile(fileMap, "auth.json"));
	for (const p of providers) for (const d of p.domains) domains.add(d.toLowerCase());
	const mcpServers = collectMcpEntries(fileMap, ["mcp_config.json", ".mcp.json"], new Map(), domains);
	const sidecars = collectSidecars(fileMap, new Map(), risks);
	const skills = collectSkills(fileMap, new Map(), executableFiles, risks);
	const rawPrompts = Array.isArray(primary?.suggestedPrompts)
		? (primary.suggestedPrompts as (string | PluginLocalizedText)[])
		: [];
	const { prompts, warnings } = normalizeSuggestedPrompts(rawPrompts, displayName);
	for (const message of warnings) risks.push({ severity: "warn", code: "PROMPT_SANITIZED", message });
	const rawLogo = str(primary?.logo) ?? (fileMap.has("logo.svg") ? "logo.svg" : undefined);
	const logo = rawLogo ? trySafeLogo(rawLogo) : undefined;
	return {
		format,
		sourceKind: input.sourceKind,
		sourceKey: input.sourceKey,
		pluginKey: `${input.sourceKey}#${rawName}`,
		name: rawName,
		displayName,
		category: parseLocalized(primary?.category, "科研插件"),
		description: parseLocalized(primary?.description, rawName),
		version: String(primary?.version ?? "0.1.0"),
		license: str(primary?.license) ?? detectLicenseFromTree(fileMap) ?? "UNSPECIFIED",
		...(logo ? { logo } : {}),
		prompts,
		commands: collectCommands(primary, format),
		skills,
		providers,
		mcpServers,
		sidecars,
		domains: [...domains].sort(),
		executableFiles: executableFiles.sort(),
		writePermissions: Array.isArray(primary?.writePermissions) ? primary.writePermissions.map(String) : [],
		risks,
		...(subPackages.length > 0 ? { subPackages } : {}),
	};
}

function trySafeLogo(raw: string): string | undefined {
	try {
		return assertSafeTreeRelativePath(raw);
	} catch {
		return undefined;
	}
}
