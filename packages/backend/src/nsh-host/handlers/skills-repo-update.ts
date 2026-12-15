import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
	DroneSourceLockV1,
	NshHostContext,
	RpcHandler,
	SkillRepoUpdateCheckItem,
	SkillRepoUpdateCheckResult,
	SkillRepoUpdateResult,
} from "../types";
import { NshHostError } from "../types";
import { assertNoSymlinkAncestors, isProtectedPath, sanitizeSecretText } from "./settings-guards";
import {
	assertSafeHttpsUrl,
	fetchSafeHttpsBuffer,
	isSafeGitRef,
	type SafeFetchOptions,
	safeJsonParse,
} from "./skills-fetch";
import { createSkillInstaller } from "./skills-install";
import {
	assertSafeBundleRelativePath,
	DRONE_SOURCE_LOCK_FILENAME,
	isValidSkillSlug,
} from "./skills-security";
import { isProtectedRoot } from "./workspace";

const SAFE_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u;
const HEX_SHA_RE = /^[0-9a-f]{40}$/iu;
const SAFE_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MAX_LOCK_BYTES = 256 * 1024;

interface InstalledRepoSkill {
	readonly slug: string;
	readonly scope: "global" | "project";
	readonly projectCwd?: string;
	readonly repo: string;
	readonly owner: string;
	readonly repoName: string;
	readonly ref: string;
	readonly subdirPath?: string;
	readonly sourceUrl: string;
	readonly installedCommit: string | null;
}

function parseOwnerRepo(raw: string): { owner: string; repoName: string; normalized: string } | null {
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

function readLockFileSync(lockPath: string): DroneSourceLockV1 | null {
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
): Promise<InstalledRepoSkill[]> {
	const rootSt = lstatSync(skillsRoot, { throwIfNoEntry: false });
	if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return [];
	const okAncestors = await assertNoSymlinkAncestors(skillsRoot).then(
		() => true,
		() => false,
	);
	if (!okAncestors) return [];
	const entries = readdirSync(skillsRoot);
	const found: InstalledRepoSkill[] = [];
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
			repo: parsed.normalized,
			owner: parsed.owner,
			repoName: parsed.repoName,
			ref,
			subdirPath: typeof lock.subdirPath === "string" ? lock.subdirPath : undefined,
			sourceUrl: lock.sourceUrl,
			installedCommit: commit,
		});
	}
	return found;
}

