import {
	type CatalogPackage,
	type ConfiguredPackageInfo,
	MCP_PRESETS,
	type McpConfigSnapshot,
	type McpPresetId,
	npmPackageName,
} from "@drone/shared";
import type { Language } from "../../i18n";
import type { Category } from "./capability-items";

/** 精选推荐的一行：MCP 预设或 pi.dev 目录里的扩展包。 */
export interface RecItem {
	id: string;
	category: Category;
	name: string;
	type: string;
	description: string;
	added: boolean;
	install: { kind: "preset"; id: McpPresetId } | { kind: "package"; name: string };
}

export function buildRecommended(
	mcpConfig: McpConfigSnapshot | null,
	catalog: readonly CatalogPackage[],
	configured: readonly ConfiguredPackageInfo[] | null,
	language: Language,
): RecItem[] {
	const servers = new Set((mcpConfig?.servers ?? []).filter((s) => !s.disabled).map((s) => s.name));
	const packages = new Set((configured ?? []).map((p) => npmPackageName(p.source) ?? p.source));
	const presets = MCP_PRESETS.map<RecItem>((preset) => ({
		id: `preset:${preset.id}`,
		category: "mcp",
		name: preset.label[language],
		type: preset.license ? `MCP · ${preset.packageName} · ${preset.license}` : `MCP · ${preset.packageName}`,
		description: preset.description[language],
		added: servers.has(preset.name),
		install: { kind: "preset", id: preset.id },
	}));
	const extensions = catalog
		.filter((pkg) => pkg.types.includes("extension"))
		.map<RecItem>((pkg) => ({
			id: `package:${pkg.name}`,
			category: "plugin",
			name: pkg.name,
			type: `npm · ${pkg.author}`,
			description: pkg.description,
			added: packages.has(pkg.name),
			install: { kind: "package", name: pkg.name },
		}));
	return [...presets, ...extensions];
}
