import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { makeUpstreamKey, UpstreamCommitTracker, type UpstreamRepoTarget } from "../../plugins";
import type {
	DroneSourceLockV1,
	NshHostContext,
	RpcHandler,
	SkillRepoUpdateCheckItem,
	SkillRepoUpdateCheckResult,
	SkillRepoUpdateResult,
	SkillsCheckUpdatesInput,
	SkillsCheckUpdatesResult,
	SkillsUpdateInput,
	SkillsUpdateResult,
	SkillUpdateCheckItem,
	SkillUpdateDiffItem,
} from "../types";
import { NshHostError } from "../types";
import { assertNoSymlinkAncestors, isProtectedPath, sanitizeSecretText } from "./settings-guards";
import { isSafeGitRef, type SafeFetchOptions, safeJsonParse } from "./skills-fetch";
import { DRONE_SOURCE_LOCK_FILENAME, isValidSkillSlug } from "./skills-security";
import {
	applyPreparedSkillUpdate,
	type InstalledRepoSkillMeta,
	prepareSkillUpdate,
} from "./skills-update-diff";
import { isProtectedRoot } from "./workspace";

const SAFE_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u;
const HEX_SHA_RE = /^[0-9a-f]{40}$/iu;
const HEX_SHA_STRICT_RE = /^[0-9a-f]{40}$/u;
const SAFE_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MAX_LOCK_BYTES = 256 * 1024;

