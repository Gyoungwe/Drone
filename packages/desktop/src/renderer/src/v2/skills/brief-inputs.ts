import type {
	ConfiguredPackageInfo,
	McpConfigServer,
	McpManifestServer,
	PackageSourceRecord,
	ResourceBriefInput,
	SkillRepositoryRecord,
} from "@drone/shared";
import { npmPackageName, RESOURCE_BRIEF_SOURCE_MAX } from "@drone/shared";

/**
 * 资源简介薄层的输入：列表行与安装流程用同一组构造函数，键（= 行 id）与原文保持一致。
 * 连接器与宿主工具本来就是宿主写的中文说明，不生成。
 */
const clip = (text: string) => text.trim().slice(0, RESOURCE_BRIEF_SOURCE_MAX);

export const skillBriefInput = (skill: { name: string; description: string }): ResourceBriefInput => ({
	kind: "skill",
	id: skill.name,
	name: skill.name,
	description: clip(skill.description),
});

export const repoBriefInput = (repo: SkillRepositoryRecord): ResourceBriefInput => ({
	kind: "repo",
	id: repo.id,
	name: repo.name,
	description: clip(`${repo.kind} · ${repo.source}${repo.subpath ? ` · ${repo.subpath}` : ""}`),
});

/** 列表里只有启动命令或地址；从清单添加时还带清单自己的说明。 */
export const mcpBriefInput = (server: McpConfigServer | McpManifestServer): ResourceBriefInput => {
	const authored = "description" in server ? (server.description ?? "") : "";
	const launch = [server.command, ...("args" in server ? (server.args ?? []) : []), server.url];
	return {
		kind: "mcp",
		id: server.name,
		name: server.name,
		description: clip([authored, launch.filter(Boolean).join(" ")].filter(Boolean).join(" · ")),
	};
};

export function pluginName(pkg: ConfiguredPackageInfo, record: PackageSourceRecord | undefined): string {
	return record ? record.packageName : (npmPackageName(pkg.source) ?? pkg.source);
}

/** 插件来源：Git / 本地有安装记录（带提交），npm 就是包来源本身。 */
export function pluginOrigin(pkg: ConfiguredPackageInfo, record: PackageSourceRecord | undefined): string {
	return record
		? `${record.kind} · ${record.source}${record.commit ? `@${record.commit.slice(0, 12)}` : ""}`
		: pkg.source;
}

export const pluginBriefInput = (
	pkg: ConfiguredPackageInfo,
	record: PackageSourceRecord | undefined,
	origin: string,
): ResourceBriefInput => ({
	kind: "plugin",
	id: `${pkg.scope}:${pkg.source}`,
	name: pluginName(pkg, record),
	description: clip(origin),
});
