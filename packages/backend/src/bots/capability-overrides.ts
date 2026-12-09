import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BotCapabilityPatch } from "@drone/shared";
import { createLogger } from "../log";
import { droneDir } from "../storage/drone-dir";
import { BOT_ID_PATTERN } from "./catalog";

const log = createLogger("bot-capability-overrides");
const FORBIDDEN_BOT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const fileWriteChains = new Map<string, Promise<unknown>>();

function isValidOverrideBotId(raw: string): boolean {
	return !FORBIDDEN_BOT_KEYS.has(raw) && BOT_ID_PATTERN.test(raw);
}

function emptyOverridesMap(): Record<string, BotCapabilityOverride> {
	return Object.create(null) as Record<string, BotCapabilityOverride>;
}

function withFileWriteLock<T>(filePath: string, work: () => Promise<T>): Promise<T> {
	const previous = fileWriteChains.get(filePath) ?? Promise.resolve();
	const next = previous.catch(() => undefined).then(work);
	const settled = next.finally(() => {
		if (fileWriteChains.get(filePath) === settled) fileWriteChains.delete(filePath);
	});
	fileWriteChains.set(filePath, settled);
	return next;
}

export const BOT_CAPABILITY_OVERRIDES_FILENAME = "bot-capability-overrides.json";

export interface BotCapabilityOverride {
	addedSkills?: string[];
	removedSkills?: string[];
	addedExtensions?: string[];
	removedExtensions?: string[];
	addedMcpServers?: string[];
	removedMcpServers?: string[];
	updatedAt: string;
}

interface OverridesDocument {
	v: 1;
	overrides: Record<string, BotCapabilityOverride>;
}

export interface EffectiveCapabilitiesInput {
	readonly isMain: boolean;
	readonly baseSkills: readonly string[];
	readonly autoSkills: readonly string[];
	readonly baseExtensions: readonly string[];
	readonly baseMcpServers?: readonly string[];
	readonly override?: BotCapabilityOverride;
}

export interface EffectiveCapabilitiesResult {
	readonly skills: string[];
	readonly extensions: string[];
	readonly mcpServers?: string[];
	readonly autoSkills: string[];
	readonly hasCapabilityOverrides: boolean;
	readonly removedSkills: string[];
	readonly removedExtensions: string[];
	readonly removedMcpServers: string[];
}

export function botCapabilityOverridesPath(agentDir: string): string {
	return join(droneDir(agentDir), BOT_CAPABILITY_OVERRIDES_FILENAME);
}

function normalizeList(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (trimmed) seen.add(trimmed);
	}
	return [...seen];
}

function normalizeOverride(raw: unknown): BotCapabilityOverride | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	const addedSkills = normalizeList(rec.addedSkills);
	const removedSkills = normalizeList(rec.removedSkills);
	const addedExtensions = normalizeList(rec.addedExtensions);
	const removedExtensions = normalizeList(rec.removedExtensions);
	const addedMcpServers = normalizeList(rec.addedMcpServers);
	const removedMcpServers = normalizeList(rec.removedMcpServers);
	if (
		!addedSkills.length &&
		!removedSkills.length &&
		!addedExtensions.length &&
		!removedExtensions.length &&
		!addedMcpServers.length &&
		!removedMcpServers.length
	) {
		return undefined;
	}
	return {
		...(addedSkills.length ? { addedSkills } : {}),
		...(removedSkills.length ? { removedSkills } : {}),
		...(addedExtensions.length ? { addedExtensions } : {}),
		...(removedExtensions.length ? { removedExtensions } : {}),
		...(addedMcpServers.length ? { addedMcpServers } : {}),
		...(removedMcpServers.length ? { removedMcpServers } : {}),
		updatedAt: typeof rec.updatedAt === "string" && rec.updatedAt ? rec.updatedAt : new Date().toISOString(),
	};
}

