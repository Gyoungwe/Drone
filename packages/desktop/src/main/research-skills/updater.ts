import { randomUUID } from "node:crypto";
import { promises as fs, rmSync } from "node:fs";
import { join } from "node:path";
import {
	getOfficialResearchSkillSource,
	OFFICIAL_RESEARCH_SKILL_SOURCES,
	type OfficialResearchSkillSource,
	type OfficialResearchSkillSourceId,
} from "@gyoungwe/drone-contracts";
import {
	type ActivePackSwap,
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
import { downloadArchive, type FetchLike, fetchLatestCommit, MAX_ARCHIVE_BYTES } from "./updater-network.ts";

export { type FetchLike, MAX_ARCHIVE_BYTES };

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
	| { phase: "checking"; packs: ResearchSkillPackSummary[]; activePackId?: OfficialResearchSkillSourceId }
	| { phase: "available"; packs: ResearchSkillPackSummary[]; checkedAt: string }
	| {
			phase: "downloading";
			packs: ResearchSkillPackSummary[];
			percent: number;
			activePackId?: OfficialResearchSkillSourceId;
	  }
	| { phase: "ready"; packs: ResearchSkillPackSummary[] }
	| { phase: "up-to-date"; packs: ResearchSkillPackSummary[]; checkedAt: string }
	| {
			phase: "error";
			packs: ResearchSkillPackSummary[];
			message: string;
			checkedAt?: string;
			activePackId?: OfficialResearchSkillSourceId;
	  };

interface UpdateCandidate {
	id: OfficialResearchSkillSourceId;
	repository: string;
	latestCommit: string;
}

export interface ResearchSkillUpdaterOptions {
	agentDir: string;
	fetchImpl?: FetchLike;
	onEvent?: (event: ResearchSkillUpdaterEvent) => void;
	onPacksChanged?: () => Promise<void> | void;
	now?: () => string;
}

export interface ResearchSkillUpdater {
	getStatus(): ResearchSkillPackSummary[];
	checkUpdates(sourceIds?: readonly OfficialResearchSkillSourceId[]): Promise<ResearchSkillUpdaterEvent>;
	updatePacks(sourceIds?: readonly OfficialResearchSkillSourceId[]): Promise<ResearchSkillUpdaterEvent>;
}

function resolveTargetSources(
	sourceIds?: readonly OfficialResearchSkillSourceId[],
): OfficialResearchSkillSource[] {
	if (sourceIds && sourceIds.length > 0) {
		return [...new Set(sourceIds)].map((id) => getOfficialResearchSkillSource(id));
	}
	return OFFICIAL_RESEARCH_SKILL_SOURCES.filter((source) => source.active !== false);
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
	allCandidates: readonly UpdateCandidate[],
	fetchImpl: FetchLike,
	now: () => string,
	emit: (event: ResearchSkillUpdaterEvent) => ResearchSkillUpdaterEvent,
): Promise<{
	pins: Partial<Record<OfficialResearchSkillSourceId, ResearchSkillPackPin>>;
	succeededIds: OfficialResearchSkillSourceId[];
	errors: string[];
}> {
	const pins = { ...readInstalledResearchSkills(agentDir) };
	const succeededIds: OfficialResearchSkillSourceId[] = [];
	const errors: string[] = [];
	for (let index = 0; index < targets.length; index++) {
		const target = targets[index];
		if (!target) continue;
		const remaining = allCandidates.filter((item) => !succeededIds.includes(item.id));
		const basePercent = Math.round((index / targets.length) * 100);
		emit({
			phase: "downloading",
			packs: buildSummaries(pins, remaining),
			percent: basePercent,
			activePackId: target.id,
		});
		let swap: ActivePackSwap | null = null;
		try {
			const staged = await stageAndSwapPack(agentDir, target, fetchImpl, now, (percent) => {
				emit({
					phase: "downloading",
					packs: buildSummaries(pins, remaining),
					percent: Math.round(((index + percent / 100) / targets.length) * 100),
					activePackId: target.id,
				});
			});
			swap = staged.swap;
			const freshPins = { ...readInstalledResearchSkills(agentDir), [target.id]: staged.pin };
			Object.assign(pins, freshPins);
			await writeResearchSkillManifest(agentDir, freshPins);
			await cleanupActivePackBackups([swap]);
			succeededIds.push(target.id);
		} catch (error) {
			if (swap) {
				await rollbackActivePackSwaps([swap]);
				const restored = readInstalledResearchSkills(agentDir)[target.id];
				if (restored) pins[target.id] = restored;
				else delete pins[target.id];
			}
			const message = error instanceof Error ? error.message : String(error);
			errors.push(message.startsWith(`${target.id}:`) ? message : `${target.id}: ${message}`);
		}
	}
	return { pins, succeededIds, errors };
}

interface UpdaterContext {
	agentDir: string;
	fetchImpl: FetchLike;
	now: () => string;
	state: { candidates: UpdateCandidate[] };
	emit: (event: ResearchSkillUpdaterEvent) => ResearchSkillUpdaterEvent;
	getStatus: () => ResearchSkillPackSummary[];
	onPacksChanged?: () => Promise<void> | void;
}

async function runCheckUpdates(
	ctx: UpdaterContext,
	sourceIds?: readonly OfficialResearchSkillSourceId[],
): Promise<ResearchSkillUpdaterEvent> {
	const targets = resolveTargetSources(sourceIds);
	const activePackId = targets.length === 1 ? targets[0]?.id : undefined;
	const initialPins = readInstalledResearchSkills(ctx.agentDir);
	ctx.emit({
		phase: "checking",
		packs: buildSummaries(initialPins, ctx.state.candidates),
		...(activePackId ? { activePackId } : {}),
	});
	const checkedAt = ctx.now();
	try {
		const candidateMap = new Map(ctx.state.candidates.map((item) => [item.id, item]));
		for (const source of targets) {
			const latestCommit = await fetchLatestCommit(source.id, ctx.fetchImpl);
			if (initialPins[source.id]?.commit !== latestCommit) {
				candidateMap.set(source.id, { id: source.id, repository: source.repository, latestCommit });
			} else {
				candidateMap.delete(source.id);
			}
		}
		ctx.state.candidates = [...candidateMap.values()];
		const packs = buildSummaries(initialPins, ctx.state.candidates);
		const targetHasUpdate = targets.some((source) => candidateMap.has(source.id));
		return ctx.emit(
			targetHasUpdate ? { phase: "available", packs, checkedAt } : { phase: "up-to-date", packs, checkedAt },
		);
	} catch (error) {
		const targetIdSet = new Set(targets.map((source) => source.id));
		ctx.state.candidates = ctx.state.candidates.filter((item) => !targetIdSet.has(item.id));
		const message = error instanceof Error ? error.message : String(error);
		return ctx.emit({
			phase: "error",
			packs: buildSummaries(initialPins, ctx.state.candidates),
			message,
			checkedAt,
			...(activePackId ? { activePackId } : {}),
		});
	}
}

async function runUpdatePacks(
	ctx: UpdaterContext,
	sourceIds?: readonly OfficialResearchSkillSourceId[],
): Promise<ResearchSkillUpdaterEvent> {
	const requestedSources = resolveTargetSources(sourceIds);
	const requestedIds = new Set(requestedSources.map((source) => source.id));
	const activePackId = requestedSources.length === 1 ? requestedSources[0]?.id : undefined;
	const existingTargets = ctx.state.candidates.filter((item) => requestedIds.has(item.id));
	if (existingTargets.length === 0) {
		const checked = await runCheckUpdates(
			ctx,
			requestedSources.map((source) => source.id),
		);
		if (checked.phase !== "available") return checked;
	}
	const targets = ctx.state.candidates.filter((item) => requestedIds.has(item.id));
	if (targets.length === 0) {
		return ctx.emit({ phase: "up-to-date", packs: ctx.getStatus(), checkedAt: ctx.now() });
	}
	const { pins, succeededIds, errors } = await applyUpdates(
		ctx.agentDir,
		targets,
		ctx.state.candidates,
		ctx.fetchImpl,
		ctx.now,
		ctx.emit,
	);
	if (succeededIds.length > 0) {
		const updatedIds = new Set(succeededIds);
		ctx.state.candidates = ctx.state.candidates.filter((item) => !updatedIds.has(item.id));
		await ctx.onPacksChanged?.();
	}
	if (errors.length > 0) {
		return ctx.emit({
			phase: "error",
			packs: buildSummaries(pins, ctx.state.candidates),
			message: errors.join("; "),
			checkedAt: ctx.now(),
			...(activePackId ? { activePackId } : {}),
		});
	}
	return ctx.emit({ phase: "ready", packs: buildSummaries(pins, ctx.state.candidates) });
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
	const ctx: UpdaterContext = {
		agentDir: options.agentDir,
		fetchImpl,
		now,
		state,
		emit,
		getStatus,
		onPacksChanged: options.onPacksChanged,
	};
	let tail: Promise<unknown> = Promise.resolve();
	const serialize = <T>(work: () => Promise<T>): Promise<T> => {
		const run = tail.then(work, work);
		tail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};
	return {
		getStatus,
		checkUpdates: (sourceIds) => serialize(() => runCheckUpdates(ctx, sourceIds)),
		updatePacks: (sourceIds) => serialize(() => runUpdatePacks(ctx, sourceIds)),
	};
}
