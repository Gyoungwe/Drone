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
import { assertNoSymlinkAncestors, isProtectedPath, isPrototypeKey } from "./settings-guards";
import type { UsageStatsSnapshot } from "./settings-usage-heatmap";
import { createSkillInstaller } from "./skills-install";
import { isValidSkillSlug } from "./skills-security";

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
	const roots: Array<{ dir: string; source: "global" | "project" }> = [
		{ dir: join(ctx.agentDir, "skills"), source: "global" },
	];
	if (ctx.backend.projectTrust?.read(ctx.defaultCwd).trusted) {
		roots.push({ dir: join(ctx.defaultCwd, ".pi", "skills"), source: "project" });
	}
	const found = new Map<string, "global" | "project">();
	for (const { dir: root, source } of roots) {
		await assertNoSymlinkAncestors(root);
		if (isProtectedPath(root) || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) continue;
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (!entry.isDirectory() || !isValidSkillSlug(entry.name) || BUNDLED_KEYS.has(entry.name)) continue;
			const file = join(root, entry.name, "SKILL.md");
			if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
			const realFile = realNative(file);
			if (
				loaded.some(
					({ skill }) =>
						skill?.name === entry.name &&
						(skill.source === "builtin" ||
							skill.source.startsWith("npm:") ||
							BUNDLED_KEYS.has(skill.source) ||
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
		const idleDays = item.lastUsedAt ? Math.floor((nowMs - Date.parse(item.lastUsedAt)) / MS_PER_DAY) : null;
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
		for (const { id, name, enabled, usageCount, lastUsedAt } of hydrateMcp(
			mcpSettings(ctx.agentDir).list().map(formatMcpEntry),
			stats,
		)) {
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
	const { kind, id, action } = (raw ?? {}) as Record<string, unknown>;
	if (
		typeof id !== "string" ||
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
