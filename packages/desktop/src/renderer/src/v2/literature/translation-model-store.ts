import type { AvailableModel } from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../../api";

interface TranslationModelStore {
	/** `provider/model` or `""` when set to auto fallback. */
	modelRef: string;
	loaded: boolean;
	load: () => Promise<string>;
	set: (modelRef: string | null) => Promise<string>;
}

/** Shared store for `"drone".translationModel` so Settings › Providers and Reader toolbars stay in sync. */
export const useTranslationModelStore = create<TranslationModelStore>((set) => ({
	modelRef: "",
	loaded: false,
	load: async () => {
		const pi = getPi();
		if (typeof pi.getTranslationModel !== "function") {
			set({ modelRef: "", loaded: true });
			return "";
		}
		const saved = (await pi.getTranslationModel()) ?? "";
		set({ modelRef: saved, loaded: true });
		return saved;
	},
	set: async (modelRef) => {
		const pi = getPi();
		const saved =
			typeof pi.setTranslationModel === "function" ? ((await pi.setTranslationModel(modelRef)) ?? "") : "";
		set({ modelRef: saved, loaded: true });
		return saved;
	},
}));

/** Short display label for the compact toolbar chip (`译 · <shortName> ▾`). */
export function formatTranslationChipLabel(
	modelRef: string,
	models: readonly AvailableModel[],
	autoShortLabel: string,
): string {
	if (!modelRef) return autoShortLabel;
	const slash = modelRef.indexOf("/");
	const provider = slash > 0 ? modelRef.slice(0, slash) : "";
	const id = slash > 0 ? modelRef.slice(slash + 1) : modelRef;
	const matched = models.find((m) => m.provider === provider && m.id === id);
	const raw = matched?.label || id || modelRef;
	return raw.length > 22 ? `${raw.slice(0, 20)}…` : raw;
}
