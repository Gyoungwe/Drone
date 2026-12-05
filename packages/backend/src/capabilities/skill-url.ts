import { scanSkillMarkdown } from "@gyoungwe/drone-harness/guards";
import {
	decodeUtf8Text,
	downloadHttps,
	type HttpsDownloadFetcher,
	parseHttpsUrl,
} from "../services/https-download";
import { parseFrontmatter } from "../session-engine/sdk";

/**
 * Download one raw `SKILL.md` (or `skill.md`) from an https URL and validate it as a Pi skill:
 * YAML frontmatter with a lowercase `name` (it becomes the skill directory) and a non-empty
 * `description`. The bytes and SHA-256 are returned so the caller can stage exactly what the
 * user confirmed.
 */
const MAX_SKILL_BYTES = 1024 * 1024;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u;

export interface SkillMarkdownDownload {
	readonly url: string;
	readonly finalUrl: string;
	readonly sha256: string;
	readonly bytes: Buffer;
	readonly name: string;
	readonly description: string;
}

function assertSkillFileName(url: string): void {
	const last = decodeURIComponent(parseHttpsUrl(url).pathname.split("/").pop() ?? "");
	if (last.toLowerCase() !== "skill.md") throw new Error("Skill URL must point to a SKILL.md file");
}

/** Pure frontmatter check shared by the download and its tests. */
export function parseSkillMarkdown(text: string): { name: string; description: string } {
	let frontmatter: Record<string, unknown>;
	try {
		frontmatter = parseFrontmatter<Record<string, unknown>>(text).frontmatter;
	} catch {
		throw new Error("SKILL.md frontmatter is not valid YAML");
	}
	const { name, description } = frontmatter;
	if (typeof name !== "string" || !SKILL_NAME.test(name))
		throw new Error("SKILL.md must declare a lowercase name (letters, digits and dashes)");
	if (typeof description !== "string" || !description.trim() || description.length > 4096)
		throw new Error("SKILL.md must declare a description");
	return { name, description: description.trim() };
}

export async function downloadSkillMarkdown(
	url: string,
	fetcher?: HttpsDownloadFetcher,
): Promise<SkillMarkdownDownload> {
	assertSkillFileName(url);
	const download = await downloadHttps(url, {
		maxBytes: MAX_SKILL_BYTES,
		accept: "text/markdown, text/plain;q=0.9, */*;q=0.1",
		fetcher,
	});
	const text = decodeUtf8Text(download.bytes);
	const scan = scanSkillMarkdown(text, download.finalUrl);
	if (scan.blocked) {
		const reasons = scan.findings
			.filter((item) => item.severity === "critical")
			.map((item) => item.message)
			.join("; ");
		throw new Error(`SKILL.md failed static security scan: ${reasons}`);
	}
	const { name, description } = parseSkillMarkdown(text);
	return { ...download, name, description };
}
