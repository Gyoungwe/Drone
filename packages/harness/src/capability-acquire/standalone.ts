export type CapabilityInstallStatus =
	| "written"
	| "pending_reload"
	| "registered"
	| "failed"
	| "standalone_manual";

const BLOCKED_VENDOR_RE = /(?:^|[\s/:@._-])augmented-nature(?:$|[\s/:@._-])/iu;
const SAFE_SERVER_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const STANDALONE_REGISTRIES: readonly [kind: "skill" | "mcp", name: string, url: string][] = [
	["skill", "K-Dense Scientific Skills", "https://github.com/K-Dense-AI/scientific-agent-skills"],
	["skill", "ToolUniverse Skills", "https://github.com/mims-harvard/ToolUniverse"],
	["skill", "DeepMind Science Skills", "https://github.com/google-deepmind/science-skills"],
	["mcp", "BioContext Registry", "https://biocontext.ai/"],
	["mcp", "GitHub MCP Registry", "https://github.com/mcp"],
];

export const isBlockedVendor = (fields: readonly (string | null | undefined)[]): boolean =>
	fields.some((f) => typeof f === "string" && BLOCKED_VENDOR_RE.test(f));

export const makeCancelledProposeDetails = (
	proposalType: string,
	targetId: string,
	message?: string,
): Record<string, unknown> => ({
	proposed: true,
	applied: false,
	cancelled: true,
	errorCode: "CANCELLED",
	error: "CANCELLED",
	muted: false,
	reloaded: false,
	pendingReload: false,
	proposalType,
	targetId,
	message: message || "Operation cancelled",
});

const trimHyphens = (raw: string): string =>
	raw
		.replaceAll(/^-+|-+$/g, "")
		.slice(0, 64)
		.replaceAll(/-+$/g, "");

export function resolveMcpServerName(rawId?: string, rawName?: string): string {
	const [id, name] = [(rawId ?? "").trim(), (rawName ?? "").trim()];
	if (
		(!id && !name) ||
		id.includes("..") ||
		name.includes("..") ||
		PROTO_KEYS.has(id) ||
		PROTO_KEYS.has(name)
	) {
		throw new Error("Invalid MCP server name");
	}
	if (name && SAFE_SERVER_RE.test(name)) return name;
	const slug = (s: string) =>
		trimHyphens(
			s
				.trim()
				.toLowerCase()
				.replaceAll(/[^a-z0-9-]+/g, "-"),
		);
	const raw = id
		? SAFE_SERVER_RE.test(id)
			? id
			: SAFE_ID_RE.test(id)
				? id.toLowerCase().replaceAll(".", "-")
				: slug(id)
		: slug(name);
	const normalized = trimHyphens(raw);
	if (!normalized || !SAFE_SERVER_RE.test(normalized) || PROTO_KEYS.has(normalized)) {
		throw new Error("Invalid MCP server name");
	}
	return normalized;
}

export function buildInstallDetails(
	action: "install_skill" | "install_mcp",
	result: Record<string, unknown>,
	reloadDeferred: boolean,
	failureReason?: string,
	registeredTools?: readonly string[],
): Record<string, unknown> {
	if (action === "install_skill" && (result.blocked || result.previewOnly)) return result;
	const name = action === "install_mcp" && typeof result.serverName === "string" ? result.serverName : "";
	const ns = name
		.trim()
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/gu, "_")
		.replaceAll(/^_+|_+$/gu, "");
	const count =
		ns && registeredTools
			? registeredTools.filter((n) => n.toLowerCase().startsWith(`mcp__${ns}__`)).length
			: 0;
	const status: CapabilityInstallStatus = failureReason
		? "failed"
		: reloadDeferred
			? "pending_reload"
			: count > 0
				? "registered"
				: "written";
	const reloadMessage = failureReason
		? `Configuration saved, but hot reload failed: ${failureReason}`
		: status === "pending_reload"
			? "Configuration saved; hot reload will take effect automatically at the end of this turn or before the next turn—no restart needed."
			: status === "registered"
				? `Configuration saved and registered ${count} tool(s).`
				: "Configuration saved; waiting for tool registration.";
	return {
		...result,
		status,
		...(action === "install_mcp" ? { registeredToolCount: count } : {}),
		...(failureReason ? { failureReason } : {}),
		reloadStatus: reloadDeferred ? ("deferred" as const) : ("reloaded" as const),
		reloadMessage,
	};
}

export function standaloneFallback(
	action: "search" | "install_skill" | "install_mcp",
	opts: Record<string, unknown>,
): Record<string, unknown> {
	if (action === "search") {
		const [query, kind] = [String(opts.query), String(opts.kind)];
		const registries = [
			...(kind === "mcp"
				? []
				: [{ kind: "skill", name: "skills.sh", url: `https://skills.sh/?q=${encodeURIComponent(query)}` }]),
			...STANDALONE_REGISTRIES.filter(([k]) => kind === "all" || k === kind).map(([k, name, url]) => ({
				kind: k,
				name,
				url,
			})),
		];
		return {
			status: "standalone_manual",
			action,
			query,
			kind,
			registries,
			commands: ["pi install <git-url>"],
		};
	}
	if (action === "install_skill") {
		const [source, scope, cwd] = [String(opts.source), String(opts.scope), String(opts.cwd)];
		const slug =
			(typeof opts.slug === "string" && opts.slug.trim()) ||
			source.split("@")[1]?.trim() ||
			source
				.split("/")
				.pop()
				?.replace(/\.git$/iu, "") ||
			"custom-skill";
		const targetPath = scope === "project" ? `${cwd}/.pi/skills/${slug}` : `~/.pi/agent/skills/${slug}`;
		return {
			status: "standalone_manual",
			action,
			source,
			slug,
			scope,
			targetPath,
			commands: [`pi install ${source}`, `git clone ${source} ${targetPath}`],
			note: "Review SKILL.md and any executable scripts before installing manually.",
		};
	}
	const serverName = String(opts.serverName);
	const exposure = opts.exposure === "codemode" ? "codemode" : "deferred";
	const entry =
		opts.transport === "streamable-http"
			? { url: String(opts.url ?? ""), exposure }
			: {
					command: String(opts.command ?? ""),
					...(Array.isArray(opts.args) && opts.args.length ? { args: opts.args } : {}),
					...(opts.env && Object.keys(opts.env as Record<string, string>).length ? { env: opts.env } : {}),
					exposure,
				};
	return {
		status: "standalone_manual",
		action,
		serverName,
		exposure,
		configPath: "~/.pi/agent/mcp.json",
		mcpConfigSnippet: { mcpServers: { [serverName]: entry } },
		commands: ["pi mcp"],
	};
}
