import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	type Stats,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { stripBom } from "@gyoungwe/drone-contracts";
import { atomicWriteFileSync } from "../atomic-write";
import { createLogger } from "../log";
import { normalizeLegacyPiServers } from "../mcp/config-format";
import { assertMcpJsonTarget, type McpJsonTarget, updateMcpJsonSync } from "./mcp-json-store";
import { createLazyMcpExtension } from "./mcp-lazy-extension";
import { mergeManagedAgentDesktopServer } from "./mcp-managed-desktop";
import { mergeManagedScienceViewerMcpServers } from "./mcp-managed-viewers";
import { getAgentDir, type LoadedMcpConfig } from "./sdk";

const log = createLogger("mcp-migration");

// Pi 1.9 exports the extension, but not its config editors or a defaultTools setter.
// Resolve the installed SDK's own managers, keeping this version dependency in session-engine.
const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const {
	loadMcpConfig,
	getMcpToolExposure,
}: {
	loadMcpConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }): LoadedMcpConfig;
	getMcpToolExposure(config: Record<string, unknown>, name: string): string;
} = requirePi("./extensions/mcp/config.js");
const {
	FileSettingsStorage,
}: {
	FileSettingsStorage: new (
		cwd: string,
		agentDir: string,
	) => { withLock(scope: "global", edit: (text?: string) => string | undefined): void };
} = requirePi("./core/settings-manager.js");

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
function parse(text: string) {
	const value: unknown = JSON.parse(stripBom(text));
	if (!object(value)) throw new Error("Expected a Pi config object");
	return value;
}
function enableSearch(agentDir: string, dir: string) {
	const storage = new FileSettingsStorage(agentDir, agentDir);
	let expected: string | undefined;
	storage.withLock("global", (text) => {
		const settings = parse(text ?? "{}");
		const tools = settings.defaultTools;
		if (tools !== undefined && (!Array.isArray(tools) || tools.some((t) => typeof t !== "string")))
			throw new Error("Invalid defaultTools");
		if (tools?.some((t) => ["tool_search", "+tool_search", "-tool_search"].includes(t))) return;
		if (text !== undefined) backup(dir, "settings.json", text);
		const search = tools && !tools.some((t) => /^[+-]/u.test(t)) ? "tool_search" : "+tool_search";
		expected = `${JSON.stringify({ ...settings, defaultTools: [...(tools ?? []), search] }, null, 2)}\n`;
		return expected;
	});
	if (expected && readFileSync(join(agentDir, "settings.json"), "utf8") !== expected)
		throw new Error("Pi defaultTools migration readback failed");
}
function backup(dir: string, name: string, raw: string) {
	const path = join(dir, `${createHash("sha256").update(raw).digest("hex")}-${name}`);
	if (!existsSync(path)) writeFileSync(path, raw, { flag: "wx", mode: 0o600 });
	if (readFileSync(path, "utf8") !== raw) throw new Error("MCP backup mismatch");
	return path;
}

function migrateServer(server: Record<string, unknown>, global?: LoadedMcpConfig["servers"][number]) {
	const single = { server };
	normalizeLegacyPiServers(single);
	const next = { ...single.server };
	if ((next.command !== undefined || next.url !== undefined) && next.exposure === undefined)
		next.exposure = "deferred";
	const hidden: Record<string, string> = Object.create(null);
	delete next.vaultWritePolicy;
	for (const key of ["blockedTools", "excludeTools"]) {
		const entries = next[key];
		if (!Array.isArray(entries)) continue;
		for (const item of entries) if (typeof item === "string" && item.trim()) hidden[item.trim()] = "hidden";
		delete next[key];
	}
	// Pi replaces the whole toolExposure map for project overrides.
	if (
		global &&
		!("command" in next || "url" in next || "type" in next) &&
		(object(next.toolExposure) || Object.keys(hidden).length)
	) {
		for (const [name, exposure] of Object.entries(global.config.toolExposure ?? {}))
			if (exposure === "hidden") hidden[name] = exposure;
	}
	if (Object.keys(hidden).length) {
		const existing = object(next.toolExposure) ? next.toolExposure : {};
		for (const name of Object.keys(existing)) {
			if (getMcpToolExposure({ toolExposure: hidden }, name) === "hidden") existing[name] = "hidden";
		}
		next.toolExposure = { ...hidden, ...existing };
	}
	return next;
}

