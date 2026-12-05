/**
 * 解析 vercel-labs/skills（skills.sh）生态常见简写与 GitHub blob/tree 链接：
 * - 单技能（kind: "skill"）：
 *   - `owner/repo@skill-name` → 依次尝试 `.../HEAD/skills/<skill-name>/SKILL.md` 与 `.../HEAD/<skill-name>/SKILL.md`
 *   - `https://github.com/<owner>/<repo>/blob/<ref>/<path>` → `https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>`
 * - Git 技能源（kind: "skillRepo"）：
 *   - `owner/repo` → `https://github.com/<owner>/<repo>.git`
 *   - `https://github.com/<owner>/<repo>/tree/<ref>(/<subpath>)?` → `{ source, ref, subpath }`
 */

const OWNER_REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const SKILL_SHORTHAND = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)@([A-Za-z0-9_./-]+)$/;
const REPO_SHORTHAND = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

export interface ResolvedSkillRepoSource {
	source: string;
	ref?: string;
	subpath?: string;
}

function cleanRepoName(repo: string): string {
	return repo.endsWith(".git") ? repo.slice(0, -4) : repo;
}

function hasUnsafePathSegment(path: string): boolean {
	return path.split("/").some((part) => part === "" || part === "." || part === "..");
}

function parseGitHubUrl(input: string): string[] | null {
	try {
		const url = new URL(input);
		if (url.protocol !== "https:" || url.hostname !== "github.com") return null;
		return url.pathname
			.split("/")
			.filter(Boolean)
			.map((segment) => decodeURIComponent(segment));
	} catch {
		return null;
	}
}

/** 将单个 SKILL.md 输入归一化为可按序尝试的 HTTPS 候选地址列表。 */
export function resolveSkillUrlCandidates(rawInput: string): string[] {
	const input = rawInput.trim();
	if (!input) return [];

	const shortMatch = SKILL_SHORTHAND.exec(input);
	if (shortMatch) {
		const [, owner, rawRepo, rawSkill] = shortMatch;
		if (owner && rawRepo && rawSkill) {
			const repo = cleanRepoName(rawRepo);
			const skillPath = rawSkill.replaceAll(/^\/+|\/+$/g, "");
			if (
				OWNER_REPO_SEGMENT.test(owner) &&
				OWNER_REPO_SEGMENT.test(repo) &&
				skillPath &&
				!hasUnsafePathSegment(skillPath)
			) {
				const encodedPath = skillPath.split("/").map(encodeURIComponent).join("/");
				return [
					`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/skills/${encodedPath}/SKILL.md`,
					`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${encodedPath}/SKILL.md`,
				];
			}
		}
	}

	const segments = parseGitHubUrl(input);
	if (segments && segments.length >= 5 && segments[2] === "blob") {
		const [owner, rawRepo, , ref, ...rest] = segments;
		if (owner && rawRepo && ref && rest.length > 0) {
			const repo = cleanRepoName(rawRepo);
			if (OWNER_REPO_SEGMENT.test(owner) && OWNER_REPO_SEGMENT.test(repo)) {
				const encodedRest = rest.map(encodeURIComponent).join("/");
				return [
					`https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(ref)}/${encodedRest}`,
				];
			}
		}
	}

	return [input];
}

/** 将 Git 技能源输入归一化为 `{ source, ref?, subpath? }`，供 `addSkillRepository({ kind: "git", ... })` 使用。 */
export function resolveSkillRepoSource(rawInput: string): ResolvedSkillRepoSource {
	const input = rawInput.trim();
	if (!input) return { source: "" };

	const shortMatch = REPO_SHORTHAND.exec(input);
	if (shortMatch) {
		const [, owner, rawRepo] = shortMatch;
		if (owner && rawRepo) {
			const repo = cleanRepoName(rawRepo);
			if (OWNER_REPO_SEGMENT.test(owner) && OWNER_REPO_SEGMENT.test(repo)) {
				return { source: `https://github.com/${owner}/${repo}.git` };
			}
		}
	}

	const segments = parseGitHubUrl(input);
	if (segments && segments.length >= 4 && segments[2] === "tree") {
		const [owner, rawRepo, , ref, ...rest] = segments;
		if (owner && rawRepo && ref) {
			const repo = cleanRepoName(rawRepo);
			if (OWNER_REPO_SEGMENT.test(owner) && OWNER_REPO_SEGMENT.test(repo)) {
				const subpath = rest.length > 0 ? rest.join("/") : undefined;
				return {
					source: `https://github.com/${owner}/${repo}.git`,
					ref,
					...(subpath ? { subpath } : {}),
				};
			}
		}
	}

	return { source: input };
}
