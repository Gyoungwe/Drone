import type { ParsedLegacyFields } from "./definition";

/**
 * 旧逐行写法（base 0ca0fa40 `tools/subagent/agents.ts` 的解析器，逐字搬来）：头里没有有效 `id:` 的
 * 定义文件，name / description / tools / model / mcp / mcpServers 一律按这里读，结果与升级前逐字段相同。
 */
function stripInlineComment(value: string): string {
	let quote: string | undefined;
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if ((char === '"' || char === "'") && value[i - 1] !== "\\") {
			quote = quote === char ? undefined : (quote ?? char);
		}
		if (char === "#" && !quote && (i === 0 || /\s/.test(value[i - 1] ?? ""))) return value.slice(0, i).trim();
	}
	return value.trim();
}

export function parseLegacyScalar(value: string): string {
	const clean = stripInlineComment(value).trim();
	if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
		return clean.slice(1, -1).trim();
	}
	return clean;
}

function parseTools(value: string): string[] {
	const clean = stripInlineComment(value).trim();
	const inner = clean.startsWith("[") && clean.endsWith("]") ? clean.slice(1, -1) : clean;
	return inner
		.split(",")
		.map((item) => parseLegacyScalar(item))
		.filter(Boolean);
}

export interface LegacyHeader {
	metadata: Map<string, string>;
	body: string;
}

/** 旧规则找头：首行（trim 后）是 `---`，到下一个 `---` 行为止；逐行 `key: value`，其余行跳过。 */
export function readLegacyHeader(content: string): LegacyHeader | undefined {
	const lines = content.split(/\r?\n/);
	if (lines[0]?.trim() !== "---") return undefined;
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
	if (end < 0) return undefined;
	const metadata = new Map<string, string>();
	for (const line of lines.slice(1, end)) {
		const match = line.match(/^([A-Za-z][\w-]*)\s*:\s*(.*)$/);
		if (match) metadata.set(match[1] ?? "", match[2] ?? "");
	}
	return {
		metadata,
		body: lines
			.slice(end + 1)
			.join("\n")
			.trim(),
	};
}

/** 旧字段；没有名字时返回 undefined（旧解析器整份丢弃）。 */
export function legacyDefinitionFields(header: LegacyHeader): ParsedLegacyFields | undefined {
	const { metadata } = header;
	const name = parseLegacyScalar(metadata.get("name") ?? "");
	if (!name) return undefined;
	const mcpRaw = parseLegacyScalar(metadata.get("mcp") ?? "") || undefined;
	const mcpServersRaw = metadata.get("mcpServers") ?? metadata.get("mcp-servers");
	const mcpServers = mcpServersRaw ? parseTools(mcpServersRaw) : undefined;
	return {
		name,
		description: parseLegacyScalar(metadata.get("description") ?? ""),
		tools: parseTools(metadata.get("tools") ?? "read"),
		model: parseLegacyScalar(metadata.get("model") ?? "") || undefined,
		mcpAccess: mcpRaw === "none" || mcpRaw === "read-local" ? mcpRaw : undefined,
		...(mcpServers?.length ? { mcpServers } : {}),
		systemPrompt: header.body,
	};
}
