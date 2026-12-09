import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import type {
	ProjectMigrationInput,
	ProjectMigrationPreview,
	ProjectMigrationResult,
	SessionMeta,
} from "@drone/shared";
import { dailyWorkspaceDir } from "../memory/placement";
import { getAgentDir } from "../session-engine/engine";
import { PROJECT_AGENTS_FILE, type ProjectAgentsService } from "./project-agents";
import {
	assertMigrationPathsSafe,
	assertMovableSymlinksContained,
	migrateAgentsFile,
	migrateMemoryFiles,
	migrateMetaFile,
	moveTopLevelEntries,
	readSourceMemoryFiles,
	scanMovableEntries,
} from "./project-migrate-files";
import { canonical, type ProjectRoster } from "./project-roster";
import { PROJECT_SPACE_FILE, projectRoot, protectedRootReason } from "./project-space";
import { hasWorkspaceProjectPrefs, migrateWorkspaceProject } from "./workspace-store";

const MAX_COLLISION_NAMES = 20;

export interface ProjectMigrationHost {
	roster: Pick<ProjectRoster, "add" | "remove" | "isRegistered">;
	agents: Pick<ProjectAgentsService, "write">;
	isTrusted(root: string): boolean;
	listAllSessions(): Promise<readonly SessionMeta[]>;
	listActiveSessionRuntime(): readonly { sessionId: string; streaming: boolean; compacting: boolean }[];
	moveSessionToProject(
		sessionId: string,
		sessionFile: string,
		targetCwd: string,
	): Promise<{ sessionFile: string }>;
	getObservationCount(cwd: string): number;
	migrateObservations(sourceCwd: string, targetCwd: string): number;
	agentDir?: string;
	home?: string;
	dailyDir?: string;
}

export interface ProjectMigrationService {
	preview(sourceCwd: string, targetCwd: string): Promise<ProjectMigrationPreview>;
	migrate(input: ProjectMigrationInput): Promise<ProjectMigrationResult>;
}

function isNestedDir(a: string, b: string): boolean {
	const aPrefix = a.endsWith(sep) ? a : a + sep;
	const bPrefix = b.endsWith(sep) ? b : b + sep;
	return a.startsWith(bPrefix) || b.startsWith(aPrefix);
}

