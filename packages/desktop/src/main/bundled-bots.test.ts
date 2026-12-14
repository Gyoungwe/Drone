import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { BUNDLED_BOT_DIGESTS } from "./bundled-bots-manifest";

const HARNESS = resolve(import.meta.dirname, "../../../harness");
const AGENTS = join(HARNESS, "agents");
const SKILLS = join(HARNESS, "skills");
const MANIFEST = resolve(import.meta.dirname, "bundled-bots-manifest.ts");

/** 自带定义（`agents/*.md`）与随包工作方案（`skills/<名字>/SKILL.md`）用同一份清单。 */
function actualDigests(): Record<string, string> {
	const agents = readdirSync(AGENTS)
		.filter((name) => name.endsWith(".md"))
		.map((name) => [name, join(AGENTS, name)] as const);
	const playbooks = readdirSync(SKILLS).map(
		(name) => [`playbooks/${name}/SKILL.md`, join(SKILLS, name, "SKILL.md")] as const,
	);
	return Object.fromEntries(
		[...agents, ...playbooks]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, file]) => [
				key,
				createHash("sha256").update(readFileSync(file, "utf8").replaceAll("\r\n", "\n")).digest("hex"),
			]),
	);
}

it("keeps the compiled bundled bot manifest in step with resources/bots", () => {
	const actual = actualDigests();
	if (process.env.UPDATE_BUNDLED_BOTS === "1") {
		const head = readFileSync(MANIFEST, "utf8").split("export const")[0] ?? "";
		const rows = Object.entries(actual).map(([name, digest]) => `\t${JSON.stringify(name)}: "${digest}",`);
		writeFileSync(
			MANIFEST,
			`${head}export const BUNDLED_BOT_DIGESTS: Readonly<Record<string, string>> = {\n${rows.join("\n")}\n};\n`,
		);
		return;
	}
	expect(BUNDLED_BOT_DIGESTS, "run with UPDATE_BUNDLED_BOTS=1 after changing resources/bots").toEqual(actual);
	expect(Object.keys(actual)).toEqual([
		"analysis.md",
		"knowledge.md",
		"literature.md",
		"main.md",
		"playbooks/bio-study-design/SKILL.md",
		"playbooks/capability-request/SKILL.md",
		"playbooks/differential-expression/SKILL.md",
		"playbooks/evidence-flywheel/SKILL.md",
		"playbooks/figure-aesthetic-recipe/SKILL.md",
		"playbooks/figure-source-curation/SKILL.md",
		"playbooks/knowledge-explainer/SKILL.md",
		"playbooks/knowledge-search-check/SKILL.md",
		"playbooks/knowledge-wiki-proposal/SKILL.md",
		"playbooks/literature-close-reading/SKILL.md",
		"playbooks/literature-quick-check/SKILL.md",
		"playbooks/literature-systematic-review/SKILL.md",
		"playbooks/main-candidates/SKILL.md",
		"playbooks/main-catch-up/SKILL.md",
		"playbooks/main-delegate/SKILL.md",
		"playbooks/main-deliver/SKILL.md",
		"playbooks/rebuttal-response-loop/SKILL.md",
		"playbooks/result-review/SKILL.md",
		"review.md",
	]);
});
