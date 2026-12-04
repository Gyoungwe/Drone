import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, promises as fs, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import {
	getOfficialResearchSkillSource,
	OFFICIAL_RESEARCH_SKILL_SOURCES,
	type OfficialResearchSkillSourceId,
} from "./sources.ts";
import {
	type ActivePackSwap,
	COMMIT_RE,
	cleanupActivePackBackups,
	PACK_RECEIPT_FILENAME,
	type PackReceipt,
	type ResearchSkillPackPin,
	readInstalledResearchSkills,
	researchSkillsStateDir,
	rollbackActivePackSwaps,
	swapActivePackDir,
	writeResearchSkillManifest,
} from "./store.ts";
import { extractAllowedPack, scanArchiveSkills } from "./tar-extract.ts";

export const MAX_ARCHIVE_BYTES = 350 * 1024 * 1024;

export interface ResearchSkillPackSummary {
	id: OfficialResearchSkillSourceId;
	repository: string;
	installedCommit: string | null;
	skillCount: number;
	installedAt?: string;
	updateAvailable?: boolean;
}

export type ResearchSkillUpdaterEvent =
	| { phase: "idle"; packs: ResearchSkillPackSummary[] }
	| { phase: "checking"; packs: ResearchSkillPackSummary[] }
	| { phase: "available"; packs: ResearchSkillPackSummary[]; checkedAt: string }
	| { phase: "downloading"; packs: ResearchSkillPackSummary[]; percent: number }
	| { phase: "ready"; packs: ResearchSkillPackSummary[] }
	| { phase: "up-to-date"; packs: ResearchSkillPackSummary[]; checkedAt: string }
	| { phase: "error"; packs: ResearchSkillPackSummary[]; message: string; checkedAt?: string };

