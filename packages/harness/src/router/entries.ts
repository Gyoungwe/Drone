import { closeSync, openSync, readSync } from "node:fs";
import type { Skill, ToolInfo } from "@earendil-works/pi-coding-agent";
import { DOMAIN_IDS } from "@gyoungwe/drone-contracts";
import { fingerprintOf } from "./fingerprint.ts";

type EntryKind = "skill" | "tool" | "mcp" | "connector";
type EntryScope = "user" | "project" | "temporary";

/** One capability as Pi loaded it: a skill, an extension tool, an MCP server or a connector contribution. */
export interface CapabilityEntry {
	key: string;
	kind: EntryKind;
	name: string;
	description: string;
	/** Exact SKILL.md path for skills. */
	path?: string;
	/** Package, extension or server the entry came from. */
	origin: string;
	scope: EntryScope;
	/** Domain the entry declares for itself (skill frontmatter, `domain.<id>` namespace, connector report). */
	declaredDomain?: string;
	/** Skill frontmatter `metadata.pin: true`: listed at level 0 in every turn, like a resident skill. */
	pinned?: boolean;
	/** MCP server exposure mode (`deferred`, `codemode`, or `direct`). */
	exposure?: "deferred" | "codemode" | "direct";
	/** MCP runtime readiness: static mcp.json is `configured`, Pi pending namespace is `pending`, runtime tools are `registered`. */
	readiness?: "configured" | "pending" | "registered";
	/** Tool names behind an MCP server or connector entry, and the tool itself for tool entries. */
	tools: string[];
	fingerprint: string;
}

/** What a connector reports on `drone:capability-index/contribute/v1`. */
export interface ContributedEntry {
	name: string;
	description: string;
	domain?: string;
	tools?: string[];
	origin?: string;
}

/** Pi's built-in core tools are always on; only tools that packages, extensions and MCP bring are indexed. */
const BUILTIN_SOURCE = "builtin";
const MCP_TOOL = /^mcp__([^_].*?)__(.+)$/;
const DOMAIN_NAMESPACE = /^domain\.([a-z0-9-]+)$/;
const FRONTMATTER_PREFIX_BYTES = 4096;

export { fingerprintOf };

/** Normalizes hyphen/underscore MCP server aliases (e.g. `string-mcp` === `string_mcp`). */
export function canonicalMcpServerName(name: string): string {
	return name.trim().toLowerCase().replaceAll(/[-_]+/gu, "_");
}

export function createCapabilityEntry(fields: Omit<CapabilityEntry, "key" | "fingerprint">): CapabilityEntry {
	const fingerprint = fingerprintOf([
		fields.kind,
		fields.name,
		fields.description,
		fields.path ?? "",
		fields.declaredDomain ?? "",
		fields.pinned ? "pin" : "",
		...(fields.exposure ? [fields.exposure] : []),
		...(fields.readiness ? [fields.readiness] : []),
		...fields.tools,
	]);
	return { ...fields, key: `${fields.kind}:${fields.name}`, fingerprint };
}

