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
		meta ??= CORE_TOOL_META[name];
		if (this.source) this.cache.set(name, meta);
		return meta;
	}

	families(): ToolFamilyMeta[] {
		if (this.familyCache) return this.familyCache;
		const declared: ToolFamilyMeta[] = [];
		for (const tool of this.source?.getAllTools?.() ?? [])
			for (const family of this.meta(tool.name)?.families ?? []) declared.push(family);
		if (this.source) this.familyCache = declared;
		return declared;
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
