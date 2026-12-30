import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { PluginScope } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { CachedBioContextItem } from "../nsh-host/handlers/biocontext-classifier";
import { auditBioContextStdioConfig } from "../nsh-host/handlers/biocontext-stdio-audit";
import { isBlockedConnectorVendor } from "../nsh-host/handlers/connectors-registry-parsers";
import { validateHttpsUrl } from "../nsh-host/handlers/mcp-validation";
import { isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { NshHostError } from "../nsh-host/types";
import { isIgnoredInternalAgPlugin } from "./local-ag-discovery";
import type { InstalledPluginRecord } from "./registry";
import { BUNDLED_SCIENCE_ARCHIVE_SHA256 } from "./science-bundled-source";
import type { SciencePackDefinition } from "./science-packs";
import { detectSpdxLicenseFromText } from "./source-tree";

/** Cryptographically bound snapshot verified between proposal preview/approval and atomic commit. */
export interface ResourceApprovalBinding {
	readonly scope: PluginScope;
	readonly projectCwd?: string;
	readonly installId?: string;
	readonly version?: string;
	readonly revision?: string;
	readonly effectiveConfigDigest: string;
}

export interface LocalAgSyncTarget {
	readonly pluginId: string;
	readonly displayName: string;
	readonly version: string;
	readonly license: string;
	readonly dirPath: string;
	readonly skillCount: number;
	readonly mcpCount: number;
	readonly effectiveConfigDigest: string;
}

function canonicalizeValue(value: unknown, depth = 0): unknown {
	if (depth > 8 || value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item, depth + 1));
	const out: Record<string, unknown> = {};
	for (const k of Object.keys(value as Record<string, unknown>).sort()) {
		if (isPrototypeKey(k.toLowerCase())) continue;
		out[k] = canonicalizeValue((value as Record<string, unknown>)[k], depth + 1);
	}
	return out;
}

const sha256Json = (payload: unknown): string =>
	createHash("sha256")
		.update(JSON.stringify(canonicalizeValue(payload)))
		.digest("hex")
		.slice(0, 32);

const realNative = (p: string): string | null => {
	try {
		return (realpathSync.native ?? realpathSync)(p);
	} catch {
		return null;
	}
};

const isSamePath = (a: string, b: string): boolean =>
	process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Picks the exact installed plugin record matching current project scope first, then global. */
export function selectInstalledPackRecord(
	plugins: readonly InstalledPluginRecord[],
	pluginKey: string,
	cwd: string,
	projectTrusted: boolean,
): InstalledPluginRecord | undefined {
	const matching = plugins.filter((p) => p.pluginKey === pluginKey);
	if (matching.length === 0) return undefined;
	if (projectTrusted) {
		const proj = matching.find(
			(p) => p.scope === "project" && p.projectCwd && isSamePath(resolve(p.projectCwd), resolve(cwd)),
		);
		if (proj) return proj;
	}
	return matching.find((p) => p.scope === "global");
}

export function buildPackApprovalBinding(
	pack: SciencePackDefinition,
	installed: InstalledPluginRecord | undefined,
	cwd: string,
): ResourceApprovalBinding {
	if (installed) {
		const digest = sha256Json({
			kind: "pack_existing",
			installId: installed.installId,
			pluginKey: installed.pluginKey,
			scope: installed.scope,
			projectCwd: installed.projectCwd ?? null,
			enabled: installed.enabled,
			disabledProjects: [...installed.disabledProjects].sort(),
			version: installed.manifest.version,
			revision: installed.activeRevision,
			skills: installed.manifest.skills.map((s) => s.id).sort(),
			mcps: installed.manifest.mcpServers.map((m) => m.id).sort(),
		});
		return {
			scope: installed.scope,
			...(installed.projectCwd ? { projectCwd: installed.projectCwd } : {}),
			installId: installed.installId,
			version: installed.manifest.version,
			revision: installed.activeRevision,
			effectiveConfigDigest: digest,
		};
	}
	return {
		scope: "global",
		projectCwd: cwd,
		version: pack.version,
		effectiveConfigDigest: sha256Json({
			kind: "pack_install",
			packId: pack.packId,
			version: pack.version,
			bundleSha256: BUNDLED_SCIENCE_ARCHIVE_SHA256,
			skills: [...pack.skills].sort(),
			mcps: pack.mcpServers.map((m) => ({ id: m.id, url: m.url ?? null, cmd: m.command ?? null })),
		}),
	};
}

