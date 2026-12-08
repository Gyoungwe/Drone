import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { BriefInput } from "../briefs/brief-text.ts";
import { type BriefService, createBriefService, summaryCompleter } from "../briefs/service.ts";
import { briefsFile, createBriefStore } from "../briefs/store.ts";
import { type ModelHints, needsModelDomain } from "../router/classify.ts";
import type { CapabilityEntry } from "../router/entries.ts";
import { jevEntryDomainsWithStatus } from "./entry-domains.ts";
import { createJev } from "./jev.ts";
import type { ModelSettings } from "./settings.ts";

/** Per-router model state: the brief service and its background fill. */
export interface ModelLayer {
	briefs: BriefService;
	/** Registry and summary model of the latest rebuild; the brief service completes through them. */
	current?: { registry: ModelRegistry; settings: ModelSettings };
	/** Running background brief fill, if any (tests await it). */
	briefJob?: Promise<void>;
	/** A fill that failed outright (e.g. a corrupt brief file); the next rebuild rethrows it. */
	briefFailure?: unknown;
}

export function createModelLayer(agentDir: string): ModelLayer {
	const layer: ModelLayer = {
		briefs: createBriefService({
			store: createBriefStore(briefsFile(agentDir)),
			complete: (systemPrompt, text, maxTokens) => {
				const current = layer.current;
				return current
					? summaryCompleter(current.registry, current.settings.summary)(systemPrompt, text, maxTokens)
					: Promise.resolve(null);
			},
		}),
	};
	return layer;
}

/** Connectors carry their own Chinese description; only skills, tools and MCP servers get model briefs. */
function briefInput(entry: CapabilityEntry): BriefInput | undefined {
	return entry.kind === "connector"
		? undefined
		: { kind: entry.kind, id: entry.name, name: entry.name, description: entry.description };
}

export interface ModelHintsResult {
	readonly hints: Map<string, ModelHints>;
	/** 分类器未启用，或已启用且实际可用且本轮未发生分类降级时为 true。 */
	readonly classifierCompleted: boolean;
}

/** Jev domains at or above the threshold (D2) and fresh briefs (D3), by entry key. */
export async function collectModelHints(
	layer: ModelLayer,
	entries: readonly CapabilityEntry[],
	overrides: Readonly<Record<string, string>>,
	agentDir: string,
): Promise<ModelHintsResult> {
	if (layer.briefFailure !== undefined) {
		const failure = layer.briefFailure;
		layer.briefFailure = undefined;
		throw failure;
	}
	const hints = new Map<string, ModelHints>();
	const current = layer.current;
	const jevRef = current?.settings.jev;
	const wantsJev = Boolean(jevRef && jevRef.catalogClassify !== false);
	const jev = wantsJev && current ? await createJev(current.registry, current.settings) : undefined;
	const hasConfiguredKey =
		wantsJev &&
		Boolean(
			jevRef?.apiKey || (current && jevRef && (await current.registry.getApiKeyForProvider(jevRef.provider))),
		);
	const domainResult = jev
		? await jevEntryDomainsWithStatus(
				jev,
				entries.filter((entry) => needsModelDomain(entry, overrides)),
				agentDir,
			)
		: { answers: new Map(), degraded: false };
	const classifierCompleted = !hasConfiguredKey || (Boolean(jev) && !domainResult.degraded);
	const answers = domainResult.answers;
	const inputs = entries.flatMap((entry) => briefInput(entry) ?? []);
	const briefs = layer.briefs.get(inputs);
	const domainEngine = jev?.model.startsWith("laya-local/") ? "laya-local" : jev ? "hosted-jev" : undefined;
	for (const entry of entries) {
		const answer = answers.get(entry.key);
		const brief = briefs[entry.key];
		const matchedDomain =
			answer && current && answer.confidence >= current.settings.threshold ? answer.domain : undefined;
		hints.set(entry.key, {
			domain: matchedDomain,
			...(matchedDomain && domainEngine ? { domainEngine } : {}),
			brief: brief?.fresh ? brief.zh : undefined,
		});
	}
	return { hints, classifierCompleted };
}

export async function modelHints(
	layer: ModelLayer,
	entries: readonly CapabilityEntry[],
	overrides: Readonly<Record<string, string>>,
	agentDir: string,
): Promise<Map<string, ModelHints>> {
	return (await collectModelHints(layer, entries, overrides, agentDir)).hints;
}

/**
 * Generates missing or stale briefs in the background when a summary model is set; when any arrives,
 * `onBriefs` marks the index dirty so the next turn picks them up. One fill runs at a time.
 */
export function startBriefFill(
	layer: ModelLayer,
	entries: readonly CapabilityEntry[],
	hints: ReadonlyMap<string, ModelHints>,
	onBriefs: () => void,
): void {
	if (layer.briefJob || !layer.current?.settings.summary) return;
	const missing = entries.flatMap((entry) => (hints.get(entry.key)?.brief ? [] : (briefInput(entry) ?? [])));
	if (!missing.length) return;
	layer.briefJob = layer.briefs
		.fill(missing)
		.then(
			(generation) => {
				if (generation.status === "ok" && generation.results.some((result) => result.brief)) onBriefs();
			},
			(error: unknown) => {
				layer.briefFailure = error;
			},
		)
		.finally(() => {
			layer.briefJob = undefined;
		});
}