function rewrite(target: McpJsonTarget, path: string, raw: string, globals?: LoadedMcpConfig) {
	let changed = false;
	const { doc } = updateMcpJsonSync(target, (currentServers) => {
		if (readFileSync(path, "utf8") !== raw) throw new Error("MCP configuration changed during migration");
		const nextServers: Record<string, unknown> = { ...currentServers };
		for (const [name, server] of Object.entries(currentServers)) {
			if (!object(server)) continue;
			const next = migrateServer(
				structuredClone(server),
				globals?.servers.find((entry) => entry.name === name),
			);
			if (JSON.stringify(server) !== JSON.stringify(next)) {
				nextServers[name] = next;
				changed = true;
			}
		}
		return changed ? nextServers : undefined;
	});
	if (changed && readFileSync(path, "utf8") !== `${JSON.stringify(doc, null, 2)}\n`) {
		throw new Error("MCP migration readback failed");
	}
}

/** Pi removes exposure when the user selects codemode. Never reapply the old default. */
export function migrateMcpConfig(agentDir: string, cwd?: string): string | undefined {
	const path = join(cwd ? join(cwd, ".pi") : agentDir, "mcp.json");
	if (!existsSync(path)) return;
	const dir = join(agentDir, "drone", "mcp-migration", createHash("sha256").update(path).digest("hex"));
	const marker = join(dir, "completed");
	if (existsSync(marker)) return;
	const target: McpJsonTarget = cwd
		? { scope: "project", agentDir, cwd, projectTrusted: true }
		: { scope: "global", agentDir };
	assertMcpJsonTarget(target);
	if (!lstatSync(path).isFile()) throw new Error("MCP migration requires a regular file");
	const raw = readFileSync(path, "utf8");
	const servers = parse(raw).mcpServers;
	if (!object(servers) || !Object.keys(servers).length) return;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const original = backup(dir, "mcp.json", raw);
	// Project-scoped migration must stay strictly inside the project and never mutate global settings.json.
	if (!cwd) enableSearch(agentDir, dir);
	rewrite(target, path, raw, cwd ? loadMcpConfig({ agentDir, cwd, projectTrusted: false }) : undefined);
	if (process.platform !== "win32") chmodSync(path, 0o600);
	writeFileSync(marker, "1", { mode: 0o600 });
	for (const [name, server] of Object.entries(servers)) {
		if (object(server) && Object.hasOwn(server, "vaultWritePolicy"))
			log.info("已移除 vaultWritePolicy，现在已不限制写入", {
				name,
				previousPolicy: server.vaultWritePolicy,
			});
	}
	return original;
}

/** Explicit one-time migration entry point, separated from read-only config loads. */
export function migrateSessionMcpConfig(agentDir: string, cwd: string, projectTrusted: boolean): void {
	migrateMcpConfig(agentDir);
	if (projectTrusted) migrateMcpConfig(agentDir, cwd);
}

/** Pure read-only view of session MCP config (never writes mcp.json or global settings.json). */
export function readSessionMcpConfig(
	agentDir: string,
	cwd: string,
	projectTrusted: boolean,
	allow?: readonly string[],
) {
	const config = loadMcpConfig({ agentDir, cwd, projectTrusted });
	if (allow) config.servers = config.servers.filter((server) => allow.includes(server.name));
	return config;
}

/** Pi's own view of global + (trusted) project MCP config, without the one-time migrations (no writes). */
export function readMcpConfigReadOnly(agentDir: string, cwd: string, projectTrusted: boolean) {
	return loadMcpConfig({ agentDir, cwd, projectTrusted });
}

export const builtinMcp = {
	name: "mcp",
	builtin: true,
	// Like Pi's own builtin: a third-party extension that registers `/mcp` (pi-mcp-adapter) replaces it.
	replaceable: true,
	factory: createLazyMcpExtension({
		loadConfig(ctx) {
			const agentDir = getAgentDir();
			const trusted = ctx.isProjectTrusted();
			migrateSessionMcpConfig(agentDir, ctx.cwd, trusted);
			const config = mergeManagedScienceViewerMcpServers(
				mergeManagedAgentDesktopServer(readSessionMcpConfig(agentDir, ctx.cwd, trusted), agentDir),
				agentDir,
				ctx.cwd,
			);
			const enabled = config.servers.filter((s) => s.config.enabled !== false).length;
			ctx.ui.setStatus("mcp", config.servers.length ? `MCP ${enabled}/${config.servers.length}` : undefined);
			return config;
		},
	}),
};

const THIRD_PARTY_MCP_RE = /mcp-adapter|pi-mcp/i;

function settingsMentionThirdPartyMcp(settings: Record<string, unknown>): boolean {
	if (Array.isArray(settings.packages)) {
		for (const entry of settings.packages) {
			const name =
				typeof entry === "string"
					? entry
					: object(entry) && typeof entry.source === "string"
						? entry.source
						: "";
			if (name && THIRD_PARTY_MCP_RE.test(name)) return true;
		}
	}
	if (Array.isArray(settings.extensions)) {
		for (const entry of settings.extensions) {
			if (typeof entry === "string" && !entry.startsWith("-") && THIRD_PARTY_MCP_RE.test(entry)) return true;
		}
	}
	return false;
}