function parseDocument(text: string, filePath: string): OverridesDocument {
	try {
		const parsed: unknown = JSON.parse(text);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("root is not an object");
		}
		const rec = parsed as Record<string, unknown>;
		if (rec.v !== 1 || !rec.overrides || typeof rec.overrides !== "object" || Array.isArray(rec.overrides)) {
			throw new Error("invalid schema version or overrides map");
		}
		const overrides = emptyOverridesMap();
		for (const [botId, entry] of Object.entries(rec.overrides as Record<string, unknown>)) {
			const trimmed = botId.trim();
			if (!isValidOverrideBotId(trimmed)) continue;
			const clean = normalizeOverride(entry);
			if (clean) overrides[trimmed] = clean;
		}
		return { v: 1, overrides };
	} catch (error) {
		log.warn("corrupt bot capability overrides file; falling back to defaults", {
			filePath,
			error: String(error),
		});
		return { v: 1, overrides: emptyOverridesMap() };
	}
}

export function readBotCapabilityOverridesSync(agentDir: string): Record<string, BotCapabilityOverride> {
	const filePath = botCapabilityOverridesPath(agentDir);
	if (!existsSync(filePath)) return emptyOverridesMap();
	try {
		return parseDocument(readFileSync(filePath, "utf8"), filePath).overrides;
	} catch (error) {
		log.warn("failed to read bot capability overrides", { filePath, error: String(error) });
		return emptyOverridesMap();
	}
}

async function readDocument(filePath: string): Promise<OverridesDocument> {
	if (!existsSync(filePath)) return { v: 1, overrides: emptyOverridesMap() };
	try {
		return parseDocument(await readFile(filePath, "utf8"), filePath);
	} catch (error) {
		log.warn("failed to read bot capability overrides", { filePath, error: String(error) });
		return { v: 1, overrides: emptyOverridesMap() };
	}
}

async function writeDocumentWithReadback(
	filePath: string,
	doc: OverridesDocument,
	expectedBotId: string,
	expectedEntry: BotCapabilityOverride | undefined,
): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	const serialized = `${JSON.stringify(doc, null, "\t")}\n`;
	try {
		await writeFile(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
		await rename(tmpPath, filePath);
	} catch (error) {
		await rm(tmpPath, { force: true }).catch(() => undefined);
		throw error;
	}
	const verifyText = await readFile(filePath, "utf8");
	const verified = parseDocument(verifyText, filePath);
	const actual = Object.hasOwn(verified.overrides, expectedBotId)
		? verified.overrides[expectedBotId]
		: undefined;
	if (JSON.stringify(actual ?? null) !== JSON.stringify(expectedEntry ?? null)) {
		throw new Error(`Bot capability override readback mismatch for "${expectedBotId}"`);
	}
}

function updateDeltaLists(options: {
	readonly defaults: ReadonlySet<string> | "all";
	readonly currentAdded: readonly string[];
	readonly currentRemoved: readonly string[];
	readonly add: readonly string[];
	readonly remove: readonly string[];
}): { added: string[]; removed: string[] } {
	const added = new Set(options.currentAdded);
	const removed = new Set(options.currentRemoved);
	const isDefault = (name: string) => options.defaults === "all" || options.defaults.has(name);

	for (const name of options.add) {
		removed.delete(name);
		if (!isDefault(name)) added.add(name);
	}
	for (const name of options.remove) {
		added.delete(name);
		if (isDefault(name)) removed.add(name);
	}
	return { added: [...added], removed: [...removed] };
}

