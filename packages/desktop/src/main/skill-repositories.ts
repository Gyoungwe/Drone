import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { JsonStore } from "@drone/backend";
import type {
	SkillRepositoryAddInput,
	SkillRepositoryCheckResult,
	SkillRepositoryRecord,
	SkillRepositoryUpdateResult,
} from "@drone/shared";
import {
	isWithin,
	MAX_SOURCE_PATH_BYTES,
	type SkillFile,
	type SourceSnapshot,
	sourceSnapshot,
	validateGitSource,
	validateUrlSource,
} from "./skill-repository-sources";

const STORE_VERSION = 1 as const;
const MAX_REPOSITORIES = 100;
const SAFE_ID = /^[a-z0-9-]{12,64}$/u;

interface StoredRepository extends SkillRepositoryRecord {
	installRoot: string;
	files: Record<string, string>;
	fingerprint: string;
}

interface RepositoryState {
	version: typeof STORE_VERSION;
	repositories: StoredRepository[];
}

let configuredUserDataDir: string | null = null;

export function configureSkillRepositoryManager(userDataDir: string): void {
	configuredUserDataDir = userDataDir;
}

function requireUserDataDir(): string {
	if (!configuredUserDataDir) throw new Error("Skill repository manager is not configured");
	return configuredUserDataDir;
}

function repositoriesRoot(userDataDir: string): string {
	return join(userDataDir, "research-skills", "repositories");
}

function repositoryStore(userDataDir: string): JsonStore<RepositoryState> {
	return new JsonStore<RepositoryState>({
		path: join(userDataDir, "research-skills", "repositories.json"),
		storageId: "desktop-research-skill-repositories",
		defaultValue: () => ({ version: STORE_VERSION, repositories: [] }),
	});
}

function readState(userDataDir: string): RepositoryState {
	const value = repositoryStore(userDataDir).readSync();
	if (!value || value.version !== STORE_VERSION || !Array.isArray(value.repositories))
		return { version: STORE_VERSION, repositories: [] };
	return {
		version: STORE_VERSION,
		repositories: value.repositories.filter((repository) => isStoredRepository(repository)),
	};
}

function isStoredRepository(value: unknown): value is StoredRepository {
	if (!value || typeof value !== "object") return false;
	const repository = value as Partial<StoredRepository>;
	return (
		typeof repository.id === "string" &&
		SAFE_ID.test(repository.id) &&
		typeof repository.name === "string" &&
		(repository.kind === "git" || repository.kind === "local" || repository.kind === "url") &&
		typeof repository.source === "string" &&
		typeof repository.license === "string" &&
		typeof repository.installRoot === "string" &&
		!Array.isArray(repository.files) &&
		!!repository.files &&
		typeof repository.files === "object" &&
		typeof repository.fingerprint === "string"
	);
}

function publicRepository(repository: StoredRepository): SkillRepositoryRecord {
	const { installRoot: _installRoot, files, fingerprint: _fingerprint, ...publicValue } = repository;
	const [urlHash] = repository.kind === "url" ? Object.values(files) : [];
	return { ...publicValue, ...(urlHash ? { sha256: urlHash } : {}) };
}

function ensureText(value: unknown, label: string, max: number, required = true): string | undefined {
	if (typeof value !== "string") {
		if (!required && value === undefined) return undefined;
		throw new Error(`${label} must be text`);
	}
	const text = value.trim();
	if (required && !text) throw new Error(`${label} is required`);
	if (text.length > max) throw new Error(`${label} is too long`);
	return text || undefined;
}

function validateSubpath(value: string | undefined): string | undefined {
	const text = ensureText(value, "Skill repository subpath", 1024, false);
	if (!text) return undefined;
	const normalized = text.replaceAll("\\", "/");
	if (normalized.startsWith("/") || normalized.includes("//"))
		throw new Error("Skill repository subpath is invalid");
	const parts = normalized.split("/");
	if (parts.some((part) => !part || part === "." || part === ".."))
		throw new Error("Skill repository subpath must stay inside the repository");
	return parts.join("/");
}

