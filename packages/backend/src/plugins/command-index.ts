import type {
	PluginCatalogPackDto,
	PluginCommandDto,
	PluginMcpServerDto,
	PluginsCatalogInput,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type { DronePluginManifest } from "./manifest";
import { SCIENCE_PACKS, type SciencePackDefinition } from "./science-packs";
import { getScienceSkillLabel } from "./science-skill-labels";

export interface IndexedPluginCommand {
	readonly command: string;
	readonly pluginKey: string;
	readonly installId?: string;
	readonly enabled: boolean;
	readonly dto: PluginCommandDto;
}

export interface CommandResolution {
	readonly command: string;
	readonly matches: readonly IndexedPluginCommand[];
	readonly conflict: boolean;
}

export interface CommandIndexSource {
	readonly pluginKey: string;
	readonly installId?: string;
	readonly enabled: boolean;
	readonly commands: readonly PluginCommandDto[];
}

export function normalizeCommandName(raw: string): string {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return "";
	return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export class PluginCommandIndex {
	private readonly byCommand = new Map<string, IndexedPluginCommand[]>();

	constructor(sources?: readonly CommandIndexSource[]) {
		if (sources) {
			this.rebuild(sources);
		} else {
			this.rebuild(
				SCIENCE_PACKS.map((pack) => ({
					pluginKey: pack.pluginKey,
					enabled: false,
					commands: pack.commands,
				})),
			);
		}
	}

	rebuild(sources: readonly CommandIndexSource[]): void {
		this.byCommand.clear();
		for (const source of sources) {
			for (const cmd of source.commands) {
				const normalized = normalizeCommandName(cmd.name);
				if (!normalized) continue;
				const list = this.byCommand.get(normalized) ?? [];
				list.push({
					command: normalized,
					pluginKey: source.pluginKey,
					...(source.installId ? { installId: source.installId } : {}),
					enabled: source.enabled,
					dto: { ...cmd, name: normalized },
				});
				this.byCommand.set(normalized, list);
			}
		}
	}

	resolve(
		rawCommand: string,
		options?: { readonly onlyEnabled?: boolean; readonly pluginKey?: string },
	): CommandResolution {
		const normalized = normalizeCommandName(rawCommand);
		const all = this.byCommand.get(normalized) ?? [];
		const filtered = all.filter((entry) => {
			if (options?.onlyEnabled && !entry.enabled) return false;
			if (options?.pluginKey && entry.pluginKey !== options.pluginKey) return false;
			return true;
		});
		return {
			command: normalized,
			matches: filtered,
			conflict: filtered.length > 1,
		};
	}

	listAll(options?: { readonly onlyEnabled?: boolean }): readonly IndexedPluginCommand[] {
		const out: IndexedPluginCommand[] = [];
		for (const entries of this.byCommand.values()) {
			for (const entry of entries) {
				if (options?.onlyEnabled && !entry.enabled) continue;
				out.push(entry);
			}
		}
		return out.sort((a, b) => a.command.localeCompare(b.command));
	}
}

export function toPackMcpDtos(pack: SciencePackDefinition): readonly PluginMcpServerDto[] {
	return pack.mcpServers.map((s) => ({
		id: s.id,
		transport: s.transport,
		exposure: s.exposure,
		state: "idle",
		...(s.provider ? { provider: s.provider } : {}),
		...(s.url ? { url: s.url } : {}),
		...(s.command ? { command: s.command } : {}),
		...(s.args ? { args: s.args } : {}),
		toolCount: 0,
		toolsLoaded: false,
	}));
}

function packRequiresAccount(pack: SciencePackDefinition): boolean {
	return pack.requiresAccount === true || pack.providers.some((p) => p.required);
}

export function filterCatalogPacks(
	installedByKey: ReadonlyMap<string, string>,
	input?: PluginsCatalogInput,
): readonly PluginCatalogPackDto[] {
	const q = input?.query?.trim().toLowerCase() ?? "";
	const cat = input?.category?.trim().toLowerCase() ?? "";
	return SCIENCE_PACKS.filter((pack) => {
		if (cat && !pack.category.some((c) => c.toLowerCase().includes(cat)) && pack.packId !== cat) return false;
		if (input?.requiresAccount === false && packRequiresAccount(pack)) return false;
		if (input?.hasViews === true && pack.views.length === 0) return false;
		if (!q) return true;
		const hay = [
			pack.packId,
			...pack.name,
			...pack.category,
			...pack.description,
			pack.sourcesSummary,
			pack.sourceDisplay,
			...pack.commands.map((c) => c.name),
			...pack.skills,
		]
			.join(" ")
			.toLowerCase();
		return hay.includes(q);
	}).map((pack) => ({
		packId: pack.packId,
		pluginKey: pack.pluginKey,
		sourceKey: pack.sourceKey,
		iconIndex: pack.iconIndex,
		name: pack.name,
		category: pack.category,
		description: pack.description,
		sourcesSummary: pack.sourcesSummary,
		sourceDisplay: pack.sourceDisplay,
		version: pack.version,
		license: pack.license,
		prompts: pack.prompts,
		promptItems: pack.promptItems,
		commands: pack.commands,
		skillCount: pack.skills.length,
		mcpCount: pack.mcpServers.length,
		viewCount: pack.views.length,
		requiresAccount: packRequiresAccount(pack),
		installed: installedByKey.has(pack.pluginKey),
		...(installedByKey.has(pack.pluginKey) ? { installId: installedByKey.get(pack.pluginKey) } : {}),
	}));
}

export function buildBuiltinPackManifest(pack: SciencePackDefinition): DronePluginManifest {
	const domains = new Set<string>();
	for (const p of pack.providers) for (const d of p.domains) domains.add(d.toLowerCase());
	for (const s of pack.mcpServers) {
		if (!s.url) continue;
		try {
			domains.add(new URL(s.url).hostname.toLowerCase());
		} catch {
			// ignore
		}
	}
	return {
		format: "drone_builtin",
		sourceKind: "builtin_pack",
		sourceKey: pack.sourceKey,
		pluginKey: pack.pluginKey,
		name: pack.packId,
		displayName: pack.name,
		category: pack.category,
		description: pack.description,
		version: pack.version,
		license: pack.license,
		prompts: pack.prompts,
		commands: pack.commands,
		skills: pack.skills.map((id) => {
			const label = getScienceSkillLabel(id);
			return {
				id,
				name: label ? label.name[0] : id,
				relativePath: `skills/${id}`,
				hasScripts: false,
				license: pack.license,
			};
		}),
		providers: pack.providers,
		mcpServers: pack.mcpServers.map((s) => ({
			id: s.id,
			transport: s.transport,
			exposure: s.exposure,
			...(s.url ? { url: s.url } : {}),
			...(s.command ? { command: s.command } : {}),
			...(s.args ? { args: s.args } : {}),
			...(s.provider ? { provider: s.provider } : {}),
			sourcePath: "builtin",
		})),
		sidecars: pack.views.map((v) => ({
			id: v.id,
			name: v.name,
			command: "",
			args: [],
			sourcePath: "builtin",
		})),
		domains: [...domains].sort(),
		executableFiles: [],
		writePermissions: [],
		risks: [],
	};
}