export function resolveEffectiveBotCapabilities(
	input: EffectiveCapabilitiesInput,
): EffectiveCapabilitiesResult {
	const override = input.override;
	const autoSkills = input.isMain ? [] : normalizeList(input.autoSkills);
	const removedSkills = normalizeList(override?.removedSkills);
	const removedExtensions = normalizeList(override?.removedExtensions);
	const removedMcpServers = normalizeList(override?.removedMcpServers);
	const removedSkillSet = new Set(removedSkills);
	const removedExtSet = new Set(removedExtensions);
	const removedMcpSet = new Set(removedMcpServers);

	const skills = input.isMain
		? normalizeList(input.baseSkills)
		: normalizeList([...input.baseSkills, ...autoSkills, ...(override?.addedSkills ?? [])]).filter(
				(name) => !removedSkillSet.has(name),
			);

	const extensions = input.isMain
		? normalizeList(input.baseExtensions)
		: normalizeList([...input.baseExtensions, ...(override?.addedExtensions ?? [])]).filter(
				(name) => !removedExtSet.has(name),
			);

	const hasExplicitMcp = Boolean(input.baseMcpServers?.length || override?.addedMcpServers?.length);
	const mcpServers = hasExplicitMcp
		? normalizeList([...(input.baseMcpServers ?? []), ...(override?.addedMcpServers ?? [])]).filter(
				(name) => !removedMcpSet.has(name),
			)
		: undefined;

	return {
		skills,
		extensions,
		...(mcpServers ? { mcpServers } : {}),
		autoSkills,
		hasCapabilityOverrides: Boolean(override),
		removedSkills,
		removedExtensions,
		removedMcpServers,
	};
}

export async function applyBotCapabilityPatch(
	agentDir: string,
	patch: BotCapabilityPatch,
	defaults: {
		readonly isMain: boolean;
		readonly defaultSkills: readonly string[];
		readonly defaultExtensions: readonly string[];
		readonly defaultMcpServers?: readonly string[];
	},
): Promise<BotCapabilityOverride | undefined> {
	const botId = patch.botId.trim();
	if (!isValidOverrideBotId(botId)) throw new Error(`bot-id-invalid: ${patch.botId}`);
	const filePath = botCapabilityOverridesPath(agentDir);
	return withFileWriteLock(filePath, async () => {
		const doc = await readDocument(filePath);
		const prev = Object.hasOwn(doc.overrides, botId) ? doc.overrides[botId] : undefined;

		const skillDelta = updateDeltaLists({
			defaults: defaults.isMain ? "all" : new Set(defaults.defaultSkills),
			currentAdded: prev?.addedSkills ?? [],
			currentRemoved: prev?.removedSkills ?? [],
			add: normalizeList(patch.addSkills),
			remove: normalizeList(patch.removeSkills),
		});
		const extDelta = updateDeltaLists({
			defaults: defaults.isMain ? "all" : new Set(defaults.defaultExtensions),
			currentAdded: prev?.addedExtensions ?? [],
			currentRemoved: prev?.removedExtensions ?? [],
			add: normalizeList(patch.addExtensions),
			remove: normalizeList(patch.removeExtensions),
		});
		const mcpDelta = updateDeltaLists({
			defaults: defaults.defaultMcpServers?.length ? new Set(defaults.defaultMcpServers) : "all",
			currentAdded: prev?.addedMcpServers ?? [],
			currentRemoved: prev?.removedMcpServers ?? [],
			add: normalizeList(patch.addMcpServers),
			remove: normalizeList(patch.removeMcpServers),
		});

		const next = normalizeOverride({
			addedSkills: skillDelta.added,
			removedSkills: skillDelta.removed,
			addedExtensions: extDelta.added,
			removedExtensions: extDelta.removed,
			addedMcpServers: mcpDelta.added,
			removedMcpServers: mcpDelta.removed,
			updatedAt: new Date().toISOString(),
		});

		if (next) doc.overrides[botId] = next;
		else delete doc.overrides[botId];

		await writeDocumentWithReadback(filePath, doc, botId, next);
		return next;
	});
}

export async function resetBotCapabilityOverride(agentDir: string, botId: string): Promise<void> {
	const trimmed = botId.trim();
	if (!isValidOverrideBotId(trimmed)) throw new Error(`bot-id-invalid: ${botId}`);
	const filePath = botCapabilityOverridesPath(agentDir);
	return withFileWriteLock(filePath, async () => {
		if (!existsSync(filePath)) return;
		const doc = await readDocument(filePath);
		if (!Object.hasOwn(doc.overrides, trimmed)) return;
		delete doc.overrides[trimmed];
		await writeDocumentWithReadback(filePath, doc, trimmed, undefined);
	});
}
