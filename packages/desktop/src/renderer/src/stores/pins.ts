import { create } from "zustand";

/** T857 退役占位：待与 T856（清除 file-menu.ts:buildTabMenu）合流后整删。 */
interface PinsStore {
	pins: string[];
	isPinned: (kind: "task" | "project", id: string) => boolean;
	togglePin: (kind: "task" | "project", id: string) => void;
}

export const usePinsStore = create<PinsStore>((set, get) => ({
	pins: [],
	isPinned: (kind, id) => get().pins.includes(`${kind}:${id}`),
	togglePin: (kind, id) => {
		const key = `${kind}:${id}`;
		const pins = get().pins.includes(key) ? get().pins.filter((p) => p !== key) : [...get().pins, key];
		set({ pins });
	},
}));
