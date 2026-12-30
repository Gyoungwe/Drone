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

const sha256Hex32 = (data: string | Buffer): string =>
	createHash("sha256").update(data).digest("hex").slice(0, 32);
const sha256Json = (payload: unknown): string => sha256Hex32(JSON.stringify(canonicalizeValue(payload)));
const lstatOpt = (p: string) => lstatSync(p, { throwIfNoEntry: false });
const isRegFile = (p: string, max: number) => {
	const st = lstatOpt(p);
	return Boolean(st && !st.isSymbolicLink() && st.isFile() && st.size <= max);
};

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
	if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
	for (const f of ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING"]) {
		const p = join(realDir, f);
		if (!isRegFile(p, 256 * 1024)) continue;
		try {
			const found = detectSpdxLicenseFromText(readFileSync(p, "utf8"));
			if (found) return found;
		} catch {
			return "待核验";
		}
	}
	return "待核验";
}

function readLocalAgMcpSync(realDir: string): { mcpCount: number; mcpConfigSha256: string | null } | null {
	const mcpPath = join(realDir, "mcp_config.json");
	if (!lstatOpt(mcpPath)) return { mcpCount: 0, mcpConfigSha256: null };
	if (!isRegFile(mcpPath, 64 * 1024)) return null;
	try {
		const rawMcp = readFileSync(mcpPath, "utf8");
		const m = safeJsonParse<Record<string, unknown>>(rawMcp);
		const tbl =
			m.mcpServers && typeof m.mcpServers === "object" && !Array.isArray(m.mcpServers)
				? (m.mcpServers as Record<string, unknown>)
				: m;
		return {
			mcpCount: Object.keys(tbl).filter((k) => !isPrototypeKey(k.toLowerCase())).length,
			mcpConfigSha256: sha256Hex32(rawMcp),
		};
	} catch {
		return null;
	}
}

function readLocalAgComponentsSync(realDir: string) {
	const [skillsDir, skillDigests] = [join(realDir, "skills"), {} as Record<string, string>];
	const skSt = lstatOpt(skillsDir);
	if (skSt?.isSymbolicLink()) return null;
	let skillNames: string[] = [];
	if (skSt?.isDirectory()) {
		try {
			skillNames = readdirSync(skillsDir)
				.filter((n) => !n.startsWith(".") && n.toLowerCase() !== "credentials")
				.sort();
		} catch {
			return null;
		}
	}
	for (const name of skillNames) {
		const [skillDirPath, mdPath] = [join(skillsDir, name), join(skillsDir, name, "SKILL.md")];
		const skillDirSt = lstatOpt(skillDirPath);
		if (skillDirSt?.isSymbolicLink()) return null;
		if (!skillDirSt?.isDirectory()) {
			skillDigests[name] = "<non-dir>";
			continue;
		}
		if (!lstatOpt(mdPath)) {
			skillDigests[name] = "<absent>";
			continue;
		}
		if (!isRegFile(mdPath, 1024 * 1024)) return null;
		try {
			const buf = readFileSync(mdPath);
			if (buf.byteLength > 1024 * 1024) return null;
			skillDigests[name] = sha256Hex32(buf);
		} catch {
			return null;
		}
	}
	const mcp = readLocalAgMcpSync(realDir);
	return mcp ? { skillNames, skillDigests, ...mcp } : null;
}

/** Synchronously resolves a safe, non-internal local Antigravity plugin target for `local_ag:<id>`. */
export function resolveLocalAgProposalTargetSync(
	pluginsDir: string,
	rawPluginId: string,
): LocalAgSyncTarget | null {
	const id = rawPluginId.trim();
	if (
		!id ||
		id.includes("/") ||
		id.includes("\\") ||
		id.includes("..") ||
		isPrototypeKey(id.toLowerCase()) ||
		isIgnoredInternalAgPlugin(id)
	)
		return null;
	const [rootAbs, dir] = [resolve(pluginsDir), join(resolve(pluginsDir), id)];
	const [rootSt, dirSt] = [lstatOpt(rootAbs), lstatOpt(dir)];
	const realRoot = rootSt && !rootSt.isSymbolicLink() && rootSt.isDirectory() ? realNative(rootAbs) : null;
	const realDir = dirSt && !dirSt.isSymbolicLink() && dirSt.isDirectory() ? realNative(dir) : null;
	if (!realRoot || !realDir) return null;
	const rel = relative(realRoot, realDir);
	if (!rel || rel.startsWith("..") || isAbsolute(rel) || !isSamePath(realDir, join(realRoot, id)))
		return null;
	const pjPath = join(realDir, "plugin.json");
	if (!isRegFile(pjPath, 64 * 1024)) return null;
	let doc: Record<string, unknown>;
	let pjSha256: string;
	try {
		const rawPj = readFileSync(pjPath, "utf8");
		pjSha256 = sha256Hex32(rawPj);
		const parsed = safeJsonParse<unknown>(rawPj);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		doc = parsed as Record<string, unknown>;
	} catch {
		return null;
	}
	if (doc.internal === true) return null;
	const strOr = (v: unknown, fb: string) => (typeof v === "string" && v.trim() ? v.trim() : fb);
	const name = strOr(doc.name, id);
	if (isIgnoredInternalAgPlugin(name) || isBlockedConnectorVendor([name, id])) return null;
	const [displayName, version] = [strOr(doc.displayName, name), strOr(doc.version, "0.1.0")];
	const license = readLocalAgLicenseSync(realDir, doc.license);
	const comps = readLocalAgComponentsSync(realDir);
	if (!comps) return null;
	const { skillNames, skillDigests, mcpCount, mcpConfigSha256 } = comps;
	const digestInput = {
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
	};
	return {
		pluginId: id,
		displayName,
		version,
		license,
		dirPath: realDir,
		skillCount: skillNames.length,
		mcpCount,
		effectiveConfigDigest: sha256Json(digestInput),
	};
}
