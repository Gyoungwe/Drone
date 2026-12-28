import { constants, lstatSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { type NshHostContext, NshHostError } from "../types";
import { assertNoSymlinkAncestors, assertNotProtectedDir } from "./settings-guards";
import { type FetchedSkillBundle, makeFileEntry, selectTreeEntries } from "./skills-fetch";
import {
	assertSafeBundleRelativePath,
	isAllowedSkillBundlePath,
	isValidSkillSlug,
	MAX_BUNDLE_FILE_BYTES,
	MAX_BUNDLE_TOTAL_BYTES,
} from "./skills-security";
import { assertPathWithinRoots, isProtectedRoot, publicPath } from "./workspace";

const metadata = [
	".mcp.json",
	".claude-plugin/plugin.json",
	".claude-plugin/marketplace.json",
	"marketplace.json",
	"plugin.json",
	"plugins.json",
	"auth.json",
	"mcp_config.json",
];

export async function resolveInstallRoots(
	ctx: NshHostContext,
	scope: "global" | "project",
	projectCwd?: string,
): Promise<{ baseRoot: string; skillsRoot: string }> {
	if (scope === "global") {
		const baseRoot = resolve(ctx.agentDir);
		await assertNoSymlinkAncestors(baseRoot);
		return { baseRoot, skillsRoot: join(baseRoot, "skills") };
	}
	if (
		typeof projectCwd !== "string" ||
		!projectCwd.trim() ||
		!isAbsolute(projectCwd) ||
		projectCwd.includes("\0")
	) {
		throw new NshHostError("INVALID_ARGS", "projectCwd must be an absolute path when scope is 'project'");
	}
	await assertNoSymlinkAncestors(projectCwd);
	const realCwd = await assertPathWithinRoots(projectCwd, ctx.workspaceRoots);
	const cwdInfo = lstatSync(realCwd, { throwIfNoEntry: false });
	if (!cwdInfo || cwdInfo.isSymbolicLink() || !cwdInfo.isDirectory()) {
		throw new NshHostError("INVALID_PATH", "projectCwd must be an existing directory");
	}
	assertNotProtectedDir(realCwd);
	if (isProtectedRoot(realCwd)) {
		throw new NshHostError("INVALID_PATH", "Protected directory is not allowed for project skills");
	}
	await publicPath(ctx, realCwd, true);
	if (ctx.backend.projectTrust && !ctx.backend.projectTrust.read(realCwd).trusted) {
		throw new NshHostError("UNTRUSTED_PROJECT", "Project directory is not trusted");
	}
	return { baseRoot: realCwd, skillsRoot: join(realCwd, ".pi", "skills") };
}

export function pluginMarker(path: string, subdir: string) {
	const prefix = subdir ? `${subdir}/` : "";
	return path === `${prefix}SKILL.md` || metadata.some((name) => path === `${prefix}${name}`);
}

export function pluginPath(path: string) {
	if (metadata.includes(path)) return true;
	const [folder, slug, ...rest] = path.split("/");
	if (folder === "sidecars" && slug && isValidSkillSlug(slug) && rest.length > 0) {
		return isAllowedSkillBundlePath(rest.join("/")) || rest.join("/") === "sidecar.json";
	}
	return folder === "skills" && !!slug && isValidSkillSlug(slug) && isAllowedSkillBundlePath(rest.join("/"));
}

export async function localPlugin(ctx: NshHostContext, source: string): Promise<FetchedSkillBundle> {
	if (typeof source !== "string" || !source.trim() || source.includes("\0")) {
		throw new NshHostError("INVALID_PATH", "Invalid local plugin path");
	}
	await assertNoSymlinkAncestors(source);
	const root = await assertPathWithinRoots(source, ctx.workspaceRoots);
	const rootInfo = lstatSync(root, { throwIfNoEntry: false });
	if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
		throw new NshHostError("INVALID_PATH", "Local plugin source must be an existing directory");
	}
	assertNotProtectedDir(root);
	if (isProtectedRoot(root)) {
		throw new NshHostError("INVALID_PATH", "Protected directory is not allowed for local plugin");
	}
	await publicPath(ctx, root, true);
	const tree: { path: string; type: string }[] = [];
	async function walk(prefix: string) {
		for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
			if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()))
				throw new NshHostError("INVALID_PATH", "Unsafe plugin entry");
			const path = assertSafeBundleRelativePath(`${prefix}${entry.name}`);
			if (tree.length >= 4096) throw new NshHostError("BUNDLE_TOO_LARGE", "Too many plugin entries");
			tree.push({ path, type: entry.isDirectory() ? "tree" : "blob" });
			if (entry.isDirectory() && ["skills", ".claude-plugin", "sidecars"].includes(path.split("/")[0] ?? ""))
				await walk(`${path}/`);
		}
	}
	await walk("");
	if (!tree.some((entry) => entry.type === "blob" && metadata.includes(entry.path)))
		throw new NshHostError("INVALID_ARGS", "Expected plugin manifest or MCP config");
	const { selected, skippedUnsupported } = selectTreeEntries(tree, "");
	for (const entry of tree)
		if (entry.type === "tree" && ["hooks", "commands", "agents"].includes(entry.path))
			skippedUnsupported.push(`${entry.path}/`);
	const files = [];
	let remaining = MAX_BUNDLE_TOTAL_BYTES;
	for (const { relPath } of selected) {
		const path = join(root, relPath);
		await assertNoSymlinkAncestors(path);
		const handle = await open(
			path,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
		try {
			const stat = await handle.stat();
			const maxAllowed = Math.min(remaining, MAX_BUNDLE_FILE_BYTES);
			if (!stat.isFile()) throw new NshHostError("INVALID_PATH", "Plugin entry is not a regular file");
			if (stat.size > maxAllowed) throw new NshHostError("BUNDLE_TOO_LARGE", "Invalid plugin file size");
			const chunks: Buffer[] = [];
			let totalRead = 0;
			const buf = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, maxAllowed + 1)));
			for (;;) {
				const { bytesRead } = await handle.read(buf, 0, buf.length, null);
				if (bytesRead === 0) break;
				totalRead += bytesRead;
				if (totalRead > maxAllowed)
					throw new NshHostError("BUNDLE_TOO_LARGE", "Plugin file grew beyond allowed limit");
				chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
			}
			const content = Buffer.concat(chunks, totalRead);
			remaining -= content.byteLength;
			files.push(makeFileEntry(relPath, content));
		} finally {
			await handle.close();
		}
	}
	return { files, skippedUnsupported, sourceUrl: "local-plugin", subdirPath: "." };
}
