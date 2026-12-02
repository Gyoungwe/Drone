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

/** 去掉 URL 里的凭据、查询参数与片段，只留协议/主机与路径，避免把密钥发给摘要模型。 */
function sanitizeUrlForBrief(raw: string | undefined, hostOnly = false): string {
	const trimmed = raw?.trim() ?? "";
	if (!trimmed) return "";
	try {
		const parsed = new URL(trimmed);
		return hostOnly ? parsed.hostname : `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	} catch {
		return trimmed.replace(/[?#].*$/u, "");
	}
}

/** 命令只取可执行文件名（不带路径和参数，防止 --api-key / 私密文件路径出境）。 */
function commandBasename(command: string | undefined): string {
	const clean = command?.trim() ?? "";
	if (!clean) return "";
	return clean.split(/[\\/]/u).pop() ?? clean;
}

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
	description: clip(
		`${repo.kind} · ${sanitizeUrlForBrief(repo.source)}${repo.subpath ? ` · ${repo.subpath}` : ""}`,
	),
});

/** 只发作者说明与脱敏后的命令名或主机名，不把启动参数或 URL 凭据/查询串发给摘要模型。 */
export const mcpBriefInput = (server: McpConfigServer | McpManifestServer): ResourceBriefInput => {
	const authored = "description" in server ? (server.description ?? "") : "";
	const safeEndpoint = server.url ? sanitizeUrlForBrief(server.url, true) : commandBasename(server.command);
	return {
		kind: "mcp",
		id: server.name,
		name: server.name,
		description: clip([authored, safeEndpoint].filter(Boolean).join(" · ")),
	};
};

export function pluginName(pkg: ConfiguredPackageInfo, record: PackageSourceRecord | undefined): string {
	return record ? record.packageName : (npmPackageName(pkg.source) ?? pkg.source);
}

/** 插件来源：Git / 本地有安装记录（带提交），npm 就是包来源本身。 */
export function pluginOrigin(pkg: ConfiguredPackageInfo, record: PackageSourceRecord | undefined): string {
	return record
		? `${record.kind} · ${sanitizeUrlForBrief(record.source)}${record.commit ? `@${record.commit.slice(0, 12)}` : ""}`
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