export function parseOwnerRepo(raw: string): { owner: string; repoName: string; normalized: string } | null {
	const trimmed = raw
		.trim()
		.replace(/^https?:\/\/github\.com\//iu, "")
		.replace(/\.git$/iu, "");
	const match = SAFE_REPO_RE.exec(trimmed);
	if (!match) return null;
	const [, owner = "", repoName = ""] = match;
	if (owner === "." || owner === ".." || repoName === "." || repoName === "..") return null;
	if (owner.includes("..") || repoName.includes("..")) return null;
	return { owner, repoName, normalized: `${owner}/${repoName}` };
}

export function readLockFileSync(lockPath: string): DroneSourceLockV1 | null {
	const st = lstatSync(lockPath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_LOCK_BYTES) return null;
	const fd = openSync(lockPath, SAFE_READ_FLAGS);
	try {
		const raw = readFileSync(fd, "utf8");
		const parsed = safeJsonParse<Partial<DroneSourceLockV1>>(raw);
		if (parsed?.version !== 1 || typeof parsed.sourceUrl !== "string") return null;
		return parsed as DroneSourceLockV1;
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}

async function scanRootForRepoSkills(
	skillsRoot: string,
	scope: "global" | "project",
	projectCwd?: string,
): Promise<InstalledRepoSkillMeta[]> {
	const rootSt = lstatSync(skillsRoot, { throwIfNoEntry: false });
	if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return [];
	const okAncestors = await assertNoSymlinkAncestors(skillsRoot).then(
		() => true,
		() => false,
	);
	if (!okAncestors) return [];
	const entries = readdirSync(skillsRoot);
	const found: InstalledRepoSkillMeta[] = [];
	for (const entry of entries) {
		if (!isValidSkillSlug(entry)) continue;
		const dir = resolve(skillsRoot, entry);
		const st = lstatSync(dir, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		const lock = readLockFileSync(join(dir, DRONE_SOURCE_LOCK_FILENAME));
		if (!lock?.sourceRepo) continue;
		const parsed = parseOwnerRepo(lock.sourceRepo);
		if (!parsed) continue;
		const commit =
			typeof lock.commitSha === "string" && HEX_SHA_RE.test(lock.commitSha)
				? lock.commitSha.toLowerCase()
				: null;
		const rawRef = typeof lock.ref === "string" ? lock.ref.trim() : "";
		const ref = rawRef && !HEX_SHA_RE.test(rawRef) && isSafeGitRef(rawRef) ? rawRef : "HEAD";
		found.push({
			slug: entry,
			scope,
			projectCwd,
			skillDir: dir,
			repo: parsed.normalized,
			owner: parsed.owner,
			repoName: parsed.repoName,
			ref,
			subdirPath: typeof lock.subdirPath === "string" ? lock.subdirPath : undefined,
			sourceUrl: lock.sourceUrl,
			installedCommit: commit,
			lock,
		});
	}
	return found;
}

export async function collectInstalledRepoSkills(ctx: NshHostContext): Promise<InstalledRepoSkillMeta[]> {
	const globalSkills = await scanRootForRepoSkills(resolve(ctx.agentDir, "skills"), "global");
	const projectAllowed =
		Boolean(ctx.defaultCwd) &&
		!isProtectedRoot(ctx.defaultCwd) &&
		!isProtectedPath(ctx.defaultCwd) &&
		(!ctx.backend.projectTrust || ctx.backend.projectTrust.read(ctx.defaultCwd).trusted);
	if (!projectAllowed) return globalSkills;
	const projectSkills = await scanRootForRepoSkills(
		resolve(ctx.defaultCwd, ".pi", "skills"),
		"project",
		ctx.defaultCwd,
	);
	return [...globalSkills, ...projectSkills];
}

function parseRepoParam(rawParams: unknown): { owner: string; repoName: string; normalized: string } {
	const rawRepo =
		typeof rawParams === "string"
			? rawParams
			: rawParams && typeof rawParams === "object" && !Array.isArray(rawParams) && "repo" in rawParams
				? (rawParams as { repo?: unknown }).repo
				: undefined;
	if (typeof rawRepo !== "string" || !rawRepo.trim()) {
		throw new NshHostError("INVALID_ARGS", "Expected { repo: 'owner/repo' }");
	}
	const parsed = parseOwnerRepo(rawRepo);
	if (!parsed) throw new NshHostError("INVALID_ARGS", `Invalid GitHub repository: ${rawRepo}`);
	return parsed;
}

function isSkillOutdated(installedCommit: string | null, latestCommit: string | null): boolean {
	if (!latestCommit) return false;
	return !installedCommit || installedCommit.toLowerCase() !== latestCommit.toLowerCase();
}

async function runCheckSkillUpdates(
	ctx: NshHostContext,
	tracker: UpstreamCommitTracker,
	rawInput?: unknown,
): Promise<SkillsCheckUpdatesResult> {
	const input =
		rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
			? (rawInput as SkillsCheckUpdatesInput)
			: undefined;
	const filterRepo = input?.repo ? parseOwnerRepo(input.repo)?.normalized.toLowerCase() : undefined;
	if (input?.repo && !filterRepo) {
		throw new NshHostError("INVALID_ARGS", `Invalid GitHub repository: ${input.repo}`);
	}
	const installed = (await collectInstalledRepoSkills(ctx)).filter(
		(s) =>
			(!input?.skillId || s.slug === input.skillId) && (!filterRepo || s.repo.toLowerCase() === filterRepo),
	);
	const targets: UpstreamRepoTarget[] = installed.map((s) => ({
		owner: s.owner,
		repo: s.repoName,
		ref: s.ref,
	}));
	const checks = await tracker.checkMany(targets, { force: Boolean(input?.force) });
	let rateLimited = false;
	const skills: SkillUpdateCheckItem[] = [];
	const grouped = new Map<string, InstalledRepoSkillMeta[]>();
	for (const item of installed) {
		const check = checks.get(makeUpstreamKey(item.owner, item.repoName, item.ref));
		if (check?.rateLimited) rateLimited = true;
		const latestCommit = check?.latestCommitSha ?? null;
		skills.push({
			id: item.slug,
			scope: item.scope,
			repo: item.repo,
			currentCommit: item.installedCommit,
			latestCommit,
			updateAvailable: isSkillOutdated(item.installedCommit, latestCommit),
			...(check?.commitMessage ? { commitMessage: check.commitMessage } : {}),
			...(check?.error ? { error: check.error } : {}),
		});
		const bucket = grouped.get(item.repo.toLowerCase()) ?? [];
		bucket.push(item);
		grouped.set(item.repo.toLowerCase(), bucket);
	}
	const repos: SkillRepoUpdateCheckItem[] = [];
	for (const bucket of grouped.values()) {
		const head = bucket[0];
		if (!head) continue;
		const check = checks.get(makeUpstreamKey(head.owner, head.repoName, head.ref));
		const latestCommit = check?.latestCommitSha ?? null;
		const installedCommit = bucket.find((s) => s.installedCommit)?.installedCommit ?? null;
		repos.push({
			repo: head.repo,
			installedCommit,
			latestCommit,
			updateAvailable: bucket.some((s) => isSkillOutdated(s.installedCommit, latestCommit)),
			skillNames: [...new Set(bucket.map((s) => s.slug))].sort(),
			...(check?.error ? { error: check.error } : {}),
		});
	}
	repos.sort((a, b) => a.repo.localeCompare(b.repo));
	return {
		checkedAt: new Date().toISOString(),
		...(rateLimited ? { rateLimited: true } : {}),
		skills,
		repos,
	};
}

async function reloadAfterSkillsUpdate(
	ctx: NshHostContext,
): Promise<{ readonly reloadReceipt?: SkillsUpdateResult["reloadReceipt"]; readonly reloadError?: string }> {
	const fn = ctx.backend.sessions?.reloadMcpSessions;
	if (!fn) return {};
	try {
		const reloadReceipt = await fn();
		const reloadError = reloadReceipt?.failed.length
			? sanitizeSecretText(
					reloadReceipt.failed.map((f) => `${f.sessionId}: ${f.error}`).join("; "),
					"Session reload failed",
				)
			: undefined;
		return {
			...(reloadReceipt ? { reloadReceipt } : {}),
			...(reloadError ? { reloadError } : {}),
		};
	} catch (error) {
		return {
			reloadError: sanitizeSecretText(
				error instanceof Error ? error.message : String(error),
				"Session reload failed",
			),
		};
	}
}

async function runSkillsUpdate(
	ctx: NshHostContext,
	tracker: UpstreamCommitTracker,
	fetchOpts: SafeFetchOptions,
	rawInput?: unknown,
): Promise<SkillsUpdateResult> {
	const input =
		rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
			? (rawInput as SkillsUpdateInput)
			: {};
	const previewOnly = Boolean(input.previewOnly);
	const targetCommit = input.targetCommit?.trim();
	if (targetCommit !== undefined && !HEX_SHA_STRICT_RE.test(targetCommit)) {
		throw new NshHostError("INVALID_ARGS", `Invalid target commit SHA: ${input.targetCommit}`);
	}
	const filterRepo = input.repo ? parseOwnerRepo(input.repo)?.normalized.toLowerCase() : undefined;
	if (input.repo && !filterRepo) {
		throw new NshHostError("INVALID_ARGS", `Invalid GitHub repository: ${input.repo}`);
	}
	const idSet = Array.isArray(input.ids) && input.ids.length > 0 ? new Set(input.ids) : null;
	const matched = (await collectInstalledRepoSkills(ctx)).filter(
		(s) => (!idSet || idSet.has(s.slug)) && (!filterRepo || s.repo.toLowerCase() === filterRepo),
	);
	const diffs: SkillUpdateDiffItem[] = [];
	const updated: string[] = [];
	const skipped: string[] = [];
	const failed: Array<{ name: string; error: string }> = [];
	const checks = targetCommit
		? null
		: await tracker.checkMany(matched.map((s) => ({ owner: s.owner, repo: s.repoName, ref: s.ref })));

	for (const skill of matched) {
		const check = checks?.get(makeUpstreamKey(skill.owner, skill.repoName, skill.ref));
		const commit = targetCommit ?? check?.latestCommitSha;
		if (!commit) {
			failed.push({ name: skill.slug, error: check?.error ?? "Unable to resolve latest commit" });
			continue;
		}
		if (!previewOnly && skill.installedCommit?.toLowerCase() === commit.toLowerCase()) {
			skipped.push(skill.slug);
			continue;
		}
		try {
			const prepared = await prepareSkillUpdate(skill, commit, fetchOpts);
			diffs.push(prepared.diff);
			if (previewOnly) continue;
			if (prepared.diff.blocked) {
				const reason = prepared.diff.securityFindings
					.filter((f) => f.severity === "block")
					.map((f) => f.message)
					.join("; ");
				failed.push({ name: skill.slug, error: reason || "Blocked by security scanner" });
				continue;
			}
			await applyPreparedSkillUpdate({
				ctx,
				skill,
				bundle: prepared.bundle,
				hasScripts: prepared.hasScripts,
				targetCommit: commit,
				etag: check?.etag,
			});
			updated.push(skill.slug);
		} catch (error) {
			failed.push({
				name: skill.slug,
				error: sanitizeSecretText(
					error instanceof Error ? error.message : String(error),
					"Skill update failed",
				),
			});
		}
	}
	const reloadExtra = !previewOnly && updated.length > 0 ? await reloadAfterSkillsUpdate(ctx) : {};
	return { previewOnly, diffs, updated, skipped, failed, ...reloadExtra };
}

async function runUpdateSkillRepo(
	ctx: NshHostContext,
	tracker: UpstreamCommitTracker,
	fetchOpts: SafeFetchOptions,
	rawParams: unknown,
): Promise<SkillRepoUpdateResult> {
	const target = parseRepoParam(rawParams);
	const installed = (await collectInstalledRepoSkills(ctx)).filter(
		(s) => s.repo.toLowerCase() === target.normalized.toLowerCase(),
	);
	if (installed.length === 0) {
		throw new NshHostError("NOT_FOUND", `No installed skills found for repository: ${target.normalized}`);
	}
	const ref = installed[0]?.ref ?? "HEAD";
	const check = await tracker.checkCommit({ owner: target.owner, repo: target.repoName, ref });
	if (!check.latestCommitSha) {
		throw new NshHostError(
			"INVALID_RESPONSE",
			check.error ?? `Failed to resolve commit for ${target.normalized}`,
		);
	}
	const res = await runSkillsUpdate(ctx, tracker, fetchOpts, {
		repo: target.normalized,
		targetCommit: check.latestCommitSha,
		previewOnly: false,
	});
	return {
		repo: installed[0]?.repo ?? target.normalized,
		updated: res.updated,
		skipped: res.skipped,
		failed: res.failed,
		commit: check.latestCommitSha,
	};
}

export function createSkillRepoUpdater(
	ctx: NshHostContext,
	fetchOpts: SafeFetchOptions = {},
): Record<string, RpcHandler> {
	const tracker = new UpstreamCommitTracker(ctx.agentDir, fetchOpts);
	return {
		"settings.checkSkillRepoUpdates": async (): Promise<SkillRepoUpdateCheckResult> => {
			const res = await runCheckSkillUpdates(ctx, tracker);
			return { repos: res.repos, checkedAt: res.checkedAt };
		},
		"settings.updateSkillRepo": (rawParams: unknown) =>
			runUpdateSkillRepo(ctx, tracker, fetchOpts, rawParams),
		"skills.checkUpdates": (rawInput?: unknown) => runCheckSkillUpdates(ctx, tracker, rawInput),
		"skills.update": (rawInput?: unknown) => runSkillsUpdate(ctx, tracker, fetchOpts, rawInput),
	};
}
