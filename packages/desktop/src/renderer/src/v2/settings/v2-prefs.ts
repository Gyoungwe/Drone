import { FONT_SCALES, type FontScale } from "@drone/shared";
import { useEffect } from "react";
import { create } from "zustand";
import { getPi } from "../../api";
import { readStorageString, writeStorageJson } from "../../lib/storage";

/** V2 外观偏好（设置 › 外观）：首页草坡地平线、正文字号、界面与代码独立四档字号。 */
export type ReaderFontSize = 14 | 15 | 16;
export const READER_FONT_SIZES: readonly ReaderFontSize[] = [14, 15, 16];
export { FONT_SCALES, type FontScale };

export const UI_FONT_SCALE_PX: Readonly<Record<FontScale, number>> = {
	sm: 13,
	md: 14,
	lg: 15,
	xl: 16,
};

export const CODE_FONT_SCALE_PX: Readonly<Record<FontScale, number>> = {
	sm: 12,
	md: 13,
	lg: 14,
	xl: 15,
};

export interface V2Prefs {
	/** 首页输入框下方的静态草坡地平线（HorizonProgressLine） */
	homeHorizon: boolean;
	/** 对话正文 / 样本表 / 代码引文的字号（px），默认 15 与旧界面一致 */
	readerFontSize: ReaderFontSize;
	/** 界面四档独立字号（sm 13px / md 14px / lg 15px / xl 16px） */
	uiFontScale: FontScale;
	/** 代码块四档独立字号（sm 12px / md 13px / lg 14px / xl 15px） */
	codeFontScale: FontScale;
}

const KEY = "drone.v2.prefs";
export const DEFAULT_V2_PREFS: V2Prefs = {
	homeHorizon: true,
	readerFontSize: 15,
	uiFontScale: "md",
	codeFontScale: "md",
};

function isFontScale(value: unknown): value is FontScale {
	return typeof value === "string" && FONT_SCALES.includes(value as FontScale);
}

/** 信任边界：localStorage 可能被改坏或来自旧版本，逐字段校验，坏字段回到默认 */
export function parseV2Prefs(raw: string | null): V2Prefs {
	if (!raw) return DEFAULT_V2_PREFS;
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return DEFAULT_V2_PREFS;
	}
	if (!data || typeof data !== "object") return DEFAULT_V2_PREFS;
	const record = data as Record<string, unknown>;
	return {
		homeHorizon: typeof record.homeHorizon === "boolean" ? record.homeHorizon : DEFAULT_V2_PREFS.homeHorizon,
		readerFontSize: READER_FONT_SIZES.includes(record.readerFontSize as ReaderFontSize)
			? (record.readerFontSize as ReaderFontSize)
			: DEFAULT_V2_PREFS.readerFontSize,
		uiFontScale: isFontScale(record.uiFontScale) ? record.uiFontScale : DEFAULT_V2_PREFS.uiFontScale,
		codeFontScale: isFontScale(record.codeFontScale) ? record.codeFontScale : DEFAULT_V2_PREFS.codeFontScale,
	};
}

function load(): V2Prefs {
	return parseV2Prefs(readStorageString(KEY));
}

function persistFontScaleToUiState(patch: { uiFontScale?: FontScale; codeFontScale?: FontScale }): void {
	try {
		const pi = getPi();
		if (typeof pi?.saveUiState === "function") {
			void pi.saveUiState(patch).catch(() => undefined);
		}
	} catch {
		// Preload bridge is absent in isolated unit tests; localStorage remains authoritative there.
	}
}

interface V2PrefsStore extends V2Prefs {
	setHomeHorizon: (on: boolean) => void;
	setReaderFontSize: (size: ReaderFontSize) => void;
	setUiFontScale: (scale: FontScale) => void;
	setCodeFontScale: (scale: FontScale) => void;
}

export const useV2Prefs = create<V2PrefsStore>((set, get) => {
	const save = (patch: Partial<V2Prefs>) => {
		set(patch);
		const { homeHorizon, readerFontSize, uiFontScale, codeFontScale } = get();
		writeStorageJson(KEY, { homeHorizon, readerFontSize, uiFontScale, codeFontScale });
	};
	return {
		...load(),
		setHomeHorizon: (homeHorizon) => save({ homeHorizon }),
		setReaderFontSize: (readerFontSize) => save({ readerFontSize }),
		setUiFontScale: (uiFontScale) => {
			save({ uiFontScale });
			persistFontScaleToUiState({ uiFontScale });
		},
		setCodeFontScale: (codeFontScale) => {
			save({ codeFontScale });
			persistFontScaleToUiState({ codeFontScale });
		},
	};
});

/** 把偏好落到根节点：data-home-horizon、--v2-reader-font-size、--v2-ui-font-size、--v2-code-font-size */
export function applyV2Prefs(prefs: V2Prefs, root: HTMLElement): void {
	root.dataset.homeHorizon = prefs.homeHorizon ? "on" : "off";
	root.style.setProperty("--v2-reader-font-size", `${prefs.readerFontSize}px`);
	root.style.setProperty("--v2-ui-font-size", `${UI_FONT_SCALE_PX[prefs.uiFontScale]}px`);
	root.style.setProperty("--v2-code-font-size", `${CODE_FONT_SCALE_PX[prefs.codeFontScale]}px`);
}

/** AppV2 挂一次：从 ui-state 恢复字号并实时落到根节点 CSS 变量，卸载时撤掉 */
export function useApplyV2Prefs(): void {
	const homeHorizon = useV2Prefs((s) => s.homeHorizon);
	const readerFontSize = useV2Prefs((s) => s.readerFontSize);
	const uiFontScale = useV2Prefs((s) => s.uiFontScale);
	const codeFontScale = useV2Prefs((s) => s.codeFontScale);

	useEffect(() => {
		let cancelled = false;
		try {
			const pi = getPi();
			if (typeof pi?.loadUiState === "function") {
				void pi
					.loadUiState()
					.then((state) => {
						if (cancelled || !state) return;
						const patch: Partial<V2Prefs> = {};
						if (isFontScale(state.uiFontScale)) patch.uiFontScale = state.uiFontScale;
						if (isFontScale(state.codeFontScale)) patch.codeFontScale = state.codeFontScale;
						if (Object.keys(patch).length > 0) useV2Prefs.setState(patch);
					})
					.catch(() => undefined);
			}
		} catch {
			// Isolated unit test without window.pi.
		}
		return () => {
			cancelled = true;
		};
	}, []);

	useEffect(() => {
		const root = document.documentElement;
		applyV2Prefs({ homeHorizon, readerFontSize, uiFontScale, codeFontScale }, root);
		return () => {
			delete root.dataset.homeHorizon;
			root.style.removeProperty("--v2-reader-font-size");
			root.style.removeProperty("--v2-ui-font-size");
			root.style.removeProperty("--v2-code-font-size");
		};
	}, [homeHorizon, readerFontSize, uiFontScale, codeFontScale]);
}
