/**
 * The harness's per-turn routing hint (`drone-route-hint`, packages/harness/src/router/extension.ts owns
 * it): a hidden custom message the model reads, whose `details` the route card shows. The host keeps no
 * routing state of its own.
 */
export const ROUTE_HINT_CUSTOM_TYPE = "drone-route-hint";

export type RouteHintSource = "rule" | "jev" | "named";
export type RouteHintEngine = "laya-local" | "hosted-jev";

export interface RouteHint {
	/** Capability-index domain ids, at most a few. */
	domains: string[];
	source: RouteHintSource;
	/** Which decision engine produced a model route (`laya-local` vs `hosted-jev`). */
	engine?: RouteHintEngine;
	confidence: number;
	/** Skills the user named (`/skill:x` or by name); their domains were expanded before the turn. */
	named: string[];
	/** The hint sentence the model received. */
	text: string;
	/** Explicit desktop-control intent detected strictly from the raw user prompt. */
	desktopControlIntent?: boolean;
}

const SOURCES = new Set<RouteHintSource>(["rule", "jev", "named"]);
const ENGINES = new Set<RouteHintEngine>(["laya-local", "hosted-jev"]);
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;

const ids = (value: unknown, max: number): string[] | undefined =>
	Array.isArray(value) && value.length <= max && value.every((id) => typeof id === "string" && ID.test(id))
		? (value as string[])
		: undefined;

/** Decodes `details` (v1) plus the hint text; anything malformed is not a route card. */
export function decodeRouteHint(details: unknown, text: unknown): RouteHint | undefined {
	if (!details || typeof details !== "object" || typeof text !== "string" || text.length > 2000)
		return undefined;
	const d = details as Record<string, unknown>;
	const domains = ids(d.domains, 8);
	const named = ids(d.named, 16);
	const source = d.source as RouteHintSource;
	const confidence = d.confidence;
	if (d.v !== 1 || !domains || !named || !SOURCES.has(source)) return undefined;
	if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)
		return undefined;
	const engine =
		typeof d.engine === "string" && ENGINES.has(d.engine as RouteHintEngine)
			? (d.engine as RouteHintEngine)
			: undefined;
	const desktopControlIntent = d.desktopControlIntent === true;
	return {
		domains,
		source,
		...(engine ? { engine } : {}),
		confidence,
		named,
		text,
		...(desktopControlIntent ? { desktopControlIntent: true } : {}),
	};
}

/** A transcript row for a hint message, keyed by its timestamp (hints carry no id of their own). */
export function routeHintDisplay(raw: unknown): { id: string; timestamp: number; route: RouteHint } | null {
	if (!raw || typeof raw !== "object") return null;
	const message = raw as {
		role?: unknown;
		customType?: unknown;
		content?: unknown;
		details?: unknown;
		timestamp?: unknown;
	};
	if (message.role !== "custom" || message.customType !== ROUTE_HINT_CUSTOM_TYPE) return null;
	const route = decodeRouteHint(message.details, message.content);
	const timestamp = typeof message.timestamp === "number" ? message.timestamp : 0;
	return route ? { id: `route-hint-${timestamp}`, timestamp, route } : null;
}
