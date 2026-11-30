import { homedir } from "node:os";
import { resolve } from "node:path";
import type { MemoryLayer } from "./author";

/**
 * 日常空间（没打开项目时所有会话的固定 cwd）：与 desktop/src/main/daily.ts 的 getDailyDir 同一个位置。
 * 约定里面不放 `.pi` 文件夹（放了会让日常空间需要信任确认），所以这里项目层不可用。
 */
export function dailyWorkspaceDir(home: string = homedir()): string {
	return resolve(home, ".drone", "daily");
}

/** 这个工作目录能不能用项目层记忆：没有工作目录或是日常空间时不能。 */
export function projectLayerAvailable(cwd: string | null | undefined): cwd is string {
	return !!cwd && resolve(cwd) !== dailyWorkspaceDir();
}

export interface PlacementInput {
	/** 待记的内容（以后给决策模型用；确定性实现不看）。 */
	text: string;
	/** 调用方明确指定的层。 */
	requested?: MemoryLayer;
	/** bot 定义里的默认层（T657 解析的 `memory:` 字段）。 */
	botDefault?: MemoryLayer;
	/** 当前有没有可用的项目层（见 projectLayerAvailable）。 */
	projectAvailable: boolean;
}

export interface PlacementDecision {
	layer: MemoryLayer | "skip";
	/** 是否含样本、受试者等敏感信息（含的不能记到全局层）。 */
	sensitive: boolean;
	reason: string;
}

/** 记忆归属判定（可替换的纯函数）：以后的决策模型实现同形，失败时退回 decideMemoryPlacement。 */
export type MemoryPlacementPolicy = (input: PlacementInput) => PlacementDecision;

/**
 * 确定性实现：指定的层优先，其次 bot 定义的默认层，都没有记到项目层；没有项目时只能记到全局层。
 * 敏感信息判定先恒为否（参数留给决策模型那张单）。
 */
export const decideMemoryPlacement: MemoryPlacementPolicy = (input) => {
	return placeByRules(input, false);
};

/** 规则本身（敏感判定作为参数）：含敏感信息的不进全局层，有项目时改记项目层，否则不记。 */
export function placeByRules(input: PlacementInput, sensitive: boolean): PlacementDecision {
	const wanted = input.requested ?? input.botDefault ?? "project";
	const reason = input.requested ? "requested" : input.botDefault ? "bot-default" : "default";
	if (wanted === "global" && sensitive)
		return input.projectAvailable
			? { layer: "project", sensitive, reason: "sensitive" }
			: { layer: "skip", sensitive, reason: "sensitive" };
	if (wanted === "project" && !input.projectAvailable)
		return { layer: "global", sensitive, reason: "no-project" };
	return { layer: wanted, sensitive, reason };
}

/** 出境的只有这两样（加上会话编号用来查权限模式）；记忆正文不出境。 */
export interface PlacementMeta {
	sessionId?: string;
	/** 记忆的类型（memory_save 的 type，memory_note 的 claim）。 */
	kind: string;
	title: string;
}

/**
 * 记忆归属的异步实现（决策模型那一版见 decisions/memory-placement.ts）：只会比 decideMemoryPlacement 更严，
 * 失败时就是它。没有注入时记忆工具直接用 decideMemoryPlacement。
 */
export type MemoryPlacementJudge = (input: PlacementInput, meta: PlacementMeta) => Promise<PlacementDecision>;
