import { create } from "zustand";
import type { CognitiveLayer } from "../v2/knowledge/types";
import { useUiStore } from "./ui";

const KNOWLEDGE_VIEWS: ReadonlySet<string> = new Set(["knowledge", "memory"]);

/** 知识与记忆页的跳转目标与笔记定位（合并原 v2/knowledge/memory-target.ts）。 */
interface KnowledgeState {
	/** 待打开的笔记；页面取走后清空 */
	note: string | null;
	/** 知识与记忆页当前显式选定的项目目录；null = 全部 / 全局（不静默绑定最近会话目录） */
	targetCwd: string | null;
	/** 进页时停在哪一层；null = 按入口默认 */
	targetLayer: CognitiveLayer | null;
	open: (note?: string) => void;
	takeNote: () => string | null;
	close: () => void;
	setTarget: (target: { cwd: string | null; layer: CognitiveLayer | null }) => void;
}

export const useKnowledgeStore = create<KnowledgeState>((set, get) => ({
	note: null,
	targetCwd: null,
	targetLayer: null,
	open: (note) => {
		useUiStore.getState().setView("knowledge");
		set({ note: note ?? null });
	},
	takeNote: () => {
		const note = get().note;
		if (note) set({ note: null });
		return note;
	},
	close: () => {
		const ui = useUiStore.getState();
		if (ui.view === "knowledge") ui.setView("chat");
		set({ note: null });
	},
	setTarget: ({ cwd, layer }) => set({ targetCwd: cwd, targetLayer: layer }),
}));

useUiStore.subscribe((state, prev) => {
	if (state.view !== prev.view && !KNOWLEDGE_VIEWS.has(state.view))
		useKnowledgeStore.getState().setTarget({ cwd: null, layer: null });
});

/** 打开指定项目的知识与记忆页，停在 layer 层。 */
export function openKnowledgeFor(cwd: string, layer: CognitiveLayer): void {
	useKnowledgeStore.getState().setTarget({ cwd, layer });
	useUiStore.getState().setView("knowledge");
}
