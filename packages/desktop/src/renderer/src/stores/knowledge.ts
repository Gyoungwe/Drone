import { create } from "zustand";
import { useUiStore } from "./ui";

/** 知识与记忆页的跳转：从对话里点 `knowledge://` 链接打开该页并读这篇笔记（Vault 相对路径）。 */
interface State {
	/** 待打开的笔记；页面取走后清空 */
	note: string | null;
	open: (note?: string) => void;
	takeNote: () => string | null;
	close: () => void;
}

export const useKnowledgeStore = create<State>((set, get) => ({
	note: null,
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
}));