function tryProjectRoot(cwd: string): { root?: string; error?: string } {
	try {
		return { root: projectRoot(cwd) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

function listProjectSessions(allSessions: readonly SessionMeta[], sourceRoot: string): SessionMeta[] {
	return allSessions.filter((session) => Boolean(session.cwd) && canonical(session.cwd) === sourceRoot);
}

function countBusySessions(
	sessions: readonly SessionMeta[],
	runtime: readonly { sessionId: string; streaming: boolean; compacting: boolean }[],
): number {
	const busyIds = new Set(runtime.filter((r) => r.streaming || r.compacting).map((r) => r.sessionId));
	return sessions.filter((s) => busyIds.has(s.sessionId)).length;
}

interface InspectionContext {
	preview: ProjectMigrationPreview;
	sessions: SessionMeta[];
	movableEntries: string[];
}

function emptyPreview(
	sourceRoot: string,
	targetRoot: string,
	blockingReasons: string[],
): ProjectMigrationPreview {
	return {
		sourceRoot,
		targetRoot,
		canMigrate: false,
		blockingReasons,
		targetTrusted: false,
		sessionCount: 0,
		busySessionCount: 0,
		hasProjectMeta: false,
		targetHasProjectMeta: false,
		hasAgentsFile: false,
		targetHasAgentsFile: false,
		memoryFileCount: 0,
		observationCount: 0,
		hasWorkspacePrefs: false,
		movableEntryCount: 0,
		fileCollisionNames: [],
		fileCollisionCount: 0,
	};
}

function validateMigrationRoots(
	sourceRoot: string,
	targetRoot: string,
	home: string,
	daily: string,
	sourceRegistered: boolean,
	targetRegistered: boolean,
): string[] {
	const reasons: string[] = [];
	if (sourceRoot === targetRoot) reasons.push("源目录与目标目录相同，无需迁移");
	const srcProtected = protectedRootReason(sourceRoot, home, daily);
	if (srcProtected) reasons.push(`源目录受保护（${srcProtected}），不可迁移`);
	const dstProtected = protectedRootReason(targetRoot, home, daily);
	if (dstProtected) reasons.push(`目标目录受保护（${dstProtected}），不可迁入`);
	if (sourceRoot !== targetRoot && isNestedDir(sourceRoot, targetRoot)) {
		reasons.push("源目录与目标目录存在父子嵌套关系，不可迁移");
	}
	if (!sourceRegistered) reasons.push(`源目录尚未登记为 Drone 项目：${basename(sourceRoot)}`);
	if (targetRegistered) reasons.push(`目标目录已登记为其他 Drone 项目：${basename(targetRoot)}`);
	for (const root of [sourceRoot, targetRoot]) {
		try {
			assertMigrationPathsSafe(root);
		} catch (error) {
			reasons.push(error instanceof Error ? error.message : String(error));
		}
	}
	return reasons;
}

async function migrateProjectSessions(
	sessions: readonly SessionMeta[],
	targetRoot: string,
	moveSessionToProject: ProjectMigrationHost["moveSessionToProject"],
): Promise<{ migratedSessions: number; failedSessions: Array<{ sessionId: string; error: string }> }> {
	let migratedSessions = 0;
	const failedSessions: Array<{ sessionId: string; error: string }> = [];
	for (const session of sessions) {
		if (!session.sessionFile) {
			failedSessions.push({ sessionId: session.sessionId, error: "会话缺少文件路径" });
			continue;
		}
		try {
			await moveSessionToProject(session.sessionId, session.sessionFile, targetRoot);
			migratedSessions += 1;
		} catch (error) {
			failedSessions.push({
				sessionId: session.sessionId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return { migratedSessions, failedSessions };
}

interface ResolvedHostEnv {
	home: string;
	daily: string;
	agentDir: string;
}

async function inspectProjectMigration(
	host: ProjectMigrationHost,
	env: ResolvedHostEnv,
	sourceCwd: string,
	targetCwd: string,
): Promise<InspectionContext> {
	const blockingReasons: string[] = [];
	const srcCheck = tryProjectRoot(sourceCwd);
	const dstCheck = tryProjectRoot(targetCwd);
	if (srcCheck.error) blockingReasons.push(`源目录不可用：${srcCheck.error}`);
	if (dstCheck.error) blockingReasons.push(`目标目录不可用：${dstCheck.error}`);
	if (!srcCheck.root || !dstCheck.root) {
		return {
			preview: emptyPreview(srcCheck.root ?? sourceCwd, dstCheck.root ?? targetCwd, blockingReasons),
			sessions: [],
			movableEntries: [],
		};
	}
	const { root: sourceRoot } = srcCheck;
	const { root: targetRoot } = dstCheck;
	const sourceRegistered = await host.roster.isRegistered(sourceRoot);
	const targetRegistered = sourceRoot !== targetRoot && (await host.roster.isRegistered(targetRoot));
	blockingReasons.push(
		...validateMigrationRoots(
			sourceRoot,
			targetRoot,
			env.home,
			env.daily,
			sourceRegistered,
			targetRegistered,
		),
	);

	const sessions = listProjectSessions(await host.listAllSessions(), sourceRoot);
	const busySessionCount = countBusySessions(sessions, host.listActiveSessionRuntime());
	if (busySessionCount > 0) {
		blockingReasons.push(`源项目有 ${busySessionCount} 个正在运行或压缩中的会话，请先停止后再迁移`);
	}
	const { entries, collisions } = scanMovableEntries(sourceRoot, targetRoot);

	return {
		preview: {
			sourceRoot,
			targetRoot,
			canMigrate: blockingReasons.length === 0,
			blockingReasons,
			targetTrusted: host.isTrusted(targetRoot),
			sessionCount: sessions.length,
			busySessionCount,
			hasProjectMeta: existsSync(join(sourceRoot, ".pi", PROJECT_SPACE_FILE)),
			targetHasProjectMeta: existsSync(join(targetRoot, ".pi", PROJECT_SPACE_FILE)),
			hasAgentsFile: existsSync(join(sourceRoot, PROJECT_AGENTS_FILE)),
			targetHasAgentsFile: existsSync(join(targetRoot, PROJECT_AGENTS_FILE)),
			memoryFileCount: blockingReasons.length === 0 ? readSourceMemoryFiles(sourceRoot).length : 0,
			observationCount: host.getObservationCount(sourceRoot),
			hasWorkspacePrefs: hasWorkspaceProjectPrefs(env.agentDir, sourceRoot),
			movableEntryCount: entries.length,
			fileCollisionNames: collisions.slice(0, MAX_COLLISION_NAMES),
			fileCollisionCount: collisions.length,
		},
		sessions,
		movableEntries: entries,
	};
}

async function executeProjectMigration(
	host: ProjectMigrationHost,
	env: ResolvedHostEnv,
	input: ProjectMigrationInput,
): Promise<ProjectMigrationResult> {
	const {
		preview: check,
		sessions,
		movableEntries,
	} = await inspectProjectMigration(host, env, input.sourceCwd, input.targetCwd);
	if (!check.canMigrate) throw new Error(check.blockingReasons.join("；"));
	if (!check.targetTrusted) throw new Error(`目标项目尚未信任，拒绝迁移：${check.targetRoot}`);
	const moveFiles = input.moveFiles === true;
	if (moveFiles && check.fileCollisionCount > 0) {
		throw new Error(
			`目标目录已存在 ${check.fileCollisionCount} 个同名文件（${check.fileCollisionNames.slice(0, 5).join(", ")}），已中止迁移`,
		);
	}
	const { sourceRoot, targetRoot } = check;
	if (moveFiles) assertMovableSymlinksContained(sourceRoot, movableEntries);

	await host.roster.add(targetRoot);
	const { migratedMeta, skippedMetaConflict } = await migrateMetaFile(sourceRoot, targetRoot);
	const { migratedAgents, skippedAgentsConflict } = await migrateAgentsFile(
		sourceRoot,
		targetRoot,
		host.agents,
	);
	const migratedMemoryFiles = migrateMemoryFiles(sourceRoot, targetRoot);
	const migratedObservations = host.migrateObservations(sourceRoot, targetRoot);
	const migratedWorkspacePrefs = migrateWorkspaceProject(env.agentDir, sourceRoot, targetRoot);
	const { migratedSessions, failedSessions } = await migrateProjectSessions(
		sessions,
		targetRoot,
		host.moveSessionToProject,
	);
	const movedEntries =
		moveFiles && failedSessions.length === 0
			? await moveTopLevelEntries(sourceRoot, targetRoot, movableEntries)
			: 0;
	const removedSourceFromRoster = failedSessions.length === 0;
	if (removedSourceFromRoster) await host.roster.remove(sourceRoot);

	return {
		sourceRoot,
		targetRoot,
		migratedSessions,
		failedSessions,
		migratedMeta,
		skippedMetaConflict,
		migratedAgents,
		skippedAgentsConflict,
		migratedMemoryFiles,
		migratedObservations,
		migratedWorkspacePrefs,
		movedEntries,
		removedSourceFromRoster,
	};
}

export function createProjectMigrationService(host: ProjectMigrationHost): ProjectMigrationService {
	const home = canonical(host.home ?? homedir());
	const daily = canonical(host.dailyDir ?? dailyWorkspaceDir());
	const env = (): ResolvedHostEnv => ({ home, daily, agentDir: host.agentDir ?? getAgentDir() });
	return {
		preview: async (sourceCwd, targetCwd) =>
			(await inspectProjectMigration(host, env(), sourceCwd, targetCwd)).preview,
		migrate: (input) => executeProjectMigration(host, env(), input),
	};
}