function changedFiles(previous: StoredRepository, files: readonly SkillFile[]): string[] {
	const next = new Map(files.map((file) => [file.path, file.hash]));
	const paths = new Set([...Object.keys(previous.files), ...next.keys()]);
	return [...paths].filter((path) => previous.files[path] !== next.get(path)).sort();
}

async function copySnapshot(root: string, files: readonly SkillFile[], target: string): Promise<void> {
	for (const file of files) {
		const source = join(root, file.path);
		const resolved = await realpath(source);
		if (!isWithin(root, resolved)) throw new Error("Skill file escapes repository root");
		const destination = join(target, file.path);
		const parent = dirname(destination);
		await mkdir(parent, { recursive: true });
		await copyFile(resolved, destination);
	}
}

function normalizeInput(input: SkillRepositoryAddInput): SkillRepositoryAddInput {
	if (!input || typeof input !== "object") throw new Error("Skill repository input is required");
	if (!["git", "local", "url"].includes(input.kind)) throw new Error("Skill repository kind is invalid");
	const source = ensureText(input.source, "Skill repository source", MAX_SOURCE_PATH_BYTES);
	const license = ensureText(input.license, "Skill repository license", 256);
	const ref = ensureText(input.ref, "Skill repository ref", 256, false);
	const name = ensureText(input.name, "Skill repository name", 256, false);
	const licenseEvidence = ensureText(input.licenseEvidence, "License evidence", MAX_SOURCE_PATH_BYTES, false);
	const subpath = validateSubpath(input.subpath);
	if (!source || !license) throw new Error("Skill repository source and license are required");
	if (input.kind === "git") validateGitSource(source);
	const sha256 = input.kind === "url" ? validateUrlSource(input) : undefined;
	return {
		kind: input.kind,
		source,
		license,
		...(ref ? { ref } : {}),
		...(subpath ? { subpath } : {}),
		...(name ? { name } : {}),
		...(licenseEvidence ? { licenseEvidence } : {}),
		...(sha256 ? { sha256 } : {}),
	};
}

function displayName(input: SkillRepositoryAddInput): string {
	if (input.name) return input.name;
	if (input.kind === "local") return basename(input.source);
	if (input.kind === "url") return input.source.split("/").at(-2) || "SKILL.md";
	const source = input.source.replace(/\.git$/u, "").replace(/[\\/]$/u, "");
	return source.split(/[/:]/u).pop() || "Skill repository";
}

function installPathIsSafe(userDataDir: string, path: string): boolean {
	return isWithin(resolve(repositoriesRoot(userDataDir)), resolve(path));
}

function filesRecord(files: readonly SkillFile[]): Record<string, string> {
	return Object.fromEntries(files.map((file) => [file.path, file.hash]));
}

function nextStoredRepository(
	input: SkillRepositoryAddInput,
	snapshot: SourceSnapshot,
	installRoot: string,
	now: string,
): StoredRepository {
	return {
		id: randomUUID().replaceAll("-", "").slice(0, 24),
		name: displayName(input),
		kind: input.kind,
		source: input.source,
		...(input.ref ? { ref: input.ref } : {}),
		...(input.subpath ? { subpath: input.subpath } : {}),
		license: input.license,
		...(input.licenseEvidence ? { licenseEvidence: input.licenseEvidence } : {}),
		status: "ready",
		skillCount: snapshot.files.length,
		lastCheckedAt: now,
		lastAppliedAt: now,
		updateAvailable: false,
		installRoot,
		files: filesRecord(snapshot.files),
		fingerprint: snapshot.fingerprint,
	};
}

function toInput(repository: StoredRepository): SkillRepositoryAddInput {
	return {
		kind: repository.kind,
		source: repository.source,
		...(repository.ref ? { ref: repository.ref } : {}),
		...(repository.subpath ? { subpath: repository.subpath } : {}),
		license: repository.license,
		...(repository.licenseEvidence ? { licenseEvidence: repository.licenseEvidence } : {}),
		name: repository.name,
	};
}

