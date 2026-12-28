import type { PluginViewerKind } from "@gyoungwe/drone-contracts/nsh-protocol";

export const EMPTY_SESSION_PROMPT_ZH = "选择当前项目的核验记录";
export const EMPTY_SESSION_PROMPT_EN = "Select a verification record in the current project";
export const EMPTY_DATASET_PROMPT_ZH = "选择当前项目的数据整理记录";
export const EMPTY_DATASET_PROMPT_EN = "Select a curated dataset record in the current project";

/** Characters that trigger spreadsheet formula evaluation in Excel / Calc / Sheets. */
const FORMULA_PREFIX_PATTERN = /^[\s]*["]?[\s]*[=+\-@\t\r]/u;

export interface ViewerScope {
	readonly instanceId: string;
	readonly pluginKey: string;
	readonly viewId: PluginViewerKind;
	readonly projectCwd?: string;
	readonly sessionId?: string;
}

export interface ViewerStateEvent {
	readonly type: "state_updated" | "cleared";
	readonly viewId: PluginViewerKind;
	readonly revision: number;
	readonly updatedAt: string;
}

export type ViewerStateListener = (event: ViewerStateEvent) => void;

export function isSameViewerScope(
	owner: { readonly projectCwd?: string; readonly sessionId?: string },
	candidate: { readonly projectCwd?: string; readonly sessionId?: string } | undefined,
): boolean {
	if (!candidate) return true;
	if (candidate.projectCwd !== undefined && owner.projectCwd !== candidate.projectCwd) {
		return false;
	}
	if (candidate.sessionId !== undefined && owner.sessionId !== candidate.sessionId) {
		return false;
	}
	return true;
}

export function sanitizeText(value: unknown, maxLen = 2_000): string {
	if (typeof value !== "string") return "";
	return value.replaceAll("\r\n", "\n").trim().slice(0, maxLen);
}

/**
 * Neutralize CSV formula injection (DDE / Excel `=`, `+`, `-`, `@`, `\t`, `\r`)
 * and apply RFC 4180 quoting.
 */
export function sanitizeCsvCell(value: unknown): string {
	const raw = value === null || value === undefined ? "" : String(value);
	const needsNeutralize = FORMULA_PREFIX_PATTERN.test(raw);
	const normalized = raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
	const neutralized =
		needsNeutralize || FORMULA_PREFIX_PATTERN.test(normalized) ? `'${normalized}` : normalized;
	if (/[",\n\t]/u.test(neutralized)) {
		return `"${neutralized.replaceAll('"', '""')}"`;
	}
	return neutralized;
}

export function buildSafeCsv(
	columns: readonly string[],
	rows: readonly Readonly<Record<string, unknown>>[],
): string {
	const headerLine = columns.map((col) => sanitizeCsvCell(col)).join(",");
	const dataLines = rows.map((row) => columns.map((col) => sanitizeCsvCell(row[col])).join(","));
	return [headerLine, ...dataLines].join("\n");
}

export class ViewerEventHub {
	private readonly listeners = new Set<ViewerStateListener>();

	subscribe(listener: ViewerStateListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	emit(event: ViewerStateEvent): void {
		for (const listener of this.listeners) {
			listener(event);
		}
	}

	clear(): void {
		this.listeners.clear();
	}
}
