import type * as T from "../types-telemetry";

export const TELEMETRY_MAX_TURNS = 200;
const TELEMETRY_MAX_ITEMS = 500;
export const CONFIRM_KINDS: readonly T.ConfirmationKind[] = [
	"ask_user",
	"permission",
	"script_approval",
	"plan_freeze",
	"proposal_review",
	"other",
];

const ENGINES = new Set<T.RoutingEngine>(["laya-local", "rules", "model", "unknown"]);
const VERDICTS = new Set<T.RoutingMatchVerdict>(["hit", "miss", "unverified"]);
const SOURCES = new Set<T.ToolSource>(["builtin", "extension", "mcp"]);

export const safeInt = (v: unknown): number =>
	typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
export const safeNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
export const safeIso = (v: unknown, fallback: string): string =>
	typeof v === "string" && v && Number.isFinite(Date.parse(v)) ? v : fallback;
export const isPlainObj = (v: unknown): v is Record<string, unknown> =>
	Boolean(v) && typeof v === "object" && !Array.isArray(v);
export const asObj = (v: unknown): Record<string, unknown> | undefined => (isPlainObj(v) ? v : undefined);

const strArr = (v: unknown): string[] =>
	Array.isArray(v)
		? v
				.filter((x): x is string => typeof x === "string")
				.map((x) => x.trim().slice(0, 120))
				.filter(Boolean)
				.slice(0, 64)
		: [];

export function pickInts<K extends string>(
	src: Record<string, unknown> | undefined,
	keys: readonly K[],
): Record<K, number> {
	const out: Record<K, number> = Object.create(null);
	for (const k of keys) out[k] = src && Object.hasOwn(src, k) ? safeInt(src[k]) : 0;
	return out;
}

export function sanitizeTurns(raw: unknown, fallbackIso: string): T.RoutingTurnRecord[] {
	if (!Array.isArray(raw)) return [];
	const out: T.RoutingTurnRecord[] = [];
	for (const item of raw.slice(-TELEMETRY_MAX_TURNS)) {
		if (!isPlainObj(item)) continue;
		const turnIndex = safeInt(item.turnIndex);
		if (turnIndex < 1) continue;
		const act = typeof item.predictedAction === "string" ? item.predictedAction.trim().slice(0, 64) : "";
		const note = typeof item.manualNote === "string" ? item.manualNote.trim().slice(0, 240) : "";
		const attempted =
			typeof item.attemptedEngine === "string" ? item.attemptedEngine.trim().slice(0, 64) : "";
		const selected = typeof item.selectedEngine === "string" ? item.selectedEngine.trim().slice(0, 64) : "";
		const reason = typeof item.reason === "string" ? item.reason.trim().slice(0, 64) : "";
		const conf =
			typeof item.confidence === "number" && Number.isFinite(item.confidence) ? item.confidence : null;
		const lat =
			typeof item.latencyMs === "number" && Number.isFinite(item.latencyMs) && item.latencyMs >= 0
				? Math.round(item.latencyMs)
				: null;
		out.push({
			turnIndex,
			timestamp: safeIso(item.timestamp, fallbackIso),
			engine: ENGINES.has(item.engine as T.RoutingEngine) ? (item.engine as T.RoutingEngine) : "unknown",
			predictedDomains: strArr(item.predictedDomains),
			...(act ? { predictedAction: act } : {}),
			confidence: conf,
			latencyMs: lat,
			fallbackToRules: item.fallbackToRules === true || item.fallbackUsed === true,
			...(attempted ? { attemptedEngine: attempted } : {}),
			...(selected ? { selectedEngine: selected } : {}),
			...(reason ? { reason } : {}),
			actualTools: strArr(item.actualTools),
			actualSkills: strArr(item.actualSkills),
			matchVerdict: VERDICTS.has(item.matchVerdict as T.RoutingMatchVerdict)
				? (item.matchVerdict as T.RoutingMatchVerdict)
				: "unverified",
			...(item.manualVerdict === "hit" || item.manualVerdict === "miss"
				? { manualVerdict: item.manualVerdict }
				: {}),
			...(note ? { manualNote: note } : {}),
		});
	}
	return out;
}

export function sanitizeTools(raw: unknown): T.ToolTelemetryItem[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter(
			(x): x is Record<string, unknown> =>
				isPlainObj(x) && typeof x.name === "string" && Boolean(x.name.trim()),
		)
		.slice(0, TELEMETRY_MAX_ITEMS)
		.map((x) => ({
			name: (x.name as string).trim().slice(0, 120),
			source: SOURCES.has(x.source as T.ToolSource) ? (x.source as T.ToolSource) : "extension",
			calls: safeInt(x.calls),
			failures: safeInt(x.failures),
			avgDurationMs: safeInt(x.avgDurationMs),
		}));
}

export function sanitizeSkills(
	raw: unknown,
	fallbackIso: string,
	sanitizeSlug: (v: unknown) => string | undefined,
): T.SkillTelemetryItem[] {
	if (!Array.isArray(raw)) return [];
	const out: T.SkillTelemetryItem[] = [];
	for (const x of raw) {
		if (out.length >= TELEMETRY_MAX_ITEMS) break;
		const slug = isPlainObj(x) ? sanitizeSlug(x.slug) : undefined;
		if (slug)
			out.push({
				slug,
				reads: safeInt((x as Record<string, unknown>).reads),
				firstTurnIndex: Math.max(1, safeInt((x as Record<string, unknown>).firstTurnIndex)),
				lastReadAt: safeIso((x as Record<string, unknown>).lastReadAt, fallbackIso),
			});
	}
	return out;
}
