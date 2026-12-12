import type { RecallCandidateItem, RecallMemoryStats } from "@gyoungwe/drone-harness";
import { redactRecall } from "@gyoungwe/drone-harness/contracts";
import { createLogger } from "../../log";
import type { MemoryLayer } from "../../memory/author";
import type { MemoryHit, MemoryStore } from "../../memory/store";

const log = createLogger("memory-recall");
const CANDIDATE_LIMIT = 12;
const DURABLE_CANDIDATE_LIMIT = 6;

export interface MemoryRecallDependencies {
	readonly store: MemoryStore;
	readonly projectId: string;
	readonly layers?: () => Promise<readonly MemoryLayer[]>;
	readonly durableMemory?: (
		allowedLayers: readonly MemoryLayer[],
	) => Promise<{ text: string; count: number }>;
}

export interface MemoryRecallSnapshot {
	readonly candidates: readonly RecallCandidateItem[];
	readonly stats: RecallMemoryStats;
}

export function cleanMemoryText(text: string, max: number): string {
	const flat = redactRecall(text.replaceAll(/<private>[\s\S]*?(?:<\/private>|$)/giu, " "))
		.replaceAll(/\s+/gu, " ")
		.trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function durableCandidates(text: string): RecallCandidateItem[] {
	const candidates: RecallCandidateItem[] = [];
	let projectScoped = false;
	for (const line of text.split("\n")) {
		if (line.startsWith("## ")) {
			projectScoped = line.trim() === "## 本项目记忆";
			continue;
		}
		const match = /^- \*\*(.+?)\*\*(?:\s+\[(?:fact|judgment)\])?(?:[：:]\s*(.*))?$/u.exec(line);
		if (!match) continue;
		const title = cleanMemoryText(match[1] ?? "", 120);
		const body = cleanMemoryText(match[2] ?? "", 320);
		if (!title && !body) continue;
		candidates.push({
			id: `durable:${candidates.length}:${title}`,
			title,
			summary: body ? `${title}：${body}` : title,
			source: "memory",
			...(projectScoped ? { projectScoped: true } : {}),
		});
		if (candidates.length >= DURABLE_CANDIDATE_LIMIT) break;
	}
	return candidates;
}

function observationCandidates(
	hits: readonly MemoryHit[],
	source: "memory" | "temporal",
): RecallCandidateItem[] {
	return hits.map((hit) => ({
		id: `observation:${hit.id}`,
		title: cleanMemoryText(hit.title, 120),
		summary: cleanMemoryText(`${hit.title}${hit.body ? `：${hit.body}` : ""}`, 360),
		source,
		projectScoped: true,
	}));
}

/** Builds bounded current-project candidates; the harness owns selection, injection, and telemetry. */
export async function resolveMemoryRecallSnapshot(
	query: string,
	sessionId: string,
	activeSessionBefore: number | undefined,
	flags: { needSessionRecall: boolean; needTemporal: boolean },
	deps: MemoryRecallDependencies,
): Promise<MemoryRecallSnapshot | undefined> {
	try {
		const enabled = deps.store.isEnabled(deps.projectId);
		const allowedLayers =
			enabled && (flags.needSessionRecall || flags.needTemporal)
				? await (deps.layers?.() ?? Promise.resolve(["project", "global"] as const))
				: [];
		const durable =
			enabled && flags.needSessionRecall && allowedLayers.length > 0 && deps.durableMemory
				? await deps.durableMemory(allowedLayers)
				: { text: "", count: 0 };
		const sessionObservations =
			enabled && flags.needSessionRecall && allowedLayers.includes("project")
				? deps.store.search(deps.projectId, query, {
						excludeSession: sessionId,
						limit: CANDIDATE_LIMIT,
						projectOnly: true,
					})
				: [];
		const temporalObservations =
			enabled && flags.needTemporal && allowedLayers.includes("project") && activeSessionBefore !== undefined
				? deps.store.search(deps.projectId, query, {
						onlySessionBefore: { sessionId, timestamp: activeSessionBefore },
						limit: CANDIDATE_LIMIT,
						projectOnly: true,
					})
				: [];
		const durableItems = durableCandidates(durable.text);
		const observations = [
			...observationCandidates(sessionObservations, "memory"),
			...observationCandidates(temporalObservations, "temporal"),
		];
		const candidates = [
			...durableItems,
			...observations.slice(0, Math.max(0, CANDIDATE_LIMIT - durableItems.length)),
		];
		deps.store.markLoaded(deps.projectId, durable.count + observations.length);
		return {
			candidates,
			stats: {
				durableCount: durable.count,
				observationCount: observations.length,
			},
		};
	} catch (error) {
		log.warn("memory candidate recall failed", { error: String(error) });
		return undefined;
	}
}
