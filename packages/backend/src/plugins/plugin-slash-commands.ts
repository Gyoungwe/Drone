import type { SlashCommandInfo } from "@gyoungwe/drone-contracts/nsh-protocol";
import { PluginCommandIndex } from "./command-index";
import { computePluginAvailability, PluginRegistryStore } from "./registry";

/**
 * Collects `/commands` from installed plugins enabled in `cwd` so chat slash-command
 * completion (`sessions.listSlashCommands`) exposes all installed science pack commands.
 */
export function collectEnabledPluginSlashCommands(agentDir: string, cwd?: string): SlashCommandInfo[] {
	let doc: ReturnType<PluginRegistryStore["read"]>;
	try {
		doc = new PluginRegistryStore(agentDir).read();
	} catch {
		return [];
	}
	if (doc.plugins.length === 0) return [];

	const sources = doc.plugins
		.filter((rec) => computePluginAvailability(rec, { cwd }).enabledInProject)
		.map((rec) => ({
			pluginKey: rec.pluginKey,
			installId: rec.installId,
			enabled: true,
			commands: rec.manifest.commands,
		}));
	if (sources.length === 0) return [];

	const index = new PluginCommandIndex(sources);
	const out: SlashCommandInfo[] = [];
	const seen = new Set<string>();
	for (const entry of index.listAll({ onlyEnabled: true })) {
		const name = entry.command.replace(/^\/+/u, "").trim();
		if (!name) continue;
		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);

		const [taskZh, taskEn] = entry.dto.task;
		const descPair = entry.dto.description;
		const descZh = descPair?.[0]?.trim() || taskZh.trim();
		const descEn = descPair?.[1]?.trim() || taskEn.trim();
		const description = descZh && descEn && descZh !== descEn ? `${descZh} · ${descEn}` : descZh || descEn;
		const argumentHint = entry.dto.requiresProvider ? `[query] (${entry.dto.requiresProvider})` : "[query]";
		out.push({
			name,
			description,
			source: "prompt",
			argumentHint,
		});
	}
	return out;
}
