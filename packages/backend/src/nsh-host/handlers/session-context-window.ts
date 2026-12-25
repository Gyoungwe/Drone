import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionMeta } from "@drone/shared";
import {
	ANTIGRAVITY_PROVIDER_ID,
	LEGACY_ANTIGRAVITY_PROVIDER_ID,
	normalizeAntigravityProviderId,
} from "../../session-engine/antigravity-cli-login";
import { detachString, forEachJsonlLine } from "../../storage/jsonl-stream";
import { preferences } from "../state";
import type { ContextUsageSnapshot, NshHostContext } from "../types";

export interface SessionModelRefLike {
	provider: string;
	modelId: string;
}

export interface ProviderModelCatalogEntry {
	readonly id: string;
	readonly models: readonly { readonly id: string; readonly contextWindow?: number }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPositiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function providerAliases(provider: string): string[] {
	const raw = provider.trim();
	const canonical = normalizeAntigravityProviderId(raw);
	const aliases: string[] = [];
	if (canonical) aliases.push(canonical);
	if (canonical === ANTIGRAVITY_PROVIDER_ID) aliases.push(LEGACY_ANTIGRAVITY_PROVIDER_ID);
	if (raw && !aliases.includes(raw)) aliases.push(raw);
	return aliases;
}

function parseModelRef(ref: string | null | undefined): SessionModelRefLike | null {
	if (!ref) return null;
	const idx = ref.indexOf("/");
	if (idx <= 0) return null;
	const provider = normalizeAntigravityProviderId(ref.slice(0, idx));
	const modelId = ref.slice(idx + 1).trim();
	return provider && modelId ? { provider, modelId } : null;
}

function readModelsJsonContextWindow(
	agentDir: string,
	aliases: readonly string[],
	modelId: string,
): number | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || !isRecord(parsed.providers)) return undefined;

	for (const key of aliases) {
		const entry = parsed.providers[key];
		if (!isRecord(entry)) continue;
		if (isRecord(entry.modelOverrides)) {
			const override = entry.modelOverrides[modelId];
			if (isRecord(override)) {
				const cw = toPositiveInteger(override.contextWindow);
				if (cw !== undefined) return cw;
			}
		}
		if (Array.isArray(entry.models)) {
			for (const item of entry.models) {
				if (!isRecord(item) || item.id !== modelId) continue;
				const cw = toPositiveInteger(item.contextWindow);
				if (cw !== undefined) return cw;
			}
		}
	}
	return undefined;
}

export async function readPersistedSessionModel(sessionFile: string): Promise<SessionModelRefLike | null> {
	if (!sessionFile) return null;
	let last: SessionModelRefLike | null = null;
	try {
		await forEachJsonlLine(sessionFile, (line) => {
			const trimmed = line.trim();
			if (!trimmed.includes('"model_change"')) return;
			try {
				const entry: unknown = JSON.parse(trimmed);
				if (!isRecord(entry) || entry.type !== "model_change") return;
				if (typeof entry.provider !== "string" || typeof entry.modelId !== "string") return;
				const provider = detachString(normalizeAntigravityProviderId(entry.provider));
				const modelId = detachString(entry.modelId.trim());
				if (provider && modelId) last = { provider, modelId };
			} catch {
				// Skip malformed JSONL lines.
			}
		});
	} catch {
		return null;
	}
	return last;
}

export function readConfiguredContextWindow(
	agentDir: string,
	provider: string,
	modelId: string,
	providers?: readonly ProviderModelCatalogEntry[],
): number | undefined {
	const trimmedModel = modelId.trim();
	const aliases = providerAliases(provider);
	if (!trimmedModel || aliases.length === 0) return undefined;

	const fromFile = readModelsJsonContextWindow(agentDir, aliases, trimmedModel);
	if (fromFile !== undefined) return fromFile;

	if (!providers?.length) return undefined;
	const canonical = aliases[0];
	for (const p of providers) {
		if (normalizeAntigravityProviderId(p.id) !== canonical) continue;
		const hit = p.models.find((m) => m.id === trimmedModel);
		const cw = toPositiveInteger(hit?.contextWindow);
		if (cw !== undefined) return cw;
	}
	return undefined;
}

export async function resolvePersistedSessionContextWindow(
	ctx: NshHostContext,
	sessionId: string,
	knownMeta?: SessionMeta,
): Promise<number | undefined> {
	const meta =
		knownMeta ??
		(ctx.backend.sessions?.findSessionMeta
			? await ctx.backend.sessions.findSessionMeta(sessionId).catch(() => undefined)
			: (await ctx.backend.sessions?.listAllSessions?.().catch(() => []))?.find(
					(item) => item.sessionId === sessionId,
				));
	const isActive =
		Boolean(meta?.active) ||
		(ctx.backend.sessions?.listActiveSessionRuntime?.().some((r) => r.sessionId === sessionId) ?? false);

	let target: SessionModelRefLike | null = null;
	if (isActive && meta?.model?.provider && meta.model.modelId) {
		const provider = normalizeAntigravityProviderId(meta.model.provider);
		const modelId = meta.model.modelId.trim();
		if (provider && modelId) target = { provider, modelId };
	}
	if (!target && meta?.sessionFile) {
		target = await readPersistedSessionModel(meta.sessionFile);
	}
	if (!target && !isActive && meta?.model?.provider && meta.model.modelId) {
		const provider = normalizeAntigravityProviderId(meta.model.provider);
		const modelId = meta.model.modelId.trim();
		if (provider && modelId) target = { provider, modelId };
	}
	if (!target && !isActive) {
		const prefs = await preferences(ctx)
			.read()
			.catch(() => null);
		target = parseModelRef(prefs?.defaultModel);
	}
	if (!target) return undefined;

	const providers = await ctx.backend.settings?.listProviders?.().catch(() => undefined);
	return readConfiguredContextWindow(ctx.agentDir, target.provider, target.modelId, providers);
}

export function applyResolvedContextWindow(
	snapshot: ContextUsageSnapshot,
	resolvedMax: number | undefined,
): ContextUsageSnapshot {
	const safeMax = toPositiveInteger(resolvedMax);
	if (safeMax === undefined || (snapshot.maxTokens > 0 && snapshot.maxTokens === safeMax)) {
		return snapshot;
	}
	const ratio = Math.min(1, snapshot.usedTokens / safeMax);
	const breakdown = snapshot.breakdown?.map((seg) => ({
		...seg,
		ratio: Math.min(1, seg.tokens / safeMax),
	}));
	return breakdown
		? { ...snapshot, maxTokens: safeMax, ratio, breakdown }
		: { ...snapshot, maxTokens: safeMax, ratio };
}