function dirMentionsThirdPartyMcp(dir: string): boolean {
	try {
		return readdirSync(dir).some((name) => THIRD_PARTY_MCP_RE.test(name));
	} catch {
		return false;
	}
}

function readProjectSettings(cwd: string): Record<string, unknown> {
	try {
		return parse(readFileSync(join(cwd, ".pi", "settings.json"), "utf8"));
	} catch {
		return {};
	}
}

/**
 * A third-party MCP extension (pi-mcp-adapter …) in the global settings / `extensions/` folder, or,
 * when `cwd` is given, in that project's `.pi/settings.json` / `.pi/extensions/`.
 */
export function hasThirdPartyMcpExtension(
	agentDir: string,
	settings: Record<string, unknown>,
	cwd?: string,
): boolean {
	if (settingsMentionThirdPartyMcp(settings) || dirMentionsThirdPartyMcp(join(agentDir, "extensions")))
		return true;
	if (!cwd) return false;
	return (
		settingsMentionThirdPartyMcp(readProjectSettings(cwd)) ||
		dirMentionsThirdPartyMcp(join(cwd, ".pi", "extensions"))
	);
}

const BUILTIN_MCP_DISABLE_ENTRIES = new Set(["-builtin:mcp", "!builtin:mcp"]);
const BUILTIN_HEAL_MARKER = "builtin-heal.done";

function builtinHealMarkerPath(agentDir: string): string {
	return join(agentDir, "drone", "mcp-migration", BUILTIN_HEAL_MARKER);
}

function writeBuiltinHealMarker(markerPath: string): void {
	try {
		// Temp + rename (0o600): a planted symlink at the marker path is replaced, never followed.
		atomicWriteFileSync(markerPath, "1\n", { mode: 0o600, dirMode: 0o700 });
	} catch (error) {
		log.warn("写入 builtin-heal.done 标记失败", { markerPath, error: String(error) });
	}
}

/**
 * One-time migration to self-heal stale `"-builtin:mcp"` / `"!builtin:mcp"` disable flags left over
 * from legacy `pi-mcp-adapter` setups when no competing third-party MCP extension is active.
 * Seals with `<agentDir>/drone/mcp-migration/builtin-heal.done` (`0o600`) so subsequent user
 * opt-outs are never silently reverted.
 */
export function ensureBuiltinMcpEnabled(agentDir: string, cwd?: string): boolean {
	const markerPath = builtinHealMarkerPath(agentDir);
	if (existsSync(markerPath)) return false;
	const settingsPath = join(agentDir, "settings.json");
	let info: Stats | undefined;
	try {
		info = lstatSync(settingsPath, { throwIfNoEntry: false });
	} catch {
		return false;
	}
	// No settings.json means no legacy flag to heal: seal now so a later user opt-out is never reverted.
	if (!info) {
		writeBuiltinHealMarker(markerPath);
		return false;
	}
	if (!info.isFile()) return false;
	let changed = false;
	let completed = false;
	const storage = new FileSettingsStorage(agentDir, agentDir);
	try {
		storage.withLock("global", (text) => {
			if (text === undefined) {
				completed = true;
				return;
			}
			const settings = parse(text);
			if (
				!Array.isArray(settings.extensions) ||
				!settings.extensions.some(
					(entry) => typeof entry === "string" && BUILTIN_MCP_DISABLE_ENTRIES.has(entry),
				)
			) {
				completed = true;
				return;
			}
			if (hasThirdPartyMcpExtension(agentDir, settings, cwd)) {
				log.info("保留 -builtin:mcp：检测到第三方 MCP 扩展仍在启用", { settingsPath });
				return;
			}
			const remaining = settings.extensions.filter(
				(entry) => !(typeof entry === "string" && BUILTIN_MCP_DISABLE_ENTRIES.has(entry)),
			);
			const next: Record<string, unknown> = { ...settings };
			if (remaining.length > 0) next.extensions = remaining;
			else delete next.extensions;
			changed = true;
			completed = true;
			return `${JSON.stringify(next, null, 2)}\n`;
		});
	} catch {
		return false;
	}
	if (changed) {
		if (process.platform !== "win32") chmodSync(settingsPath, 0o600);
		log.info("已自动移除过时的 -builtin:mcp 禁用项以启用内置 MCP", { settingsPath });
	}
	if (completed) writeBuiltinHealMarker(markerPath);
	return changed;
}
