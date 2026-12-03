import {
	type DroneToolMeta,
	describeToolActivity,
	matchToolFamily,
	readDroneToolMeta,
	type ToolActivity,
	type ToolFamilyMeta,
	type ToolReplayPolicy,
} from "@drone/shared";

/**
 * 工具清单（挂钩 1，后端侧）。
 *
 * 数据来源只有一个：扩展在 `pi.registerTool({ ..., drone })` 时的声明。后端经
 * `session.getToolDefinition(name)` 读到原样保存的注册对象；工具家族（MCP 服务器前缀等）
 * 由会话句柄直接暴露工具声明；没有会话句柄的调用使用 CORE_TOOL_META。
 * First-party `.pi` modules keep their manifest in the injected runtime and
 * publish immutable registration records through a versioned process event.
 * This adapter only caches those records for no-session callers.
 */
export interface ToolDefinitionSource {
	getAllTools?(): { name: string }[];
	getToolDefinition?(name: string): unknown;
}

/** 核心工具的默认元数据：这些不是扩展，由宿主自己声明。 */
export const CORE_TOOL_META: Readonly<Record<string, DroneToolMeta>> = Object.freeze({
	read: { readOnly: true, recoverySafe: false },
	show_image: { readOnly: true },
	set_status: { readOnly: true, recoverySafe: true },
});

/** 核心通用活动文案：与领域无关的联网 / 抓取动作，不属于任何扩展。 */
const CORE_ACTIVITIES: { test: (name: string) => boolean; activity: ToolActivity }[] = [
	{
		test: (name) => name === "web_search" || name.includes("web_search") || name.includes("web-search"),
		activity: {
			text: "正在联网检索相关研究…",
			phase: "web-search",
			verb: "正在联网搜索",
			queryKeys: ["query", "q", "search", "text"],
		},
	},
	{
		test: (name) => name === "fetch_content" || name.includes("fetch"),
		activity: {
			text: "正在读取并核对原始来源…",
			phase: "reading",
			verb: "正在读取来源",
			queryKeys: ["url", "target", "path"],
		},
	},
];

export const TOOL_MANIFEST_EVENT = "drone:tool-manifest/v1" as const;
export const TOOL_MANIFEST_REQUEST_EVENT = "drone:tool-manifest/request/v1" as const;

export interface VersionedEventBus {
	on(event: string, listener: (payload: unknown) => void): unknown;
	emit?(event: string, payload?: unknown): unknown;
}

type ToolManifestRegistration = { version: 1; name: string; meta: unknown };
const registeredTools = new Map<string, unknown>();
const registeredFamilies = new Map<string, unknown>();

function acceptRegistration(payload: unknown): void {
	if (!payload || typeof payload !== "object") return;
	const registration = payload as Partial<ToolManifestRegistration>;
	if (registration.version !== 1 || typeof registration.name !== "string") return;
	registeredTools.set(registration.name, registration.meta);
	const families = (registration.meta as { families?: unknown[] } | null)?.families;
	if (!Array.isArray(families)) return;
	for (const family of families) {
		const match = (family as { match?: unknown } | null)?.match;
		if (typeof match === "string" && match) {
			const familyRecord = family && typeof family === "object" ? family : {};
			registeredFamilies.set(match.toLowerCase(), { ...familyRecord, owner: registration.name });
		}
	}
}

/**
 * Attach the backend collector to a session's Pi event bus. Dynamic first-party
 * extensions load before inline factories, so the request/replay handshake is
 * required to recover declarations emitted during extension initialization.
 */
export function bindToolManifestEvents(events: VersionedEventBus | undefined): () => void {
	if (!events?.on) return () => {};
	events.on(TOOL_MANIFEST_EVENT, acceptRegistration);
	void events.emit?.(TOOL_MANIFEST_REQUEST_EVENT, { version: 1 });
	return () => {};
}

// Compatibility collector for CLI/tests that provide a minimal Pi object
// without a host event bus. New desktop sessions use bindToolManifestEvents.
process.on(TOOL_MANIFEST_EVENT, acceptRegistration);

