const OWNER_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const SCP_GIT_RE = /^(?:[A-Za-z0-9_.-]+@)([A-Za-z0-9.-]+):([^#\s?]+)$/u;
const SEG_RE = /^[A-Za-z0-9_.-]+$/u;
const REF_RE = /^[A-Za-z0-9._/-]+$/u;

export interface ParsedGitHubRepo {
	owner: string;
	repo: string;
	ref: string;
	subpath?: string;
	repository: string;
}

export function hasAsciiControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

export function normalizeHttpUrl(raw: string): string | undefined {
	if (hasAsciiControlChars(raw) || !URL.canParse(raw)) return undefined;
	const parsed = new URL(raw);
	if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) return undefined;
	const cleanPath = parsed.pathname.replace(/\/+$/u, "").replace(/\.git$/u, "");
	return `${parsed.protocol}//${parsed.host}${cleanPath}`;
}

/** Normalize a Git remote, GitHub shorthand, or HTTP(S) URL into a safe browser URL. */
export function normalizeRepositoryUrl(raw: string, allowShorthand = false): string | undefined {
	if (hasAsciiControlChars(raw)) return undefined;
	const text = raw.trim().replace(/^git\+/u, "");
	if (!text) return undefined;
	if (/^github:/iu.test(text)) {
		const slug = text
			.slice(7)
			.replace(/\.git$/u, "")
			.replaceAll(/^\/+|\/+$/gu, "");
		return OWNER_REPO_RE.test(slug) ? `https://github.com/${slug}` : undefined;
	}
	const scp = text.match(SCP_GIT_RE);
	if (scp?.[1] && scp[2]) {
		return normalizeHttpUrl(
			`https://${scp[1]}/${scp[2].replace(/\.git$/u, "").replaceAll(/^\/+|\/+$/gu, "")}`,
		);
	}
	if (/^ssh:\/\//iu.test(text)) {
		if (!URL.canParse(text)) return undefined;
		const parsed = new URL(text);
		const path = parsed.pathname.replace(/\.git$/u, "").replaceAll(/^\/+|\/+$/gu, "");
		return parsed.hostname && path ? normalizeHttpUrl(`https://${parsed.hostname}/${path}`) : undefined;
	}
	if (allowShorthand && OWNER_REPO_RE.test(text.replace(/\.git$/u, ""))) {
		return `https://github.com/${text.replace(/\.git$/u, "")}`;
	}
	return normalizeHttpUrl(text);
}

/** Parse and validate an `https://github.com/<owner>/<repo>[/tree/<ref>[/<subpath>]]` skill URL. */
export function parseGitHubSkillRepoUrl(rawUrl: string): ParsedGitHubRepo {
	if (!rawUrl || rawUrl.length > 4096 || hasAsciiControlChars(rawUrl) || !URL.canParse(rawUrl))
		throw new Error("Invalid GitHub repository URL");
	const trimmed = rawUrl.trim();
	if (/(?:^|\/)(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:\/|$)/iu.test(trimmed))
		throw new Error("GitHub skill subpath is invalid");
	const url = new URL(trimmed);
	if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com")
		throw new Error("Only https://github.com/<owner>/<repo> URLs are supported for skill updates");
	if (url.username || url.password || url.search || url.hash)
		throw new Error("GitHub repository URL must not include credentials, query strings, or fragments");
	const segs = url.pathname.split("/").filter(Boolean);
	const [owner = "", rawRepo = ""] = segs;
	const repo = rawRepo.replace(/\.git$/u, "");
	const badName = (s: string) => !SEG_RE.test(s) || s === "." || s === "..";
	if (segs.length < 2 || badName(owner) || badName(repo))
		throw new Error("GitHub owner or repository name is invalid");
	let ref = "HEAD";
	let subpath: string | undefined;
	if (segs[2] === "tree" && segs.length >= 4) {
		try {
			ref = decodeURIComponent(segs[3] ?? "");
		} catch {
			throw new Error("GitHub ref is invalid");
		}
		if (!REF_RE.test(ref) || ref.includes("..")) throw new Error("GitHub ref is invalid");
		if (segs.length > 4) {
			let parts: string[];
			try {
				parts = segs.slice(4).map((p) => decodeURIComponent(p));
			} catch {
				throw new Error("GitHub skill subpath is invalid");
			}
			if (parts.some((p) => !p || p === "." || p === ".." || /[\\/]/u.test(p) || hasAsciiControlChars(p)))
				throw new Error("GitHub skill subpath is invalid");
			subpath = parts.join("/");
		}
	}
	return {
		owner,
		repo,
		ref,
		...(subpath ? { subpath } : {}),
		repository: `https://github.com/${owner}/${repo}`,
	};
}
