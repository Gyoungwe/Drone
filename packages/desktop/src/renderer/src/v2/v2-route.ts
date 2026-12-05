import type { AppView } from "../stores/ui";
import type { CognitiveLayer } from "./knowledge/types";

/** V2 主区要显示什么积木。 */
export type V2Route =
	| { kind: "home" }
	| { kind: "conversation" }
	| { kind: "bots" }
	| { kind: "skills" }
	| { kind: "schedule" }
	| { kind: "mobile" }
	| { kind: "hosts" }
	| { kind: "projects" }
	| { kind: "literature" }
	| { kind: "knowledge"; layer: CognitiveLayer };

/**
 * 侧栏导航目的地 → V2 主区。聊天视图：当前会话为空显示主页，已有消息（点了最近会话、或主页刚发出）
 * 显示会话页；V2 没有落脚处的旧视图值也回到聊天。knowledgeLayer = 别处（项目空间）指定的知识页初始层。
 */
export function resolveV2Route(
	view: AppView,
	showEmpty: boolean,
	knowledgeLayer: CognitiveLayer | null = null,
): V2Route {
	if (view === "bots") return { kind: "bots" };
	if (view === "skills") return { kind: "skills" };
	if (view === "schedule") return { kind: "schedule" };
	if (view === "mobile") return { kind: "mobile" };
	if (view === "hosts") return { kind: "hosts" };
	if (view === "projects") return { kind: "projects" };
	if (view === "literature") return { kind: "literature" };
	// 知识库与记忆合成一页（三层：知识库 / Wiki / 记忆）；旧「记忆」入口进同一页的记忆层
	if (view === "knowledge") return { kind: "knowledge", layer: knowledgeLayer ?? "knowledge" };
	if (view === "memory") return { kind: "knowledge", layer: "memory" };
	return showEmpty ? { kind: "home" } : { kind: "conversation" };
}
