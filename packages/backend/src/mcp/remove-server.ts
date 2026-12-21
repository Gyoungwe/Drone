import { existsSync } from "node:fs";
import { lstat, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { McpConfigServer } from "@drone/shared";
import { stripBom } from "@gyoungwe/drone-contracts";
import { JsonStore } from "../json-store";

const FORBIDDEN_SERVER_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type RawServer = Record<string, unknown>;

/** True for entries that only toggle `disabled`/`enabled` (older Drone builds wrote these into `.pi/mcp.json`). */
export function isDisableStub(server: unknown): boolean {
	if (!server || typeof server !== "object" || Array.isArray(server)) return false;
	const keys = Object.keys(server);
	return keys.length > 0 && keys.every((key) => key === "disabled" || key === "enabled");
}

export function transportOf(server: RawServer): McpConfigServer["transport"] {
	if (typeof server.command === "string") return "stdio";
	if (typeof server.url === "string") return "http";
	if (typeof server.socket === "string") return "socket";
	return "unknown";
}

export function serverMapKey(value: Record<string, unknown>): "mcp-servers" | "mcpServers" {
	return value["mcp-servers"] !== undefined && value.mcpServers === undefined ? "mcp-servers" : "mcpServers";
}

export function serverMap(value: Record<string, unknown>): Record<string, unknown> {
	const servers = value.mcpServers ?? value["mcp-servers"];
	return servers && typeof servers === "object" && !Array.isArray(servers)
		? (servers as Record<string, unknown>)
		: {};
}

function parseMcpConfigObject(raw: string, label: string): Record<string, unknown> {
	// Windows PowerShell 5 (`Set-Content -Encoding UTF8`) writes a BOM, which JSON.parse rejects.
	const value: unknown = JSON.parse(stripBom(raw));
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${label} must contain an object`);
	}
	return value as Record<string, unknown>;
}

export function mcpConfigStore(path: string): JsonStore<Record<string, unknown>> {
	return new JsonStore<Record<string, unknown>>({
		path,
		storageId: "agent-mcp",
		defaultValue: () => ({}),
		mode: 0o600,
		parse: (raw) => parseMcpConfigObject(raw, path),
	});
}

export async function readRaw(path: string): Promise<Record<string, unknown>> {
	return mcpConfigStore(path).readStrict();
}

/**
 * Remove a named MCP server entry from `<cwd>/.pi/mcp.json` (when present) or `<agentDir>/mcp.json`.
 * Returns whether the change was project-scoped so callers know which sessions to reload.
 */
export async function removeMcpServerFromSources(options: {
	name: string;
	agentDir: string;
	cwd?: string;
	writeRaw?: (path: string, value: Record<string, unknown>) => Promise<void>;
}): Promise<{ projectScoped: boolean }> {
	if (!options.name || FORBIDDEN_SERVER_KEYS.has(options.name)) {
		throw new Error(`Invalid MCP server name: ${options.name}`);
	}
	const candidates: Array<{ path: string; projectScoped: boolean }> = [];
	if (options.cwd) {
		candidates.push({ path: join(resolve(options.cwd), ".pi", "mcp.json"), projectScoped: true });
	}
	candidates.push({ path: join(options.agentDir, "mcp.json"), projectScoped: false });

	for (const candidate of candidates) {
		if (!existsSync(candidate.path)) continue;
		const store = mcpConfigStore(candidate.path);
		const value = await store.readStrict();
		if (!Object.hasOwn(serverMap(value), options.name)) continue;
		if (options.writeRaw) {
			const servers = { ...serverMap(value) };
			delete servers[options.name];
			const next = { ...value, [serverMapKey(value)]: servers };
			await options.writeRaw(candidate.path, next);
		} else {
			await store.update((latest) => {
				const servers = { ...serverMap(latest) };
				if (!Object.hasOwn(servers, options.name)) return latest;
				delete servers[options.name];
				latest[serverMapKey(latest)] = servers;
			});
		}
		return { projectScoped: candidate.projectScoped };
	}

	throw new Error(`MCP server not found: ${options.name}`);
}

/**
 * Verify that `skillPath` points to an existing regular file inside a non-symlink direct child
 * directory of `<agentDir>/skills/` or `<cwd>/.pi/skills/`, never a bundled/builtin/arbitrary path.
 */
export async function resolveRemovableUserSkillDir(
	skillPath: string,
	agentDir: string,
	cwd?: string,
): Promise<string> {
	if (!skillPath || skillPath.includes("\0") || !isAbsolute(skillPath)) {
		throw new Error("Skill path must be an absolute path without NUL bytes");
	}
	if (cwd !== undefined && (!cwd || cwd.includes("\0") || !isAbsolute(cwd))) {
		throw new Error("Project cwd must be an absolute path without NUL bytes");
	}
	const resolvedSkill = resolve(skillPath);
	const fileName = basename(resolvedSkill);
	const rawDir = dirname(resolvedSkill);
	const skillDirName = basename(rawDir);
	const rawParentDir = dirname(rawDir);
	if (
		!fileName ||
		fileName === "." ||
		fileName === ".." ||
		!skillDirName ||
		skillDirName === "." ||
		skillDirName === ".."
	) {
		throw new Error("Only user or project skills under skills/ can be removed");
	}

	const realParentDir = await realpath(rawParentDir);
	const allowedRoots = [join(agentDir, "skills")];
	if (cwd) allowedRoots.push(join(resolve(cwd), ".pi", "skills"));

	for (const root of allowedRoots) {
		if (!existsSync(root)) continue;
		const realRoot = await realpath(root);
		if (realParentDir !== realRoot) continue;
		const candidateEntry = join(realRoot, skillDirName);
		const entryInfo = await lstat(candidateEntry);
		if (entryInfo.isSymbolicLink()) {
			throw new Error("Symlinked skill directories cannot be removed");
		}
		if (!entryInfo.isDirectory()) {
			throw new Error("Skill path parent is not a directory");
		}
		const realCandidateDir = await realpath(candidateEntry);
		if (realCandidateDir === realRoot || dirname(realCandidateDir) !== realRoot) continue;
		const fileInfo = await lstat(join(realCandidateDir, fileName));
		if (!fileInfo.isFile()) {
			throw new Error("Skill path must point to an existing skill file");
		}
		return realCandidateDir;
	}

	throw new Error("Only user or project skills under skills/ can be removed");
}

/**
 * Safely remove a verified user/project skill folder, preferring the OS trash when provided.
 */
export async function removeUserSkillDir(
	skillPath: string,
	agentDir: string,
	cwd?: string,
	trashItem?: (path: string) => Promise<void>,
): Promise<void> {
	const dir = await resolveRemovableUserSkillDir(skillPath, agentDir, cwd);
	if (trashItem) {
		await trashItem(dir);
		return;
	}
	await rm(dir, { recursive: true, force: false });
}
