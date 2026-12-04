import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { collectTools, readDomainTable, runCheck } from "./check-skills.mjs";

const root = mkdtempSync(join(tmpdir(), "check-skills-"));
after(() => rmSync(root, { recursive: true, force: true }));

function put(path, text) {
	const file = join(root, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
	return file;
}

const TOOL_SRC = put(
	"tools/index.ts",
	'pi.registerTool({ name: "research_read_source" });\nexport const TIDY_TOOL = "knowledge_tidy_plan";\nconst LOAD_TOOL = "capability_load";\n',
);

function check(skillDir, sources) {
	return runCheck({ skills: [join(root, skillDir)], tools: [dirname(TOOL_SRC)], sources }).problems;
}

test("a skill whose tools, domain ids and links all resolve passes", () => {
	put(
		"good/research-workflow/references/domains.md",
		"| id | when |\n|---|---|\n| `single-cell-omics` | omics |\n",
	);
	put(
		"good/research-workflow/SKILL.md",
		[
			"---",
			"name: research-workflow",
			"description: x",
			"metadata:",
			"  pin: true",
			"  domain: research-planning",
			"---",
			"Call `research_read_source`, then `knowledge_tidy_plan`; keep `source_paths` as is.",
			'Expand with `capability_load({domains: ["knowledge-base"]})` — see [domains](references/domains.md#ids).',
			"Search with `tool_search` or read [the docs](https://example.org/x).",
		].join("\n"),
	);
	assert.deepEqual(check("good"), []);
});

test("reports unknown tools, unknown domain ids, a bad pin and broken links with file and line", () => {
	put("bad/old/references/domains.md", "| `single-cell` | omics |\n| `genomics` | genomes |\n");
	put(
		"bad/old/SKILL.md",
		[
			"---",
			"name: old",
			"description: x",
			"metadata:",
			"  pin: yes",
			"  domain: knowledge",
			"---",
			"Use `research_search_everything` and `made_up(x)`.",
			'Expand `capability_load({domains: ["figures"]})`; read [missing](references/nope.md).',
		].join("\n"),
	);
	const problems = check("bad").map((line) => line.replace(/^.*?bad\//, ""));
	assert.deepEqual(
		problems.sort(),
		[
			'old/SKILL.md:1: pin must be true or false, got "yes"',
			'old/SKILL.md:6: unknown domain id "knowledge"',
			"old/SKILL.md:8: unknown tool `made_up`",
			"old/SKILL.md:8: unknown tool `research_search_everything`",
			'old/SKILL.md:9: unknown domain id "figures"',
			"old/SKILL.md:9: broken link references/nope.md",
			'old/references/domains.md:1: unknown domain id "single-cell"',
		].sort(),
	);
});

test("--sources catches a harness domain table that drifted from research-skill-sources.json", () => {
	const table = readDomainTable();
	assert.equal(table.length, 15);
	const same = put("sources/same.json", JSON.stringify({ domains: table }));
	assert.deepEqual(check("good", same), []);
	const drifted = put("sources/drifted.json", JSON.stringify({ domains: [...table.slice(1), table[0]] }));
	assert.match(check("good", drifted).join("\n"), /DOMAIN_TABLE differs/);
});

test("collectTools ignores *.test.* and *.spec.* files under src/", () => {
	const dir = join(root, "ignore-tests");
	put("ignore-tests/src/real.ts", 'pi.registerTool({ name: "real_tool" });\n');
	put("ignore-tests/src/foo.test.ts", 'const fake = { name: "research_fake" };\n');
	put("ignore-tests/src/bar.spec.mts", 'const fake2 = { name: "knowledge_fake" };\n');
	const tools = collectTools([dir]);
	assert.equal(tools.has("real_tool"), true);
	assert.equal(tools.has("research_fake"), false);
	assert.equal(tools.has("knowledge_fake"), false);
});

test("the repository's own skills pass without staged extension packages", () => {
	const problems = runCheck({
		skills: ["packages/desktop/resources/skills", "packages/harness/skills"],
		tools: ["packages", "vendor/plugins"],
	}).problems;
	assert.deepEqual(problems, []);
});

test("the repository's own skills pass", () => {
	const problems = runCheck({
		skills: ["packages/desktop/resources/skills", "packages/harness/skills"],
		tools: ["packages", "vendor/plugins", "packages/desktop/extension-packages/node_modules/@gyoungwe"],
	}).problems;
	assert.deepEqual(problems, []);
});
