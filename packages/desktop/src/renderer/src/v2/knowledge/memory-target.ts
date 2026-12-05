import { create } from "zustand";
import { useUiStore } from "../../stores/ui";
import type { CognitiveLayer } from "./types";

interface KnowledgeTargetStore {
	/** 记忆层要看的项目目录；null = 跟随当前会话目录（侧栏进来的默认） */
	cwd: string | null;
	/** 进页时停在哪一层；null = 按入口默认（知识库 / 记忆） */
	layer: CognitiveLayer | null;
	set: (target: { cwd: string | null; layer: CognitiveLayer | null }) => void;
}

/**
 * 「知识与记忆」页从别处跳进来时的目标：项目空间指定本项目与初始层（知识库 / Wiki / 记忆），
 * 离开知识与记忆页即复位，之后从侧栏进来仍跟随当前会话目录、停在默认层。
 */
export const useKnowledgeTarget = create<KnowledgeTargetStore>((set) => ({
	cwd: null,
	layer: null,
	set: (target) => set(target),
}));

const KNOWLEDGE_VIEWS: ReadonlySet<string> = new Set(["knowledge", "memory"]);

useUiStore.subscribe((state, prev) => {
	if (state.view !== prev.view && !KNOWLEDGE_VIEWS.has(state.view))
		useKnowledgeTarget.getState().set({ cwd: null, layer: null });
});

/** 打开指定项目的知识与记忆页，停在 layer 层 */
export function openKnowledgeFor(cwd: string, layer: CognitiveLayer): void {
	useKnowledgeTarget.getState().set({ cwd, layer });
	useUiStore.getState().setView("knowledge");
}