function frontmatterValue(frontmatter: string, key: string): string | undefined {
	const raw = frontmatter.match(new RegExp(`^\\s*${key}:[ \\t]*(.*?)[ \\t]*$`, "m"))?.[1];
	const value = raw?.replace(/^(["'])(.*)\1$/, "$2").trim();
	return value || undefined;
}

/**
 * Reads `domain:` and `pin:` (top level or under `metadata:`) from a SKILL.md frontmatter without loading the
 * body. Any declared domain is returned as written, so an unknown id is diagnosed instead of dropped.
 */
function readFrontmatterFlags(filePath: string): { declaredDomain?: string; pinned?: boolean } {
	const buffer = Buffer.alloc(FRONTMATTER_PREFIX_BYTES);
	const fd = openSync(filePath, "r");
	try {
		const length = readSync(fd, buffer, 0, buffer.length, 0);
		const head = buffer.subarray(0, length).toString("utf8");
		const frontmatter = head.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
		const pinned = frontmatterValue(frontmatter, "pin") === "true" ? true : undefined;
		return { declaredDomain: frontmatterValue(frontmatter, "domain"), pinned };
	} finally {
		closeSync(fd);
	}
}

export function skillEntries(skills: readonly Skill[]): CapabilityEntry[] {
	return skills.map((skill) =>
		createCapabilityEntry({
			kind: "skill",
			name: skill.name,
			description: skill.description,
			path: skill.filePath,
			origin: skill.sourceInfo.source,
			scope: skill.sourceInfo.scope,
			...readFrontmatterFlags(skill.filePath),
			tools: [],
		}),
	);
}

const exposureOf = (v: ToolInfo["exposure"]): CapabilityEntry["exposure"] =>
	v === "deferred" || v === "codemode" || v === "direct" ? v : undefined;

function mcpServerEntries(tools: readonly ToolInfo[]): CapabilityEntry[] {
	const servers = new Map<string, Omit<CapabilityEntry, "key" | "fingerprint" | "kind" | "readiness">>();
	for (const tool of tools) {
		if (tool.exposure === "hidden") continue;
		const server = tool.name.match(MCP_TOOL)?.[1];
		if (!server) continue;
		const canon = canonicalMcpServerName(server);
		const current = servers.get(canon) ?? {
			name: server,
			description: tool.namespace?.description ?? "",
			tools: [] as string[],
			origin: tool.sourceInfo.source,
			scope: tool.sourceInfo.scope,
			exposure: exposureOf(tool.exposure),
		};
		if (!current.description && tool.namespace?.description) current.description = tool.namespace.description;
		current.exposure ??= exposureOf(tool.exposure);
		if (!current.tools.includes(tool.name)) current.tools.push(tool.name);
		servers.set(canon, current);
	}
	return [...servers.values()].map((server) =>
		createCapabilityEntry({
			kind: "mcp",
			...server,
			readiness: "registered",
			description: server.description || `MCP server ${server.name}`,
		}),
	);
}

/** Extension and package tools, domain-namespaced SDK host tools, plus one entry per MCP server. */
export function toolEntries(tools: readonly ToolInfo[], ownTools: ReadonlySet<string>): CapabilityEntry[] {
	const toolList = tools
		.filter((tool) => {
			if (
				MCP_TOOL.test(tool.name) ||
				ownTools.has(tool.name) ||
				tool.exposure === "hidden" ||
				tool.sourceInfo.source === BUILTIN_SOURCE
			) {
				return false;
			}
			if (tool.sourceInfo.source === "sdk") {
				const declared = tool.namespace?.name.match(DOMAIN_NAMESPACE)?.[1];
				return Boolean(declared && DOMAIN_IDS.has(declared));
			}
			return true;
		})
		.map((tool) =>
			createCapabilityEntry({
				kind: "tool",
				name: tool.name,
				description: tool.description,
				origin: tool.sourceInfo.source,
				scope: tool.sourceInfo.scope,
				declaredDomain: tool.namespace?.name.match(DOMAIN_NAMESPACE)?.[1],
				exposure: exposureOf(tool.exposure),
				tools: [tool.name],
			}),
		);
	return [...toolList, ...mcpServerEntries(tools)];
}

export function connectorEntries(contributed: readonly ContributedEntry[]): CapabilityEntry[] {
	return contributed.map((item) =>
		createCapabilityEntry({
			kind: "connector",
			name: item.name,
			description: item.description,
			origin: item.origin ?? "connector",
			scope: "user",
			declaredDomain: item.domain,
			tools: item.tools ?? [],
		}),
	);
}

export function isContributedEntry(value: unknown): value is ContributedEntry {
	if (typeof value !== "object" || value === null) return false;
	const item = value as Record<string, unknown>;
	return (
		typeof item.name === "string" &&
		typeof item.description === "string" &&
		(item.domain === undefined || typeof item.domain === "string") &&
		(item.tools === undefined ||
			(Array.isArray(item.tools) && item.tools.every((t) => typeof t === "string")))
	);
}
