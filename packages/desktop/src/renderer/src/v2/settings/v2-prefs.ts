import { useEffect } from "react";
import { create } from "zustand";

/** V2 外观偏好（设置 › 外观）：首页草坡地平线、工作台正文字号。只存本机。 */
export type ReaderFontSize = 14 | 15 | 16;
export const READER_FONT_SIZES: readonly ReaderFontSize[] = [14, 15, 16];

export interface V2Prefs {
	/** 首页输入框下方的静态草坡地平线（HorizonProgressLine） */
	homeHorizon: boolean;
	/** 对话正文 / 样本表 / 代码引文的字号（px），默认 15 与旧界面一致 */
	readerFontSize: ReaderFontSize;
}

const KEY = "drone.v2.prefs";
export const DEFAULT_V2_PREFS: V2Prefs = { homeHorizon: true, readerFontSize: 15 };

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
	};
}

function load(): V2Prefs {
	try {
		return parseV2Prefs(localStorage.getItem(KEY));
	} catch {
		// localStorage 不可用：只在本次运行生效
		return DEFAULT_V2_PREFS;
	}
}

interface V2PrefsStore extends V2Prefs {
	setHomeHorizon: (on: boolean) => void;
	setReaderFontSize: (size: ReaderFontSize) => void;
}

export const useV2Prefs = create<V2PrefsStore>((set, get) => {
	const save = (patch: Partial<V2Prefs>) => {
		set(patch);
		const { homeHorizon, readerFontSize } = get();
		try {
			localStorage.setItem(KEY, JSON.stringify({ homeHorizon, readerFontSize }));
		} catch {
			// 存储不可用：本次运行内仍生效
		}
	};
	return {
		...load(),
		setHomeHorizon: (homeHorizon) => save({ homeHorizon }),
		setReaderFontSize: (readerFontSize) => save({ readerFontSize }),
	};
});

/** 把偏好落到根节点：data-home-horizon 控制首页草坡线，--v2-reader-font-size 控制正文字号（见 v2.css） */
export function applyV2Prefs(prefs: V2Prefs, root: HTMLElement): void {
	root.dataset.homeHorizon = prefs.homeHorizon ? "on" : "off";
	root.style.setProperty("--v2-reader-font-size", `${prefs.readerFontSize}px`);
}

/** AppV2 挂一次：偏好变化即刻生效，卸载时撤掉 */
export function useApplyV2Prefs(): void {
	const homeHorizon = useV2Prefs((s) => s.homeHorizon);
	const readerFontSize = useV2Prefs((s) => s.readerFontSize);
	useEffect(() => {
		const root = document.documentElement;
		applyV2Prefs({ homeHorizon, readerFontSize }, root);
		return () => {
			delete root.dataset.homeHorizon;
			root.style.removeProperty("--v2-reader-font-size");
		};
	}, [homeHorizon, readerFontSize]);
}