/** Validates an existing local MCP entry has a legitimate transport (refuses bare `{ enabled: true }`) and returns its digest. */
export function computeVerifiedMcpConfigDigest(
	serverName: string,
	scope: PluginScope,
	rawConfig: Record<string, unknown>,
	projectCwd?: string,
): { readonly ok: true; readonly digest: string } | { readonly ok: false; readonly reason: string } {
	const url = typeof rawConfig.url === "string" ? rawConfig.url.trim() : "";
	const command = typeof rawConfig.command === "string" ? rawConfig.command.trim() : "";
	const args = Array.isArray(rawConfig.args)
		? rawConfig.args.filter((a): a is string => typeof a === "string")
		: [];
	if (!url && !command) {
		return { ok: false, reason: `MCP "${serverName}" has no valid transport configuration` };
	}
	if (isBlockedConnectorVendor([serverName, url, command, ...args])) {
		return { ok: false, reason: `MCP "${serverName}" belongs to a blocked vendor` };
	}
	if (url) {
		try {
			validateHttpsUrl(url, { allowLoopback: false });
		} catch (err) {
			return {
				ok: false,
				reason: `MCP "${serverName}" has invalid URL: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	} else if (!auditBioContextStdioConfig(command, args).ok) {
		return { ok: false, reason: `MCP "${serverName}" stdio command failed security audit` };
	}
	const exposure = typeof rawConfig.exposure === "string" ? rawConfig.exposure : "deferred";
	const extraFields: Record<string, unknown> = {};
	for (const k of Object.keys(rawConfig).sort()) {
		if (k === "enabled" || isPrototypeKey(k.toLowerCase())) continue;
		extraFields[k] = rawConfig[k];
	}
	const digest = sha256Json({
		kind: "mcp_config",
		serverName,
		scope,
		projectCwd: scope === "project" ? (projectCwd ?? null) : null,
		url: url || null,
		command: command || null,
		args,
		exposure,
		extraFields,
	});
	return { ok: true, digest };
}

export function buildMcpInstallBinding(item: CachedBioContextItem): ResourceApprovalBinding {
	return {
		scope: "global",
		installId: item.serverName,
		version: item.id,
		effectiveConfigDigest: sha256Json({
			kind: "mcp_install",
			id: item.id,
			serverName: item.serverName,
			transport: item.transport,
			url: item.url ?? null,
			command: item.command ?? null,
			args: item.args ?? [],
			exposure: item.defaultExposure,
		}),
	};
}

export function approvalBindingsEqual(
	a: ResourceApprovalBinding | undefined,
	b: ResourceApprovalBinding | undefined,
): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	return (
		a.scope === b.scope &&
		(a.projectCwd ?? "") === (b.projectCwd ?? "") &&
		(a.installId ?? "") === (b.installId ?? "") &&
		(a.version ?? "") === (b.version ?? "") &&
		(a.revision ?? "") === (b.revision ?? "") &&
		a.effectiveConfigDigest === b.effectiveConfigDigest
	);
}

export function assertPackBindingCurrent(
	plugins: readonly InstalledPluginRecord[],
	binding: ResourceApprovalBinding,
): void {
	const rec = plugins.find((p) => p.installId === binding.installId);
	if (
		!rec ||
		rec.activeRevision !== binding.revision ||
		rec.manifest.version !== binding.version ||
		rec.scope !== binding.scope ||
		(rec.projectCwd ?? "") !== (binding.projectCwd ?? "")
	) {
		throw new NshHostError(
			"APPROVAL_BINDING_DRIFT",
			`Plugin "${binding.installId ?? "unknown"}" changed since approval; please re-preview.`,
		);
	}
}

export function assertMcpEntryMatchesBinding(
	serverName: string,
	scope: PluginScope,
	entry: unknown,
	binding: ResourceApprovalBinding,
	projectCwd?: string,
): Record<string, unknown> {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
		throw new NshHostError(
			"APPROVAL_BINDING_DRIFT",
			`MCP "${serverName}" is missing from ${scope} mcp.json; refusing bare enable.`,
		);
	}
	const rec = entry as Record<string, unknown>;
	const verified = computeVerifiedMcpConfigDigest(serverName, scope, rec, projectCwd);
	if (!verified.ok || verified.digest !== binding.effectiveConfigDigest) {
		throw new NshHostError(
			"APPROVAL_BINDING_DRIFT",
			`MCP "${serverName}" configuration changed since approval; please re-preview.`,
		);
	}
	return rec;
}

function readLocalAgLicenseSync(realDir: string, explicit: unknown): string {
	const trimmed = typeof explicit === "string" ? explicit.trim() : "";
	if (trimmed) return trimmed;
	for (const f of ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING"]) {
		const lst = lstatSync(join(realDir, f), { throwIfNoEntry: false });
		if (lst && !lst.isSymbolicLink() && lst.isFile() && lst.size <= 256 * 1024) {
			const found = detectSpdxLicenseFromText(readFileSync(join(realDir, f), "utf8"));
			if (found) return found;
		}
	}
	return "待核验";
}

function readLocalAgComponentsSync(realDir: string): {
	skillNames: string[];
	skillDigests: Record<string, string>;
	mcpCount: number;
	mcpConfigSha256: string | null;
} | null {
	const skillsDir = join(realDir, "skills");
	const skSt = lstatSync(skillsDir, { throwIfNoEntry: false });
	if (skSt?.isSymbolicLink()) return null;
	const skillNames = skSt?.isDirectory()
		? readdirSync(skillsDir)
				.filter((n) => !n.startsWith(".") && n.toLowerCase() !== "credentials")
				.sort()
		: [];
	const skillDigests: Record<string, string> = {};
	for (const name of skillNames) {
		const skillDirPath = join(skillsDir, name);
		const skillDirSt = lstatSync(skillDirPath, { throwIfNoEntry: false });
		if (skillDirSt?.isSymbolicLink()) return null;
		if (!skillDirSt?.isDirectory()) {
			skillDigests[name] = "<non-dir>";
			continue;
		}
		const mdPath = join(skillDirPath, "SKILL.md");
		const mdSt = lstatSync(mdPath, { throwIfNoEntry: false });
		if (!mdSt) {
			skillDigests[name] = "<absent>";
			continue;
		}
		if (mdSt.isSymbolicLink() || !mdSt.isFile() || mdSt.size > 1024 * 1024) return null;
		try {
			skillDigests[name] = createHash("sha256").update(readFileSync(mdPath)).digest("hex").slice(0, 32);
		} catch {
			return null;
		}
	}
	const mcpPath = join(realDir, "mcp_config.json");
	const mcpSt = lstatSync(mcpPath, { throwIfNoEntry: false });
	let mcpCount = 0;
	let mcpConfigSha256: string | null = null;
	if (mcpSt) {
		if (mcpSt.isSymbolicLink() || !mcpSt.isFile() || mcpSt.size > 64 * 1024) return null;
		try {
			const rawMcp = readFileSync(mcpPath, "utf8");
			mcpConfigSha256 = createHash("sha256").update(rawMcp).digest("hex").slice(0, 32);
			const m = safeJsonParse<Record<string, unknown>>(rawMcp);
			const tbl =
				m.mcpServers && typeof m.mcpServers === "object" && !Array.isArray(m.mcpServers)
					? (m.mcpServers as Record<string, unknown>)
					: m;
			mcpCount = Object.keys(tbl).filter((k) => !isPrototypeKey(k.toLowerCase())).length;
		} catch {
			return null;
		}
	}
	return { skillNames, skillDigests, mcpCount, mcpConfigSha256 };
}

/** Synchronously resolves a safe, non-internal local Antigravity plugin target for `local_ag:<id>`. */
export function resolveLocalAgProposalTargetSync(
	pluginsDir: string,
	rawPluginId: string,
): LocalAgSyncTarget | null {
	const id = rawPluginId.trim();
	if (!id || id.includes("/") || id.includes("\\") || id.includes("..") || isPrototypeKey(id.toLowerCase())) {
		return null;
	}
	if (isIgnoredInternalAgPlugin(id)) return null;
	const rootAbs = resolve(pluginsDir);
	const rootSt = lstatSync(rootAbs, { throwIfNoEntry: false });
	const realRoot = rootSt && !rootSt.isSymbolicLink() && rootSt.isDirectory() ? realNative(rootAbs) : null;
	if (!realRoot) return null;
	const dir = join(rootAbs, id);
	const dirSt = lstatSync(dir, { throwIfNoEntry: false });
	const realDir = dirSt && !dirSt.isSymbolicLink() && dirSt.isDirectory() ? realNative(dir) : null;
	if (!realDir) return null;
	const rel = relative(realRoot, realDir);
	if (!rel || rel.startsWith("..") || isAbsolute(rel) || !isSamePath(realDir, join(realRoot, id))) {
		return null;
	}
	const pjPath = join(realDir, "plugin.json");
	const pjSt = lstatSync(pjPath, { throwIfNoEntry: false });
	if (!pjSt || pjSt.isSymbolicLink() || !pjSt.isFile() || pjSt.size > 64 * 1024) return null;
	let doc: Record<string, unknown>;
	let pjSha256: string;
	try {
		const rawPj = readFileSync(pjPath, "utf8");
		pjSha256 = createHash("sha256").update(rawPj).digest("hex").slice(0, 32);
		const parsed = safeJsonParse<unknown>(rawPj);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		doc = parsed as Record<string, unknown>;
	} catch {
		return null;
	}
	if (doc.internal === true) return null;
	const name = typeof doc.name === "string" && doc.name.trim() ? doc.name.trim() : id;
	if (isIgnoredInternalAgPlugin(name) || isBlockedConnectorVendor([name, id])) return null;
	const displayName =
		typeof doc.displayName === "string" && doc.displayName.trim() ? doc.displayName.trim() : name;
	const version = typeof doc.version === "string" && doc.version.trim() ? doc.version.trim() : "0.1.0";
	const license = readLocalAgLicenseSync(realDir, doc.license);
	const comps = readLocalAgComponentsSync(realDir);
	if (!comps) return null;
	const { skillNames, skillDigests, mcpCount, mcpConfigSha256 } = comps;
	return {
		pluginId: id,
		displayName,
		version,
		license,
		dirPath: realDir,
		skillCount: skillNames.length,
		mcpCount,
		effectiveConfigDigest: sha256Json({
			kind: "local_ag",
			id,
			name,
			version,
			license,
			dirPath: basename(realDir),
			skills: skillNames,
			skillDigests,
			mcpCount,
			pjSha256,
			mcpConfigSha256,
		}),
	};
}