interface UpdateCandidate {
	id: OfficialResearchSkillSourceId;
	repository: string;
	latestCommit: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ResearchSkillUpdaterOptions {
	agentDir: string;
	fetchImpl?: FetchLike;
	onEvent?: (event: ResearchSkillUpdaterEvent) => void;
	now?: () => string;
}

export interface ResearchSkillUpdater {
	getStatus(): ResearchSkillPackSummary[];
	checkUpdates(): Promise<ResearchSkillUpdaterEvent>;
	updatePacks(sourceIds?: readonly OfficialResearchSkillSourceId[]): Promise<ResearchSkillUpdaterEvent>;
}

async function fetchLatestCommit(id: OfficialResearchSkillSourceId, fetchImpl: FetchLike): Promise<string> {
	const entry = getOfficialResearchSkillSource(id);
	const response = await fetchImpl(`https://api.github.com/repos/${entry.repository}/commits/main`, {
		headers: { Accept: "application/vnd.github+json", "User-Agent": "Drone-research-skills/2" },
		signal: AbortSignal.timeout(30_000),
	});
	if (response.ok) {
		const value = (await response.json()) as { sha?: unknown };
		if (typeof value.sha !== "string" || !COMMIT_RE.test(value.sha)) {
			throw new Error(`${id}: invalid upstream commit`);
		}
		return value.sha;
	}
	if (response.status !== 403 && response.status !== 429) {
		throw new Error(`${id}: GitHub check failed (${response.status})`);
	}
	const feed = await fetchImpl(`https://github.com/${entry.repository}/commits/main.atom`, {
		headers: { Accept: "application/atom+xml", "User-Agent": "Drone-research-skills/2" },
		signal: AbortSignal.timeout(30_000),
	});
	if (!feed.ok) throw new Error(`${id}: GitHub check failed (${response.status}/${feed.status})`);
	const match = /Commit\/([0-9a-f]{40})/iu.exec(await feed.text())?.[1];
	if (!match) throw new Error(`${id}: invalid upstream commit feed`);
	return match.toLowerCase();
}

async function downloadArchive(
	id: OfficialResearchSkillSourceId,
	commit: string,
	targetPath: string,
	fetchImpl: FetchLike,
	onProgress: (percent: number) => void,
): Promise<{ sha256: string; bytes: number }> {
	const entry = getOfficialResearchSkillSource(id);
	const response = await fetchImpl(`https://codeload.github.com/${entry.repository}/tar.gz/${commit}`, {
		headers: { "User-Agent": "Drone-research-skills/2" },
		signal: AbortSignal.timeout(10 * 60_000),
	});
	if (!response.ok || !response.body) throw new Error(`${id}: archive download failed (${response.status})`);
	const total = Number(response.headers.get("content-length") ?? 0);
	const hash = createHash("sha256");
	let bytes = 0;
	await fs.mkdir(dirname(targetPath), { recursive: true });
	const output = createWriteStream(targetPath, { flags: "wx" });
	try {
		for await (const chunk of Readable.fromWeb(response.body as never)) {
			const block = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			bytes += block.length;
			if (bytes > MAX_ARCHIVE_BYTES) throw new Error(`${id}: archive exceeds size limit`);
			hash.update(block);
			if (!output.write(block)) await new Promise<void>((resolve) => output.once("drain", resolve));
			if (total > 0) onProgress(Math.min(95, Math.round((bytes / total) * 95)));
		}
		await new Promise<void>((resolve, reject) =>
			output.end((error?: Error | null) => (error ? reject(error) : resolve())),
		);
	} catch (error) {
		output.destroy();
		throw error;
	}
	return { sha256: hash.digest("hex"), bytes };
}

function buildSummaries(
	pins: Partial<Record<OfficialResearchSkillSourceId, ResearchSkillPackPin>>,
	candidates: readonly UpdateCandidate[],
): ResearchSkillPackSummary[] {
	const candidateSet = new Set(candidates.map((item) => item.id));
	return OFFICIAL_RESEARCH_SKILL_SOURCES.map((source) => {
		const pin = pins[source.id];
		return {
			id: source.id,
			repository: source.repository,
			installedCommit: pin?.commit ?? null,
			skillCount: pin?.skillCount ?? 0,
			...(pin?.installedAt ? { installedAt: pin.installedAt } : {}),
			updateAvailable: candidateSet.has(source.id),
		};
	});
}

async function stageAndSwapPack(
	agentDir: string,
	candidate: UpdateCandidate,
	fetchImpl: FetchLike,
	now: () => string,
	onProgress: (percent: number) => void,
): Promise<{ pin: ResearchSkillPackPin; swap: ActivePackSwap }> {
	const source = getOfficialResearchSkillSource(candidate.id);
	const stateDir = researchSkillsStateDir(agentDir);
	await fs.mkdir(stateDir, { recursive: true });
	const stageDir = join(stateDir, `.stage-${candidate.id}-${randomUUID()}`);
	const archivePath = join(stateDir, `.archive-${candidate.id}-${randomUUID()}.tar.gz`);
	try {
		await fs.mkdir(stageDir, { recursive: true });
		const downloaded = await downloadArchive(
			candidate.id,
			candidate.latestCommit,
			archivePath,
			fetchImpl,
			onProgress,
		);
		const scan = await scanArchiveSkills(archivePath, source);
		if (scan.allowed.length === 0) throw new Error(`${candidate.id}: no permissive skills found in archive`);
		const hashes = await extractAllowedPack(archivePath, source, scan.allowed, stageDir);
		const receipt: PackReceipt = {
			version: 1,
			source: candidate.id,
			repository: source.repository,
			commit: candidate.latestCommit,
			archiveSha256: downloaded.sha256,
			license: source.defaultLicense,
			licenseAuthorization: "source-license",
			layout: "skills-v1",
			skills: scan.allowed.map(({ name, path }) => ({ name, path })),
			files: hashes,
		};
		await fs.writeFile(
			join(stageDir, PACK_RECEIPT_FILENAME),
			`${JSON.stringify(receipt, null, 2)}\n`,
			"utf8",
		);
		const swap = await swapActivePackDir(agentDir, candidate.id, stageDir);
		return {
			pin: {
				commit: candidate.latestCommit,
				archiveSha256: downloaded.sha256,
				skillCount: scan.allowed.length,
				installedAt: now(),
			},
			swap,
		};
	} finally {
		rmSync(stageDir, { recursive: true, force: true });
		rmSync(archivePath, { force: true });
	}
}

async function applyUpdates(
	agentDir: string,
	targets: readonly UpdateCandidate[],
	fetchImpl: FetchLike,
	now: () => string,
	emit: (event: ResearchSkillUpdaterEvent) => ResearchSkillUpdaterEvent,
): Promise<Partial<Record<OfficialResearchSkillSourceId, ResearchSkillPackPin>>> {
	const pins = { ...readInstalledResearchSkills(agentDir) };
	const swaps: ActivePackSwap[] = [];
	try {
		for (let index = 0; index < targets.length; index++) {
			const target = targets[index];
			if (!target) continue;
			const { pin, swap } = await stageAndSwapPack(agentDir, target, fetchImpl, now, (percent) => {
				emit({
					phase: "downloading",
					packs: buildSummaries(pins, targets),
					percent: Math.round(((index + percent / 100) / targets.length) * 100),
				});
			});
			swaps.push(swap);
			pins[target.id] = pin;
		}
		await writeResearchSkillManifest(agentDir, pins);
		await cleanupActivePackBackups(swaps);
		return pins;
	} catch (error) {
		await rollbackActivePackSwaps(swaps);
		throw error;
	}
}

export function createResearchSkillUpdater(options: ResearchSkillUpdaterOptions): ResearchSkillUpdater {
	const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
	const now = options.now ?? (() => new Date().toISOString());
	const state = { candidates: [] as UpdateCandidate[] };
	const emit = (event: ResearchSkillUpdaterEvent): ResearchSkillUpdaterEvent => {
		options.onEvent?.(event);
		return event;
	};
	const getStatus = (): ResearchSkillPackSummary[] =>
		buildSummaries(readInstalledResearchSkills(options.agentDir), state.candidates);
	const checkUpdates = async (): Promise<ResearchSkillUpdaterEvent> => {
		const initialPins = readInstalledResearchSkills(options.agentDir);
		emit({ phase: "checking", packs: buildSummaries(initialPins, state.candidates) });
		const checkedAt = now();
		try {
			const next: UpdateCandidate[] = [];
			for (const source of OFFICIAL_RESEARCH_SKILL_SOURCES) {
				const latestCommit = await fetchLatestCommit(source.id, fetchImpl);
				if (initialPins[source.id]?.commit !== latestCommit) {
					next.push({ id: source.id, repository: source.repository, latestCommit });
				}
			}
			state.candidates = next;
			const packs = buildSummaries(initialPins, next);
			return emit(
				next.length ? { phase: "available", packs, checkedAt } : { phase: "up-to-date", packs, checkedAt },
			);
		} catch (error) {
			state.candidates = [];
			const message = error instanceof Error ? error.message : String(error);
			return emit({ phase: "error", packs: buildSummaries(initialPins, []), message, checkedAt });
		}
	};
	const updatePacks = async (
		sourceIds?: readonly OfficialResearchSkillSourceId[],
	): Promise<ResearchSkillUpdaterEvent> => {
		if (state.candidates.length === 0) {
			const checked = await checkUpdates();
			if (checked.phase !== "available") return checked;
		}
		const filterSet = sourceIds?.length ? new Set(sourceIds) : null;
		const targets = state.candidates.filter((item) => !filterSet || filterSet.has(item.id));
		if (targets.length === 0) {
			return emit({ phase: "up-to-date", packs: getStatus(), checkedAt: now() });
		}
		try {
			const pins = await applyUpdates(options.agentDir, targets, fetchImpl, now, emit);
			const updatedIds = new Set(targets.map((item) => item.id));
			state.candidates = state.candidates.filter((item) => !updatedIds.has(item.id));
			return emit({ phase: "ready", packs: buildSummaries(pins, state.candidates) });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return emit({ phase: "error", packs: getStatus(), message, checkedAt: now() });
		}
	};
	return { getStatus, checkUpdates, updatePacks };
}