async function markError(userDataDir: string, id: string, error: unknown): Promise<void> {
	const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
	await repositoryStore(userDataDir).update((state) => {
		const repository = state.repositories.find((item) => item.id === id);
		if (repository) {
			repository.status = "error";
			repository.lastError = message;
			repository.lastCheckedAt = new Date().toISOString();
		}
	});
}

export function listSkillRepositories(userDataDir = requireUserDataDir()): SkillRepositoryRecord[] {
	return readState(userDataDir).repositories.map(publicRepository);
}

export async function addSkillRepository(
	input: SkillRepositoryAddInput,
	userDataDir = requireUserDataDir(),
): Promise<SkillRepositoryRecord> {
	const normalized = normalizeInput(input);
	const state = readState(userDataDir);
	if (state.repositories.length >= MAX_REPOSITORIES) throw new Error("Too many Skill repositories");
	if (
		state.repositories.some(
			(repository) =>
				repository.kind === normalized.kind &&
				repository.source === normalized.source &&
				repository.subpath === normalized.subpath &&
				repository.ref === normalized.ref,
		)
	)
		throw new Error("This Skill repository is already added");
	const snapshot = await sourceSnapshot(normalized);
	const id = randomUUID().replaceAll("-", "").slice(0, 24);
	const root = repositoriesRoot(userDataDir);
	const stage = join(root, `.stage-${id}-${randomUUID()}`);
	const target = join(root, `${id}-${randomUUID()}`);
	await mkdir(stage, { recursive: true });
	await rename(stage, target);
	try {
		await copySnapshot(snapshot.root, snapshot.files, target);
		const now = new Date().toISOString();
		const repository = nextStoredRepository(normalized, snapshot, target, now);
		repository.id = id;
		await repositoryStore(userDataDir).update((current) => {
			current.repositories.push(repository);
			return current;
		});
		return publicRepository(repository);
	} catch (error) {
		await rm(target, { recursive: true, force: true });
		throw error;
	} finally {
		await snapshot.cleanup();
	}
}

export async function checkSkillRepository(
	id: string,
	userDataDir = requireUserDataDir(),
): Promise<SkillRepositoryCheckResult> {
	if (!SAFE_ID.test(id)) throw new Error("Skill repository id is invalid");
	const state = readState(userDataDir);
	const current = state.repositories.find((repository) => repository.id === id);
	if (!current) throw new Error("Skill repository not found");
	try {
		const snapshot = await sourceSnapshot(toInput(current));
		const changed = changedFiles(current, snapshot.files);
		const now = new Date().toISOString();
		const updated = await repositoryStore(userDataDir).update((draft) => {
			const repository = draft.repositories.find((item) => item.id === id);
			if (repository) {
				repository.status = changed.length ? "update-available" : "ready";
				repository.updateAvailable = changed.length > 0;
				repository.lastCheckedAt = now;
				delete repository.lastError;
			}
			return draft;
		});
		await snapshot.cleanup();
		const repository = updated.repositories.find((item) => item.id === id);
		if (!repository) throw new Error("Skill repository disappeared during check");
		return { repository: publicRepository(repository), changedFiles: changed };
	} catch (error) {
		await markError(userDataDir, id, error);
		throw error;
	}
}

