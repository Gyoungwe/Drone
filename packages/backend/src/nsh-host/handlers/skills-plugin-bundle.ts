import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWriteFileSync } from "../../atomic-write";
import {
	type InstallSkillInput,
	type InstallSkillResult,
	type NshHostContext,
	NshHostError,
	type PluginBundleMcpPreview,
} from "../types";
import { validateHttpsUrl, validateMcpName, validateStdioConfig } from "./acp-detect";
import { assertNoSymlinkAncestors } from "./settings-guards";
import { type FetchedSkillBundle, safeJsonParse } from "./skills-fetch";
import { assertUniqueBundlePaths, scanTextSecurity } from "./skills-security";

type Part = (
	bundle: FetchedSkillBundle,
	root: string,
	slug: string,
	preview: boolean,
) => Promise<InstallSkillResult>;
function object(raw: unknown) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_ARGS", "Expected plugin JSON object");
	return raw as Record<string, unknown>;
}
function parseServers(raw: Record<string, unknown>, input: InstallSkillInput) {
	const configs = new Map<string, unknown>();
	const previews = Object.entries(object("mcpServers" in raw ? raw.mcpServers : raw)).map(
		([name, value]): PluginBundleMcpPreview => {
			const config = value && typeof value === "object" ? objectOrEmpty(value) : {};
			const transport = config.url !== undefined ? "https" : "stdio";
			const heavy = /tooluniverse/i.test(name) || (Array.isArray(config.tools) && config.tools.length >= 100);
			const requestedExposure =
				input.mcpExposure === "codemode" || input.mcpExposure === "deferred"
					? input.mcpExposure
					: config.exposure === "codemode"
						? "codemode"
						: undefined;
			const exposure = requestedExposure ?? (heavy ? "codemode" : "deferred");
			const preview: PluginBundleMcpPreview = { name, transport, exposure };
			try {
				if (
					validateMcpName(name) !== name ||
					scanTextSecurity(".mcp.json", JSON.stringify([name, value])).some(
						(item) => item.severity === "block",
					)
				)
					throw new Error("Unsafe MCP entry");
				if (config.transport !== undefined && config.transport !== transport)
					throw new Error("Invalid transport");
				if (transport === "https" && (config.command !== undefined || config.env !== undefined))
					throw new Error("Mixed MCP transport");
				const validated =
					transport === "https" ? { url: validateHttpsUrl(config.url) } : validateStdioConfig(config);
				configs.set(name, { ...validated, exposure });
				return "url" in validated
					? { ...preview, url: validated.url }
					: { ...preview, command: validated.command, args: validated.args };
			} catch (error) {
				return { ...preview, blockedReason: error instanceof Error ? error.message : "Invalid MCP" };
			}
		},
	);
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
	for (const file of bundle.files) {
		const path = file.relativePath;
		if (!path.startsWith("skills/")) {
			const data = object(safeJsonParse(file.content.toString("utf8")));
			if (path === ".mcp.json") raw = data;
			else {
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
	return { parts, raw, skippedClaudeHooks, skippedClaudeCommands };
}

function merge(file: string, configs: Map<string, unknown>) {
	const old = existsSync(file) ? readFileSync(file, "utf8") : undefined;
	const doc = old === undefined ? {} : object(JSON.parse(old));
	const servers = object("mcpServers" in doc ? doc.mcpServers : {});
	for (const [name, value] of configs) {
		if (Object.hasOwn(servers, name))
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
			return rm(file).then(() => {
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
			if (existsSync(target)) {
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
		for (const revert of undo.reverse()) await revert();
		await rm(stage, { recursive: true });
		throw error;
	}
	await rm(stage, { recursive: true });
}

export async function installPlugin(
	ctx: NshHostContext,
	bundle: FetchedSkillBundle,
	input: InstallSkillInput,
	root: string,
	install: Part,
): Promise<InstallSkillResult> {
	const { parts, raw, skippedClaudeHooks, skippedClaudeCommands } = split(bundle);
	const results = await Promise.all(parts.map(([slug, part]) => install(part, root, slug, true)));
	const first = results[0];
	if (!first) throw new NshHostError("INVALID_ARGS", "No valid plugin skills");
	const { configs, previews } = parseServers(raw, input);
	const blocked = results.some((result) => result.blocked);
	const previewOnly = Boolean(input.previewOnly || input.dryRun);
	const write = !previewOnly && !blocked;
	if (write) {
		await commit(
			root,
			parts,
			install,
			input.overwrite === true,
			input.installMcp === false ? new Map() : configs,
		);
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