async function collectInstalledRepoSkills(ctx: NshHostContext): Promise<InstalledRepoSkill[]> {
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

async function fetchLatestRepoCommit(
	owner: string,
	repoName: string,
	ref: string,
	fetchOpts: SafeFetchOptions,
): Promise<string> {
	const url = `https://api.github.com/repos/${owner}/${repoName}/commits/${encodeURIComponent(ref || "HEAD")}`;
	const { buffer } = await fetchSafeHttpsBuffer(url, {
		...fetchOpts,
		allowedHosts: ["api.github.com"],
		maxBytes: 512 * 1024,
		accept: "application/vnd.github+json",
	});
	const parsed = safeJsonParse<{ sha?: unknown }>(buffer.toString("utf8"));
	if (typeof parsed.sha !== "string" || !HEX_SHA_RE.test(parsed.sha)) {
		throw new NshHostError(
			"INVALID_RESPONSE",
			`GitHub did not return a valid commit SHA for ${owner}/${repoName}`,
		);
	}
	return parsed.sha.toLowerCase();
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

async function runCheckSkillRepoUpdates(
	ctx: NshHostContext,
	fetchOpts: SafeFetchOptions,
): Promise<SkillRepoUpdateCheckResult> {
	const installed = await collectInstalledRepoSkills(ctx);
	const grouped = new Map<string, InstalledRepoSkill[]>();
	for (const item of installed) {
		const key = item.repo.toLowerCase();
		const bucket = grouped.get(key) ?? [];
		bucket.push(item);
		grouped.set(key, bucket);
	}
	const repos: SkillRepoUpdateCheckItem[] = [];
	for (const skills of grouped.values()) {
		const head = skills[0];
		if (!head) continue;
		const skillNames = [...new Set(skills.map((s) => s.slug))].sort();
		const installedCommit = skills.find((s) => s.installedCommit)?.installedCommit ?? null;
		try {
			const latestCommit = await fetchLatestRepoCommit(head.owner, head.repoName, head.ref, fetchOpts);
			const updateAvailable = skills.some(
				(s) => !s.installedCommit || s.installedCommit.toLowerCase() !== latestCommit,
			);
			repos.push({ repo: head.repo, installedCommit, latestCommit, updateAvailable, skillNames });
		} catch (error) {
			repos.push({
				repo: head.repo,
				installedCommit,
				latestCommit: null,
				updateAvailable: false,
				skillNames,
				error: sanitizeSecretText(
					error instanceof Error ? error.message : String(error),
					"Update check failed",
				),
			});
		}
	}
	repos.sort((a, b) => a.repo.localeCompare(b.repo));
	return { repos, checkedAt: new Date().toISOString() };
}

async function runUpdateSkillRepo(
	ctx: NshHostContext,
	fetchOpts: SafeFetchOptions,
	rawParams: unknown,
): Promise<SkillRepoUpdateResult> {
	const installer = createSkillInstaller(ctx, fetchOpts);
	const target = parseRepoParam(rawParams);
	const installed = (await collectInstalledRepoSkills(ctx)).filter(
		(s) => s.repo.toLowerCase() === target.normalized.toLowerCase(),
	);
	if (installed.length === 0) {
		throw new NshHostError("NOT_FOUND", `No installed skills found for repository: ${target.normalized}`);
	}
	const ref = installed[0]?.ref ?? "HEAD";
	const latestCommit = await fetchLatestRepoCommit(target.owner, target.repoName, ref, fetchOpts);
	const updated: string[] = [];
	const skipped: string[] = [];
	const failed: Array<{ name: string; error: string }> = [];

	for (const skill of installed) {
		if (skill.installedCommit?.toLowerCase() === latestCommit) {
			skipped.push(skill.slug);
			continue;
		}
		try {
			let source: string;
			if (skill.subdirPath && skill.subdirPath !== ".") {
				const safeSubdir = assertSafeBundleRelativePath(skill.subdirPath);
				const encodedSubdir = safeSubdir.split("/").map(encodeURIComponent).join("/");
				source = `https://github.com/${target.owner}/${target.repoName}/tree/${latestCommit}/${encodedSubdir}`;
			} else {
				const parsedUrl = assertSafeHttpsUrl(skill.sourceUrl);
				if (parsedUrl.hostname.toLowerCase() !== "github.com") {
					throw new NshHostError(
						"SSRF_BLOCKED",
						`Refused non-GitHub skill source URL: ${parsedUrl.hostname}`,
					);
				}
				source = parsedUrl.href;
			}
			const res = await installer.installSkill({
				source,
				slug: skill.slug,
				scope: skill.scope,
				projectCwd: skill.projectCwd,
				overwrite: true,
				previewOnly: false,
			});
			if (res.blocked) {
				const reason = res.securityFindings
					.filter((f) => f.severity === "block")
					.map((f) => f.message)
					.join("; ");
				failed.push({ name: skill.slug, error: reason || "Blocked by security scanner" });
			} else {
				updated.push(skill.slug);
			}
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

	return { repo: installed[0]?.repo ?? target.normalized, updated, skipped, failed, commit: latestCommit };
}

export function createSkillRepoUpdater(
	ctx: NshHostContext,
	fetchOpts: SafeFetchOptions = {},
): Record<string, RpcHandler> {
	return {
		"settings.checkSkillRepoUpdates": () => runCheckSkillRepoUpdates(ctx, fetchOpts),
		"settings.updateSkillRepo": (rawParams: unknown) => runUpdateSkillRepo(ctx, fetchOpts, rawParams),
	};
}