export async function updateSkillRepository(
	id: string,
	userDataDir = requireUserDataDir(),
): Promise<SkillRepositoryUpdateResult> {
	if (!SAFE_ID.test(id)) throw new Error("Skill repository id is invalid");
	const state = readState(userDataDir);
	const current = state.repositories.find((repository) => repository.id === id);
	if (!current) throw new Error("Skill repository not found");
	let snapshot: SourceSnapshot | null = null;
	let target: string | null = null;
	try {
		snapshot = await sourceSnapshot(toInput(current));
		const changed = changedFiles(current, snapshot.files);
		if (!changed.length) {
			const now = new Date().toISOString();
			const updated = await repositoryStore(userDataDir).update((draft) => {
				const repository = draft.repositories.find((item) => item.id === id);
				if (repository) {
					repository.status = "ready";
					repository.updateAvailable = false;
					repository.lastCheckedAt = now;
					delete repository.lastError;
				}
				return draft;
			});
			const repository = updated.repositories.find((item) => item.id === id);
			if (!repository) throw new Error("Skill repository disappeared during update");
			return { repository: publicRepository(repository), changedFiles: [], restartedRequired: true };
		}
		const root = repositoriesRoot(userDataDir);
		target = join(root, `${id}-${randomUUID()}`);
		await mkdir(target, { recursive: true });
		await copySnapshot(snapshot.root, snapshot.files, target);
		const now = new Date().toISOString();
		const replacement: StoredRepository = {
			...current,
			status: "ready",
			skillCount: snapshot.files.length,
			lastCheckedAt: now,
			lastAppliedAt: now,
			updateAvailable: false,
			lastError: undefined,
			installRoot: target,
			files: filesRecord(snapshot.files),
			fingerprint: snapshot.fingerprint,
		};
		const updated = await repositoryStore(userDataDir).update((draft) => {
			const index = draft.repositories.findIndex((item) => item.id === id);
			if (index < 0) throw new Error("Skill repository disappeared during update");
			draft.repositories[index] = replacement;
			return draft;
		});
		// The new pointer is already durable. A failed cleanup leaves the old
		// snapshot recoverable and must not turn a successful update into an
		// error (or remove the newly active target in the catch block).
		await rm(current.installRoot, { recursive: true, force: true }).catch(() => undefined);
		const repository = updated.repositories.find((item) => item.id === id);
		if (!repository) throw new Error("Skill repository disappeared during update");
		return { repository: publicRepository(repository), changedFiles: changed, restartedRequired: true };
	} catch (error) {
		if (target) await rm(target, { recursive: true, force: true });
		await markError(userDataDir, id, error);
		throw error;
	} finally {
		if (snapshot) await snapshot.cleanup();
	}
}

export async function removeSkillRepository(id: string, userDataDir = requireUserDataDir()): Promise<void> {
	if (!SAFE_ID.test(id)) throw new Error("Skill repository id is invalid");
	const state = readState(userDataDir);
	const current = state.repositories.find((repository) => repository.id === id);
	if (!current) throw new Error("Skill repository not found");
	await repositoryStore(userDataDir).update((draft) => {
		draft.repositories = draft.repositories.filter((repository) => repository.id !== id);
		return draft;
	});
	if (installPathIsSafe(userDataDir, current.installRoot))
		await rm(current.installRoot, { recursive: true, force: true });
}

/** Load only hash-verified snapshots into the Pi loader during host startup. */
export function readSkillRepositoryInstall(userDataDir: string): { paths: string[]; warnings: string[] } {
	const root = resolve(repositoriesRoot(userDataDir));
	const paths: string[] = [];
	const warnings: string[] = [];
	for (const repository of readState(userDataDir).repositories) {
		const installRoot = resolve(repository.installRoot);
		if (!installPathIsSafe(userDataDir, installRoot)) {
			warnings.push(`Skill repository ${repository.name} has an unsafe install path`);
			continue;
		}
		if (!isWithin(root, installRoot)) {
			warnings.push(`Skill repository ${repository.name} is outside its managed root`);
			continue;
		}
		try {
			for (const [path, hash] of Object.entries(repository.files)) {
				const target = resolve(installRoot, path);
				if (!isWithin(installRoot, target)) throw new Error(`Skill path escapes install root: ${path}`);
				const bytes = readFileSync(target);
				const actual = createHash("sha256").update(bytes).digest("hex");
				if (actual !== hash) throw new Error(`Modified skill: ${path}`);
				paths.push(target);
			}
		} catch (error) {
			warnings.push(
				`Skill repository ${repository.name} not loaded: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return { paths, warnings };
}
