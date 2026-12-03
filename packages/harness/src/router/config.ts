import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { FileModelSettings } from "../models/settings.ts";
import { nodePollWatcher, type PollWatcher } from "./watch.ts";

/** Options for embedding or testing; plain `pi install` uses the defaults plus `<agentDir>/drone/router.json`. */
export interface RouterOptions {
	agentDir?: string;
	indexDir?: string;
	homeDir?: string;
	pollIntervalMs?: number;
	watcher?: PollWatcher;
}

export interface RouterConfig {
	agentDir: string;
	indexDir: string;
	homeDir: string;
	pollIntervalMs: number;
	watcher: PollWatcher;
	/** Manual domain assignments keyed by entry key (`skill:x`, `tool:y`, `mcp:z`). */
	overrides: Record<string, string>;
	/** Plain-Pi model settings; a Drone host answer on `pi.events` replaces them. */
	models: FileModelSettings;
}

/** D5: poll every 30–60 s. */
export const DEFAULT_POLL_INTERVAL_MS = 45_000;

/** D10 resident skills, by their decided names. Content is reworked in T768g. */
export const RESIDENT_SKILLS: readonly string[] = [
	"capability-directory",
	"research-workflow",
	"research-vault",
	"main-delegate",
];
/** T768g picks one retrieval entry; until then the first one installed stays resident. */
export const RETRIEVAL_ENTRY_CANDIDATES: readonly string[] = ["nature-academic-search", "research-lookup"];

export function residentSkillNames(installed: readonly string[]): Set<string> {
	const retrieval = RETRIEVAL_ENTRY_CANDIDATES.find((name) => installed.includes(name));
	return new Set(retrieval ? [...RESIDENT_SKILLS, retrieval] : RESIDENT_SKILLS);
}

interface RouterFile extends FileModelSettings {
	indexDir?: string;
	pollIntervalMs?: number;
	overrides?: Record<string, string>;
}

function parseRouterFile(text: string, file: string): RouterFile {
	const value: unknown = JSON.parse(text);
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${file}: expected an object`);
	const record = value as Record<string, unknown>;
	const overrides = record.overrides;
	const validOverrides =
		overrides === undefined ||
		(typeof overrides === "object" &&
			overrides !== null &&
			Object.values(overrides).every((domain) => typeof domain === "string"));
	if (
		(record.indexDir !== undefined && typeof record.indexDir !== "string") ||
		(record.pollIntervalMs !== undefined && typeof record.pollIntervalMs !== "number") ||
		!validOverrides
	)
		throw new Error(`${file}: indexDir must be a string, pollIntervalMs a number, overrides a string map`);
	const threshold = record.jevThreshold;
	if (
		(record.jevModel !== undefined && typeof record.jevModel !== "string") ||
		(record.summaryModel !== undefined && typeof record.summaryModel !== "string") ||
		(threshold !== undefined && (typeof threshold !== "number" || threshold < 0 || threshold > 1))
	)
		throw new Error(
			`${file}: jevModel and summaryModel must be provider/model strings, jevThreshold within 0–1`,
		);
	return record as RouterFile;
}

/** Explicit options win over `router.json`, which wins over defaults. */
export async function resolveRouterConfig(options: RouterOptions): Promise<RouterConfig> {
	const agentDir = options.agentDir ?? getAgentDir();
	const file = join(agentDir, "drone", "router.json");
	const fromFile = existsSync(file) ? parseRouterFile(await readFile(file, "utf8"), file) : {};
	return {
		agentDir,
		indexDir: options.indexDir ?? fromFile.indexDir ?? join(agentDir, "drone", "capability-index"),
		homeDir: options.homeDir ?? homedir(),
		pollIntervalMs: options.pollIntervalMs ?? fromFile.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
		watcher: options.watcher ?? nodePollWatcher,
		overrides: fromFile.overrides ?? {},
		models: {
			jevModel: fromFile.jevModel,
			jevThreshold: fromFile.jevThreshold,
			summaryModel: fromFile.summaryModel,
		},
	};
}
