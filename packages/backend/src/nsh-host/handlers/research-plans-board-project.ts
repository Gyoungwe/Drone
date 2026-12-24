import type { ResearchArtifactDigestView } from "@gyoungwe/drone-contracts/nsh-protocol";
import { safeJsonParse } from "./skills-fetch";

export type Rec = Record<string, unknown>;

export const asRec = (v: unknown): Rec | null =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null;

export const asStr = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

export const asNum = (v: unknown, fb = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fb);

export function parsePayloadJson(raw: unknown): Rec | null {
	if (typeof raw !== "string") return null;
	try {
		return asRec(safeJsonParse(raw));
	} catch {
		return null;
	}
}

const CONTROL_AND_BIDI_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0 (except tab/LF), DEL, C1, zero-width, and BiDi controls
	/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;

export function stripBoardControlChars(raw: string): string {
	return raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n").replaceAll(CONTROL_AND_BIDI_RE, "");
}

export function clampUtf16(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const end = text.charCodeAt(maxChars - 1);
	return end >= 0xd800 && end <= 0xdbff ? text.slice(0, maxChars - 1) : text.slice(0, maxChars);
}

export function projectArtifactDigests(raw: unknown): ResearchArtifactDigestView[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((item) => {
		const r = asRec(item);
		const p = asStr(r?.path);
		const s = asStr(r?.sha256);
		return p && s ? [{ path: p, sha256: s }] : [];
	});
}

function normalizeKey(raw: string): string {
	return stripBoardControlChars(raw).trim().toLowerCase();
}

export function isIsolatedVisibility(v: unknown): boolean {
	return typeof v === "string" && normalizeKey(v) === "isolated";
}

export function isMarkedIsolated(raw: Rec | null | undefined): boolean {
	if (!raw) return false;
	const iso = raw.isolated;
	if (iso === true || iso === 1) return true;
	if (typeof iso === "string") {
		const norm = normalizeKey(iso);
		if (norm === "true" || norm === "1" || norm === "isolated") return true;
	}
	return isIsolatedVisibility(raw.blindVisibility) || isIsolatedVisibility(raw.blind_visibility);
}
