import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { BUNDLED_EXTENSIONS } from "../../extensions/bundled";
import { mcpSettings } from "../../session-engine/mcp-settings";
import {
	type IntegrationToggleEntry,
	type NshHostContext,
	NshHostError,
	type UsageCleanupCandidate,
} from "../types";
import { formatMcpEntry } from "./acp-detect";
import {
	assertNoSymlinkAncestors,
	isProtectedPath,
	isPrototypeKey,
	isWithinDirectory,
} from "./settings-guards";
import type { UsageStatsSnapshot } from "./settings-usage-heatmap";
import { createSkillInstaller } from "./skills-install";
import { isValidSkillSlug } from "./skills-security";
import { isProtectedRoot } from "./workspace";

const BUNDLED_KEYS: ReadonlySet<string> = new Set(BUNDLED_EXTENSIONS.map((ext) => ext.key));
const IDLE_THRESHOLD_DAYS = 30;
const MS_PER_DAY = 86_400_000;

function realNative(targetPath: string): string {
	const fn = realpathSync.native ?? realpathSync;
	try {
		return fn(targetPath);
	} catch {
		return targetPath;
	}
}

export function hydrateMcp(entries: IntegrationToggleEntry[], stats: UsageStatsSnapshot) {
	return entries.map((entry) => {
		const records = [stats.mcp, stats.connectors].flatMap((bucket) =>
			Object.hasOwn(bucket, entry.id) ? [bucket[entry.id]] : [],
		);
		return {
			...entry,
			usageCount: records.reduce((sum, item) => sum + (item?.count ?? 0), 0),
			lastUsedAt:
				records
					.map((item) => item?.lastUsedAt)
					.filter(Boolean)
					.sort()
					.at(-1) ?? null,
		};
	});
}

async function externalSkills(ctx: NshHostContext): Promise<Map<string, "global" | "project">> {
	const loaded = (await ctx.backend.sessions?.listSlashCommandsForCwd?.(ctx.defaultCwd)) ?? [];
	const rawExtRoots = [...(ctx.extensionRoots ?? []), join(ctx.agentDir, "npm")];
	const extRoots = [...new Set([...rawExtRoots, ...rawExtRoots.map(realNative)])];
	const roots: Array<{ dir: string; source: "global" | "project" }> = [
		{ dir: join(ctx.agentDir, "skills"), source: "global" },
	];
	if (
		!isProtectedRoot(ctx.defaultCwd) &&
		!isProtectedPath(ctx.defaultCwd) &&
		ctx.backend.projectTrust?.read(ctx.defaultCwd).trusted
	) {
		roots.push({ dir: join(ctx.defaultCwd, ".pi", "skills"), source: "project" });
	}
	const found = new Map<string, "global" | "project">();
	for (const { dir: root, source } of roots) {
		await assertNoSymlinkAncestors(root);
		if (isProtectedPath(root) || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) continue;
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (!entry.isDirectory() || !isValidSkillSlug(entry.name) || BUNDLED_KEYS.has(entry.name)) continue;
			const skillDir = join(root, entry.name);
			if (isProtectedPath(skillDir)) continue;
			const file = join(skillDir, "SKILL.md");
			if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
			const realFile = realNative(file);
			if (
				loaded.some(
					({ skill }) =>
						skill?.name === entry.name &&
						(skill.source === "builtin" ||
							skill.source.startsWith("npm:") ||
							BUNDLED_KEYS.has(skill.source) ||
							(skill.path &&
								extRoots.some((extRoot) => isWithinDirectory(realNative(skill.path), extRoot))) ||
							realNative(skill.path) !== realFile),
				)
			) {
				continue;
			}
			if (!found.has(entry.name)) found.set(entry.name, source);
		}
	}
	return found;
}

export async function candidates(ctx: NshHostContext, stats: UsageStatsSnapshot) {
	const result: UsageCleanupCandidate[] = [];
	const nowMs = Date.now();
	function consider(item: Omit<UsageCleanupCandidate, "idleDays" | "removable">) {
		const parsedMs = item.lastUsedAt ? Date.parse(item.lastUsedAt) : Number.NaN;
		const idleDays = Number.isFinite(parsedMs)
			? Math.max(0, Math.floor((nowMs - parsedMs) / MS_PER_DAY))
			: null;
		if (!item.usageCount || (idleDays !== null && idleDays >= IDLE_THRESHOLD_DAYS)) {
			result.push({ ...item, idleDays, removable: true });
		}
	}
	for (const [id, source] of await externalSkills(ctx)) {
		const rec = Object.hasOwn(stats.skills, id) ? stats.skills[id] : undefined;
		consider({
			id,
			name: id,
			source,
			kind: "skill",
			enabled: true,
			usageCount: rec?.count ?? 0,
			lastUsedAt: rec?.lastUsedAt ?? null,
		});
	}
	const file = join(ctx.agentDir, "mcp.json");
	await assertNoSymlinkAncestors(file);
	if (!isProtectedPath(file)) {
		let mcpEntries: IntegrationToggleEntry[] = [];
		try {
			mcpEntries = mcpSettings(ctx.agentDir).list().map(formatMcpEntry);
		} catch {
			mcpEntries = [];
		}
		for (const { id, name, enabled, usageCount, lastUsedAt } of hydrateMcp(mcpEntries, stats)) {
			if (!isPrototypeKey(id)) {
				consider({ id, name, source: "mcp.json", enabled, usageCount, lastUsedAt, kind: "mcp" });
			}
		}
	}
	return result.sort(
		(left, right) =>
			Number(Boolean(left.usageCount)) - Number(Boolean(right.usageCount)) ||
			(right.idleDays ?? 0) - (left.idleDays ?? 0) ||
			left.id.localeCompare(right.id),
	);
}

export async function cleanup(ctx: NshHostContext, raw: unknown, stats: UsageStatsSnapshot) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_ARGS", "Not an idle external capability");
	}
	const { kind, id, action } = raw as Record<string, unknown>;
	if (
		(kind !== "skill" && kind !== "mcp") ||
		typeof id !== "string" ||
		(kind === "skill" ? !isValidSkillSlug(id) : isPrototypeKey(id)) ||
		(action !== "remove" && action !== "disable") ||
		!(await candidates(ctx, stats)).some((item) => item.id === id && item.kind === kind)
	) {
		throw new NshHostError("INVALID_ARGS", "Not an idle external capability");
	}
	if (kind === "skill") {
		if (action === "disable") {
			throw new NshHostError("UNSUPPORTED", "Pi does not support disabling individual skills");
		}
		await createSkillInstaller(ctx).removeSkill({ id });
	} else {
		const api = mcpSettings(ctx.agentDir);
		if (action === "disable") api.toggle(id, false);
		else api.remove(id);
		const saved = api.list().find((server) => server.name === id);
		if (action === "disable" ? saved?.config.enabled !== false : Boolean(saved)) {
			throw new NshHostError("WRITE_FAILED", "MCP cleanup verification failed");
		}
		await ctx.backend.sessions?.reloadMcpSessions?.();
	}
	return { ok: true, kind, id, action };
}