/** 运行时 .mjs 侧登记的工具家族（MCP 服务器前缀等），已规范化。 */
export function bridgedToolFamilies(): ToolFamilyMeta[] {
	const result: ToolFamilyMeta[] = [];
	for (const raw of registeredFamilies.values()) {
		const meta = readDroneToolMeta({ drone: { families: [raw] } });
		if (meta?.families?.[0]) result.push(meta.families[0]);
	}
	return result;
}

/** 运行时 .mjs 侧登记的单个工具元数据（会话句柄不可用时的后备）。 */
export function bridgedToolMeta(name: string): DroneToolMeta | undefined {
	const raw = registeredTools.get(name);
	return raw ? readDroneToolMeta({ drone: raw }) : undefined;
}

export class ToolManifest {
	private readonly cache = new Map<string, DroneToolMeta | undefined>();
	private familyCache?: ToolFamilyMeta[];

	constructor(private readonly source?: ToolDefinitionSource) {}

	/** 工具元数据：注册声明 → 运行时桥 → 核心默认；均无则 undefined。 */
	meta(name: string): DroneToolMeta | undefined {
		if (this.source && this.cache.has(name)) return this.cache.get(name);
		let meta: DroneToolMeta | undefined;
		try {
			meta = readDroneToolMeta(this.source?.getToolDefinition?.(name));
		} catch {
			meta = undefined;
		}
		meta ??= bridgedToolMeta(name) ?? CORE_TOOL_META[name];
		if (this.source) this.cache.set(name, meta);
		return meta;
	}

	families(): ToolFamilyMeta[] {
		if (this.familyCache) return this.familyCache;
		const declared: ToolFamilyMeta[] = [];
		for (const tool of this.source?.getAllTools?.() ?? [])
			for (const family of this.meta(tool.name)?.families ?? []) declared.push(family);
		const seen = new Set(declared.map((f) => f.match));
		const families = [...declared, ...bridgedToolFamilies().filter((f) => !seen.has(f.match))];
		// 无会话来源时（全局清单）不缓存：扩展可能在之后才登记家族
		if (this.source) this.familyCache = families;
		return families;
	}

	family(name: string, args?: unknown): ToolFamilyMeta | undefined {
		return matchToolFamily(this.families(), name, args);
	}

	recoverySafe(name: string): boolean {
		return this.meta(name)?.recoverySafe === true;
	}

	/**
	 * 中断后的重放策略：显式 `replay` 声明优先；其次 recoverySafe / readOnly 为 true 视为 safe；
	 * 未声明的工具一律 unsafe（宁可报“可能已部分执行”，也不重复导入、写入或下载）。
	 */
	replayPolicy(name: string): ToolReplayPolicy {
		return replayPolicyOf(this.meta(name));
	}

	/** 宿主状态条文案：声明 → 家族 → 核心通用活动；均无则 null。 */
	activity(name: string, args?: unknown): ToolActivity | null {
		if (typeof name !== "string" || !name) return null;
		const declared = this.meta(name)?.activity;
		if (declared) return declared;
		const family = this.family(name, args)?.activity;
		if (family) return family;
		return coreActivity(name);
	}

	/** 子代理可观察动作文案（含参数里的检索对象）。 */
	describe(name: string, args: Record<string, unknown>): string | null {
		const activity = this.activity(name, args);
		return activity ? describeToolActivity(activity, args) : null;
	}
}

export function coreActivity(name: string): ToolActivity | null {
	const lower = name.toLowerCase();
	return CORE_ACTIVITIES.find((entry) => entry.test(lower))?.activity ?? null;
}

/** 无会话句柄时的全局清单（只看运行时桥 + 核心默认）。 */
export const globalToolManifest = new ToolManifest();

/** 纯函数版本，便于在没有会话句柄时（重开前的会话修复）使用。 */
export function replayPolicyOf(meta: DroneToolMeta | undefined): ToolReplayPolicy {
	if (meta?.replay) return meta.replay;
	return meta?.recoverySafe === true || meta?.readOnly === true ? "safe" : "unsafe";
}
