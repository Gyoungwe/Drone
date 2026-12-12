/**
 * token 估算器（纯函数，零 SDK 依赖）。
 * CJK×1.7 + 非 CJK/4，逐字符区段判断。
 */

export { IMAGE_FULL_TOKENS } from "@gyoungwe/drone-contracts";
export const IMAGE_STUB_TOKENS = 25;

export function isCJKCode(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x11ff) ||
		(cp >= 0x2e80 && cp <= 0xa4cf) ||
		(cp >= 0xa960 && cp <= 0xa97f) ||
		(cp >= 0xac00 && cp <= 0xd7ff) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe4f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xfffd)
	);
}

/** 默认中文 ≈ 1.7 token/字（可按调用方传入 cjkWeight），其余 ≈ 1 token/4 字符 */
export function estTokens(s: string, cjkWeight = 1.7): number {
	if (!s) return 0;
	let cjk = 0;
	for (let i = 0; i < s.length; i++) {
		if (isCJKCode(s.charCodeAt(i))) cjk++;
	}
	return Math.ceil(cjk * cjkWeight + (s.length - cjk) / 4);
}
