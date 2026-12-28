import { lstatSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stripBom } from "@gyoungwe/drone-contracts";
import { atomicWriteFileSync } from "../../atomic-write";
import { ensureBuiltinMcpEnabled } from "../../session-engine/mcp-config";
import {
	type InstallSkillInput,
	type InstallSkillResult,
	type NshHostContext,
	NshHostError,
	type PluginBundleMcpPreview,
} from "../types";
import { validateHttpsUrl, validateMcpName, validateStdioConfig } from "./acp-detect";
import { assertNoSymlinkAncestors, isPrototypeKey } from "./settings-guards";
import { type FetchedSkillBundle, safeJsonParse } from "./skills-fetch";
import { assertUniqueBundlePaths, scanTextSecurity } from "./skills-security";

type Part = (
	bundle: FetchedSkillBundle,
	root: string,
	slug: string,
	preview: boolean,
) => Promise<InstallSkillResult>;

const PROTO_KEY_RE = /^(?:__proto__|constructor|prototype)$/i;
const URL_TEMPLATE_RE = /\{[^}]+\}|<[^>]+>|%7b[^%]+%7d|%3c[^%]+%3e|YOUR_/i;
const URL_TRAVERSAL_RE = /(?:^|\/|%2f)(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:\/|%2f|$)|%5c|\\/i;
const PLUGIN_CMD_EXTRA_RE = /[\s()[\]{}~]/;
const PLUGIN_ARG_META_RE = /[;|&$`<>'"!?*]/;
const PLUGIN_ARG_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const PLUGIN_ARG_URI_RE = /^(?:file:|git\+|ssh:\/\/|ftp:\/\/|data:|javascript:)/i;
const WIN_EXEC_EXT_RE = /\.(?:exe|cmd|bat|com|ps1|vbs|js|wsf)$/i;
const BLOCKED_SHORT_FLAG_RE = /^-[a-z0-9]*[eprc]/i;
const PKG_RUNNER_BINS = new Set("npx,npm,pnpm,yarn,bunx,uvx,uv,pipx".split(","));
const PKG_RUNNER_URI_RE = /(?:^|[=@])(?:https?:\/\/|github:|gitlab:|bitbucket:|jsr:|npm:)/i;
const BLOCKED_PKG_RUNNER_FLAGS = new Set("--from,--with,--with-requirements,--package,-p".split(","));
const BLOCKED_SHELL_BINS = new Set(
	"sh,bash,zsh,dash,fish,ksh,csh,tcsh,cmd,powershell,pwsh,wscript,cscript,mshta,env".split(","),
);
const BLOCKED_PLUGIN_FLAGS = new Set(
	"-e,--eval,-p,--print,-r,--require,--import,--loader,--experimental-loader,-c,--call,--command,--shell,--exec,--index-url,--extra-index-url,--default-index,--registry,--privileged,-v,--volume,--mount,--net,--network".split(
		",",
	),
);

function object(raw: unknown) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_ARGS", "Expected plugin JSON object");
	return raw as Record<string, unknown>;
}
function parseJsonObject(text: string, preserveOwnProtoKeys: boolean): Record<string, unknown> {
	const cleaned = stripBom(text);
	try {
		return object(preserveOwnProtoKeys ? JSON.parse(cleaned) : safeJsonParse(cleaned));
	} catch (error) {
		if (error instanceof NshHostError) throw error;
		throw new NshHostError("INVALID_ARGS", "Malformed plugin JSON");
	}
}
function assertSafePluginStdio(command: string, args: readonly string[] | undefined): void {
	const bin = (command.split(/[\\/]/).at(-1)?.toLowerCase() ?? "").replace(WIN_EXEC_EXT_RE, "");
	if (PLUGIN_CMD_EXTRA_RE.test(command) || BLOCKED_SHELL_BINS.has(bin)) {
		throw new Error("Blocked unsafe plugin stdio command");
	}
	const isPkgRunner = PKG_RUNNER_BINS.has(bin);
	for (const arg of args ?? []) {
		const flag = (arg.split("=")[0] ?? "").toLowerCase();
		if (
			PLUGIN_ARG_META_RE.test(arg) ||
			PLUGIN_ARG_TRAVERSAL_RE.test(arg) ||
			PLUGIN_ARG_URI_RE.test(arg) ||
			BLOCKED_PLUGIN_FLAGS.has(flag) ||
			BLOCKED_SHORT_FLAG_RE.test(flag) ||
			(isPkgRunner && (PKG_RUNNER_URI_RE.test(arg) || BLOCKED_PKG_RUNNER_FLAGS.has(flag)))
		) {
			throw new Error("Blocked unsafe plugin stdio argument");
		}
	}
}
function assertSafePluginUrl(rawUrl: unknown): string {
	if (typeof rawUrl === "string") {
		const trimmed = rawUrl.trim();
		const rawPath = trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/u, "").split(/[?#]/u)[0] ?? "";
		if (URL_TEMPLATE_RE.test(trimmed) || URL_TRAVERSAL_RE.test(rawPath)) {
			throw new Error("Unsafe plugin MCP URL");
		}
	}
	return validateHttpsUrl(rawUrl);
}
function parseServers(raw: Record<string, unknown>, input: InstallSkillInput) {
	if (
		input.mcpExposure !== undefined &&
		input.mcpExposure !== "deferred" &&
		input.mcpExposure !== "codemode"
	) {
		throw new NshHostError("INVALID_ARGS", "Plugin MCP exposure only allows 'deferred' or 'codemode'");
	}
	const configs = new Map<string, unknown>();
	const serverTable = object(Object.hasOwn(raw, "mcpServers") ? raw.mcpServers : raw);
	const previews = Object.entries(serverTable).map(([name, value]): PluginBundleMcpPreview => {
		const config = value && typeof value === "object" ? objectOrEmpty(value) : {};
		const transport = config.url !== undefined ? "https" : "stdio";
		const heavy = /tooluniverse/i.test(name) || (Array.isArray(config.tools) && config.tools.length >= 100);
		const requestedExposure = input.mcpExposure ?? (config.exposure === "codemode" ? "codemode" : undefined);
		const exposure = requestedExposure ?? (heavy ? "codemode" : "deferred");
		const preview: PluginBundleMcpPreview = { name, transport, exposure };
		try {
			if (
				isPrototypeKey(name) ||
				PROTO_KEY_RE.test(name) ||
				validateMcpName(name) !== name ||
				scanTextSecurity(".mcp.json", JSON.stringify([name, value])).some((item) => item.severity === "block")
			)
				throw new Error("Unsafe MCP entry");
			if (config.transport !== undefined && config.transport !== transport)
				throw new Error("Invalid transport");
			if (
				transport === "https" &&
				(config.command !== undefined || config.args !== undefined || config.env !== undefined)
			)
				throw new Error("Mixed MCP transport");
			const validated =
				transport === "https" ? { url: assertSafePluginUrl(config.url) } : validateStdioConfig(config);
			if (!("url" in validated)) assertSafePluginStdio(validated.command, validated.args);
			configs.set(name, { ...validated, exposure });
			return "url" in validated
				? { ...preview, url: validated.url }
				: { ...preview, command: validated.command, args: validated.args };
		} catch (error) {
			return { ...preview, blockedReason: error instanceof Error ? error.message : "Invalid MCP" };
		}
	});
	return { configs, previews };
}
function objectOrEmpty(value: object) {
	return Array.isArray(value) ? {} : object(value);
}

function split(bundle: FetchedSkillBundle) {
	const groups = new Map<string, FetchedSkillBundle>();
	const skippedClaudeHooks = bundle.skippedUnsupported.filter((path) => /^(hooks|agents)\//.test(path));
	const skippedClaudeCommands = bundle.skippedUnsupported.filter((path) => path.startsWith("commands/"));
	let raw: Record<string, unknown> = {};
	let pluginName: string | undefined;
	for (const file of bundle.files) {
		const path = file.relativePath;
		if (path.startsWith("sidecars/")) continue;
		if (!path.startsWith("skills/")) {
			const isMcpConfig = path === ".mcp.json" || path === "mcp_config.json";
			const data = parseJsonObject(file.content.toString("utf8"), isMcpConfig);
			if (isMcpConfig) raw = data;
			else {
				if (typeof data.name === "string" && data.name.trim() && !pluginName) pluginName = data.name.trim();
				for (const key of ["hooks", "agents"]) if (key in data) skippedClaudeHooks.push(`${path}:${key}`);
				if ("commands" in data) skippedClaudeCommands.push(`${path}:commands`);
			}
			continue;
		}
		const [, slug, ...rest] = path.split("/");
		if (!slug) continue;
		const part = groups.get(slug) ?? { ...bundle, subdirPath: `skills/${slug}`, files: [] };
		part.files.push({ ...file, relativePath: rest.join("/") });
		groups.set(slug, part);
	}
	const parts = [...groups].filter(([, part]) =>
		part.files.some((file) => file.relativePath.toUpperCase() === "SKILL.MD"),
	);
	assertUniqueBundlePaths(parts.map(([slug]) => slug));
	return { parts, raw, pluginName, skippedClaudeHooks, skippedClaudeCommands };
}

function merge(file: string, configs: Map<string, unknown>) {
	const st = lstatSync(file, { throwIfNoEntry: false });
	if (st && (st.isSymbolicLink() || !st.isFile())) {
		throw new NshHostError("INVALID_PATH", "Refused symlink or non-regular mcp.json");
	}
	const old = st ? readFileSync(file, "utf8") : undefined;
	const doc = old === undefined ? {} : parseJsonObject(old, false);
	const rawServers = Object.hasOwn(doc, "mcpServers") ? object(doc.mcpServers) : {};
	const legacyServers =
		Object.hasOwn(doc, "mcp-servers") &&
		doc["mcp-servers"] &&
		typeof doc["mcp-servers"] === "object" &&
		!Array.isArray(doc["mcp-servers"])
			? (doc["mcp-servers"] as Record<string, unknown>)
			: undefined;
	const servers: Record<string, unknown> = Object.create(null);
	for (const [k, v] of Object.entries(rawServers)) {
		if (!isPrototypeKey(k)) servers[k] = v;
	}
	for (const [name, value] of configs) {
		if (isPrototypeKey(name) || PROTO_KEY_RE.test(name)) {
			throw new NshHostError("INVALID_ARGS", `Unsafe MCP server name: ${name}`);
		}
		if (Object.hasOwn(servers, name) || (legacyServers && Object.hasOwn(legacyServers, name)))
			throw new NshHostError("ALREADY_EXISTS", `Duplicate MCP server: ${name}`);
		servers[name] = value;
	}
	const next = `${JSON.stringify({ ...doc, mcpServers: servers }, null, 2)}\n`;
	const options = { mode: 0o600, dirMode: 0o700 };
	atomicWriteFileSync(file, next, options);
	try {
		if (readFileSync(file, "utf8") !== next) throw new Error("MCP verification failed");
	} catch (error) {
		if (old !== undefined) atomicWriteFileSync(file, old, options);
		else
			return rm(file, { force: true }).then(() => {
				throw error;
			});
		throw error;
	}
}

async function commit(
	root: string,
	parts: [string, FetchedSkillBundle][],
	install: Part,
	overwrite: boolean,
	configs: Map<string, unknown>,
) {
	await assertNoSymlinkAncestors(root);
	await mkdir(root, { recursive: true });
	const stage = await mkdtemp(join(root, ".plugin-"));
	const undo: Array<() => Promise<void>> = [];
	try {
		for (const [slug, part] of parts) await install(part, stage, slug, false);
		for (const [slug] of parts) {
			const target = join(root, slug);
			await assertNoSymlinkAncestors(target);
			const existing = lstatSync(target, { throwIfNoEntry: false });
			if (existing?.isSymbolicLink() || (existing && !existing.isDirectory())) {
				throw new NshHostError("INVALID_PATH", "Refused symlink or non-directory at target skill path");
			}
			if (existing) {
				if (!overwrite) throw new NshHostError("ALREADY_EXISTS", `Skill already exists: ${slug}`);
				const backup = join(stage, `.old-${slug}`);
				await rename(target, backup);
				undo.push(() => rename(backup, target));
			}
			await rename(join(stage, slug), target);
			undo.push(() => rename(target, join(stage, slug)));
		}
		if (configs.size) {
			const file = join(dirname(root), "mcp.json");
			await assertNoSymlinkAncestors(file);
			await merge(file, configs);
		}
	} catch (error) {
		for (const revert of undo.reverse()) await revert().catch(() => undefined);
		await rm(stage, { recursive: true, force: true }).catch(() => undefined);
		throw error;
	}
	await rm(stage, { recursive: true, force: true });
}

export async function installPlugin(
	ctx: NshHostContext,
	bundle: FetchedSkillBundle,
	input: InstallSkillInput,
	root: string,
	install: Part,
): Promise<InstallSkillResult> {
	const { parts, raw, pluginName, skippedClaudeHooks, skippedClaudeCommands } = split(bundle);
	const results = await Promise.all(parts.map(([slug, part]) => install(part, root, slug, true)));
	const first = results[0];
	if (!first) throw new NshHostError("INVALID_ARGS", "No valid plugin skills");
	const { configs, previews } = parseServers(raw, input);
	const blocked = results.some((result) => result.blocked);
	const previewOnly = Boolean(input.previewOnly || input.dryRun);
	const write = !previewOnly && !blocked;
	if (write) {
		const mcpConfigs = input.installMcp === false ? new Map() : configs;
		await commit(root, parts, install, input.overwrite === true, mcpConfigs);
		if (mcpConfigs.size) ensureBuiltinMcpEnabled(ctx.agentDir);
		await ctx.backend.sessions?.reloadMcpSessions?.();
	}
	return {
		...first,
		previewOnly,
		blocked,
		ok: !blocked,
		fileCount: results.reduce((sum, item) => sum + item.fileCount, 0),
		totalBytes: results.reduce((sum, item) => sum + item.totalBytes, 0),
		hasScripts: results.some((item) => item.hasScripts),
		scriptsReview: results.flatMap((item) =>
			item.scriptsReview.map((script) => ({
				...script,
				relativePath: `${item.slug}/${script.relativePath}`,
			})),
		),
		securityFindings: results.flatMap((item) => item.securityFindings),
		pluginBundle: {
			isCompositePlugin: true,
			...(pluginName ? { pluginName } : {}),
			...(bundle.sourceRepo ? { sourceRepo: bundle.sourceRepo } : {}),
			skills: results.map(({ slug, name, fileCount }) => ({ slug, name, fileCount })),
			skippedClaudeHooks,
			skippedClaudeCommands,
			mcpServers: previews.map((entry) => ({
				...entry,
				installed: write && input.installMcp !== false && configs.has(entry.name),
			})),
		},
	};
}
