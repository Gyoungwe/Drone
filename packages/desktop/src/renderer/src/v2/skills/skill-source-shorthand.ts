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
const SKILL_SHORTHAND = /^([^/\s@]+)\/([^/\s@]+)@([^\s@]+)$/;
const REPO_SHORTHAND = /^([^/\s@]+)\/([^/\s@]+)$/;
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const SCP_GIT_URL = /^[A-Za-z0-9_][\w.-]*@[A-Za-z0-9][\w.-]*:([A-Za-z0-9._/-]+)$/;

export interface ResolvedSkillRepoSource {
	source: string;
	ref?: string;
	subpath?: string;
}

function cleanRepoName(repo: string): string {
	return repo.endsWith(".git") ? repo.slice(0, -4) : repo;
}

function isSafeRepoSegment(segment: string): boolean {
	return OWNER_REPO_SEGMENT.test(segment) && segment !== "." && segment !== ".." && !segment.includes("..");
}

function hasUnsafePathSegment(parts: readonly string[]): boolean {
	return (
		parts.length === 0 ||
		parts.some((part) => part === "" || part === "." || part === ".." || part.includes("\\"))
	);
}

function rawUrlPathHasUnsafeSegment(rawUrl: string): boolean {
	const afterScheme = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
	const slashIdx = afterScheme.indexOf("/");
	if (slashIdx < 0) return false;
	const rawPath = (afterScheme.slice(slashIdx + 1).split(/[?#]/)[0] ?? "").replaceAll(/\/+$/g, "");
	if (!rawPath) return false;
	return rawPath.split("/").some((segment) => {
		if (segment === "") return true;
		try {
			const decoded = decodeURIComponent(segment);
			return decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\");
		} catch {
			return true;
		}
	});
}

function parseUrlStrict(input: string, allowedProtocols: ReadonlySet<string>): URL {
	let url: URL;
	try {
		url = new URL(input);
	} catch {
		throw new Error(`Invalid URL: ${input}`);
	}
	if (!allowedProtocols.has(url.protocol)) {
		throw new Error(`Unsupported URL protocol: ${url.protocol}`);
	}
	if (url.username || url.password) {
		throw new Error("URLs with embedded credentials are not allowed");
	}
	if (rawUrlPathHasUnsafeSegment(input)) {
		throw new Error("Unsafe path segment in URL");
	}
	return url;
}

function decodePathSegments(url: URL): string[] {
	const raw = url.pathname.replaceAll(/^\/+|\/+$/g, "");
	if (!raw) return [];
	return raw.split("/").map((segment) => {
		try {
			return decodeURIComponent(segment);
		} catch {
			throw new Error("Malformed percent-encoding in URL path");
		}
	});
}

/** 将单个 SKILL.md 输入归一化为可按序尝试的 HTTPS 候选地址列表。 */
export function resolveSkillUrlCandidates(rawInput: string): string[] {
	const input = rawInput.trim();
	if (!input) return [];

	if (URL_SCHEME.test(input)) {
		const url = parseUrlStrict(input, new Set(["https:"]));
		if (url.hostname === "github.com") {
			const segments = decodePathSegments(url);
			if (segments.length >= 5 && segments[2] === "blob") {
				const [owner, rawRepo, , ref, ...rest] = segments;
				const repo = rawRepo ? cleanRepoName(rawRepo) : "";
				if (!owner || !repo || !isSafeRepoSegment(owner) || !isSafeRepoSegment(repo)) {
					throw new Error("Invalid GitHub repository owner or name");
				}
				if (!ref || ref === "." || ref === ".." || hasUnsafePathSegment(rest)) {
					throw new Error("Invalid path segment in GitHub skill URL");
				}
				const encodedRest = rest.map(encodeURIComponent).join("/");
				return [
					`https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(ref)}/${encodedRest}`,
				];
			}
		}
		return [url.href];
	}

	const shortMatch = SKILL_SHORTHAND.exec(input);
	if (shortMatch) {
		const [, owner, rawRepo, rawSkill] = shortMatch;
		const repo = rawRepo ? cleanRepoName(rawRepo) : "";
		if (!owner || !repo || !isSafeRepoSegment(owner) || !isSafeRepoSegment(repo)) {
			throw new Error("Invalid owner/repo shorthand");
		}
		const skillParts = (rawSkill ?? "").split("/");
		if (hasUnsafePathSegment(skillParts)) {
			throw new Error("Invalid skill path in owner/repo@skill shorthand");
		}
		const encodedPath = skillParts.map(encodeURIComponent).join("/");
		return [
			`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/skills/${encodedPath}/SKILL.md`,
			`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${encodedPath}/SKILL.md`,
		];
	}

	throw new Error("Expected owner/repo@skill shorthand or an https:// SKILL.md URL");
}

/** 将 Git 技能源输入归一化为 `{ source, ref?, subpath? }`，供 `addSkillRepository({ kind: "git", ... })` 使用。 */
export function resolveSkillRepoSource(rawInput: string): ResolvedSkillRepoSource {
	const input = rawInput.trim();
	if (!input) return { source: "" };

	const scpMatch = SCP_GIT_URL.exec(input);
	if (scpMatch) {
		const repoPath = scpMatch[1] ?? "";
		if (hasUnsafePathSegment(repoPath.split("/"))) {
			throw new Error("Invalid path segment in SCP Git URL");
		}
		return { source: input };
	}

	if (URL_SCHEME.test(input)) {
		const url = parseUrlStrict(input, new Set(["https:", "ssh:", "git:"]));
		if (url.protocol === "https:" && url.hostname === "github.com") {
			const segments = decodePathSegments(url);
			if (segments.length >= 4 && segments[2] === "tree") {
				const [owner, rawRepo, , ref, ...rest] = segments;
				const repo = rawRepo ? cleanRepoName(rawRepo) : "";
				if (!owner || !repo || !isSafeRepoSegment(owner) || !isSafeRepoSegment(repo)) {
					throw new Error("Invalid GitHub repository owner or name");
				}
				if (!ref || ref === "." || ref === "..") {
					throw new Error("Invalid ref in GitHub tree URL");
				}
				if (rest.length > 0 && hasUnsafePathSegment(rest)) {
					throw new Error("Invalid subpath in GitHub tree URL");
				}
				const subpath = rest.length > 0 ? rest.join("/") : undefined;
				return {
					source: `https://github.com/${owner}/${repo}.git`,
					ref,
					...(subpath ? { subpath } : {}),
				};
			}
		}
		return { source: url.href };
	}

	const shortMatch = REPO_SHORTHAND.exec(input);
	if (shortMatch) {
		const [, owner, rawRepo] = shortMatch;
		const repo = rawRepo ? cleanRepoName(rawRepo) : "";
		if (!owner || !repo || !isSafeRepoSegment(owner) || !isSafeRepoSegment(repo)) {
			throw new Error("Invalid owner/repo shorthand");
		}
		return { source: `https://github.com/${owner}/${repo}.git` };
	}

	throw new Error("Expected owner/repo shorthand or an https:// / ssh:// Git repository URL");
}
