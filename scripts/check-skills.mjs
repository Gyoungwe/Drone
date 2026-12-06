#!/usr/bin/env node
/**
 * check:skills — static check of skill text (SKILL.md and every other .md in the skill's folder, e.g.
 * references/) for three kinds of reference that rot silently:
 *
 * - tool names: a backticked call (`name(` …) or a backticked snake_case word whose first segment is the family
 *   of a known tool (`research_…`, `knowledge_…`) must name a registered tool;
 * - domain ids: frontmatter `domain:`, ids inside `capability_load(…)` and the first column of a `domains.md`
 *   table must be ids from the harness domain table (packages/harness/src/router/domains.ts);
 * - relative links: `[text](path)` must resolve to an existing file.
 * Frontmatter `pin:` must be `true` or `false`.
 *
 * Known tools are every `name: "…"` literal (or `…TOOL… = "…"` constant) in code under the tool roots, plus
 * Pi's built-in tools. Pass the Drone harness as a tool root when skills call `capability_load`.
 *
 * Usage: node scripts/check-skills.mjs [--skills <dir>]… [--tools <dir>]… [--sources <research-skill-sources.json>]
 * With no --skills/--tools it checks this repository's own skills (desktop skills and bot playbooks) against
 * tools in packages/ and staged extension packages.
 * The extension repository can run it from a Drone checkout, e.g.
 *   node ../Drone/scripts/check-skills.mjs --skills packages --tools packages \
 *     --tools ../Drone/packages/harness/src --sources packages/pi-research-skills/research-skill-sources.json
 * --sources also checks that the harness domain table still equals the skill-sources `domains` list.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./is-main-module.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DOMAINS_FILE = join(ROOT, "packages/harness/src/router/domains.ts");
/** Host-owned skills. Vendored extension skills are release copies: the extension repository checks them. */
const DEFAULT_SKILL_ROOTS = ["packages/desktop/resources/skills", "packages/harness/skills"];
const DEFAULT_TOOL_ROOTS = ["packages", "packages/desktop/extension-packages/node_modules/@gyoungwe"];
/** Pi built-ins with an underscore (others never look like a tool reference here). */
const PI_BUILTIN_TOOLS = ["tool_search", "apply_patch"];
/** `name: "x_y"` in a tool definition, or a `…TOOL… = "x_y"` constant that one refers to. */
const TOOL_NAME_LITERAL =
	/\bname:\s*["'`]([a-z][a-z0-9]*_[a-z0-9_]+)["'`]|\b[A-Z0-9_]*TOOL[A-Z0-9_]*\s*=\s*["'`]([a-z][a-z0-9]*_[a-z0-9_]+)["'`]/g;
const CODE_EXT = new Set([".ts", ".mts", ".js", ".mjs", ".cjs"]);
const TEST_FILE = /\.(?:test|spec)\.[^/\\]+$/u;
const SKIP_DIRS = new Set(["node_modules", ".git", "out", "coverage", "test", "tests", "__tests__"]);

function walk(dir, visit) {
	if (!existsSync(dir)) return;
	for (const name of readdirSync(dir)) {
		if (SKIP_DIRS.has(name)) continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path, visit);
		else visit(path);
	}
}

/** `{ id: "…", label: "…" }` rows of DOMAIN_TABLE, without importing TypeScript. */
export function readDomainTable(file = DOMAINS_FILE) {
	const text = readFileSync(file, "utf8");
	const table = text.match(/export const DOMAIN_TABLE = \[([\s\S]*?)\] as const;/)?.[1];
	if (!table) throw new Error(`${file}: DOMAIN_TABLE not found`);
	return [...table.matchAll(/\{\s*id:\s*"([^"]+)",\s*label:\s*"([^"]+)"\s*\}/g)].map(([, id, label]) => ({
		id,
		label,
	}));
}

export function collectTools(roots) {
	const tools = new Set(PI_BUILTIN_TOOLS);
	for (const root of roots)
		walk(root, (file) => {
			if (!CODE_EXT.has(extname(file)) || file.endsWith(".d.ts") || TEST_FILE.test(file)) return;
			for (const match of readFileSync(file, "utf8").matchAll(TOOL_NAME_LITERAL))
				tools.add(match[1] ?? match[2]);
		});
	return tools;
}

function frontmatterOf(text) {
	return text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
}

function frontmatterValue(frontmatter, key) {
	const raw = frontmatter.match(new RegExp(`^\\s*${key}:[ \\t]*(.*?)[ \\t]*$`, "m"))?.[1];
	return raw?.replace(/^(["'])(.*)\1$/, "$2").trim() || undefined;
}

function lineOf(text, index) {
	return text.slice(0, index).split("\n").length;
}

function checkTools(text, tools, report) {
	const families = new Set([...tools].map((tool) => tool.split("_")[0]));
	for (const match of text.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(\(?)/g)) {
		const [, name, call] = match;
		const looksLikeTool = call === "(" || families.has(name.split("_")[0]);
		if (looksLikeTool && !tools.has(name)) report(lineOf(text, match.index), `unknown tool \`${name}\``);
	}
}

function domainRefs(text, file) {
	const refs = [];
	const declared = frontmatterValue(frontmatterOf(text), "domain");
	if (declared) refs.push({ id: declared, index: text.indexOf(declared) });
	for (const call of text.matchAll(/capability_load\(([^)]*)\)/g))
		for (const id of call[1].matchAll(/["']([^"']+)["']/g)) refs.push({ id: id[1], index: call.index });
	if (file.endsWith("domains.md"))
		for (const row of text.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)) refs.push({ id: row[1], index: row.index });
	return refs;
}

function checkLinks(text, file, report) {
	for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
		const target = match[1].split("#")[0];
		if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) continue;
		if (!existsSync(resolve(dirname(file), decodeURIComponent(target))))
			report(lineOf(text, match.index), `broken link ${match[1]}`);
	}
}

/** Problems in one markdown file, as `path:line: message`. */
export function checkFile(file, { tools, domainIds }) {
	const text = readFileSync(file, "utf8");
	const problems = [];
	const report = (line, message) =>
		problems.push(`${relative(ROOT, file).replaceAll("\\", "/")}:${line}: ${message}`);
	checkTools(text, tools, report);
	for (const ref of domainRefs(text, file))
		if (!domainIds.has(ref.id)) report(lineOf(text, ref.index), `unknown domain id "${ref.id}"`);
	const pin = frontmatterValue(frontmatterOf(text), "pin");
	if (pin !== undefined && pin !== "true" && pin !== "false")
		report(1, `pin must be true or false, got "${pin}"`);
	checkLinks(text, file, report);
	return problems;
}

/** Every .md inside each folder that holds a SKILL.md, below the given roots. */
export function skillFiles(roots) {
	const files = new Set();
	for (const root of roots)
		walk(root, (file) => {
			if (!file.endsWith("SKILL.md")) return;
			walk(dirname(file), (inner) => inner.endsWith(".md") && files.add(inner));
		});
	return [...files].sort();
}

export function compareSources(table, sourcesFile) {
	const sources = JSON.parse(readFileSync(sourcesFile, "utf8")).domains ?? [];
	const want = JSON.stringify(sources.map(({ id, label }) => ({ id, label })));
	return want === JSON.stringify(table)
		? []
		: [
				`${relative(ROOT, DOMAINS_FILE).replaceAll("\\", "/")}: DOMAIN_TABLE differs from ${sourcesFile} domains; copy it again`,
			];
}

function parseArgs(argv) {
	const options = { skills: [], tools: [], sources: undefined };
	for (let i = 0; i < argv.length; i += 2) {
		const [flag, value] = [argv[i], argv[i + 1]];
		if (!value || !["--skills", "--tools", "--sources"].includes(flag)) throw new Error(`usage: ${flag}`);
		if (flag === "--sources") options.sources = resolve(value);
		else options[flag.slice(2)].push(resolve(value));
	}
	return options;
}

export function runCheck({ skills, tools, sources }) {
	const table = readDomainTable();
	const context = { tools: collectTools(tools), domainIds: new Set(table.map((domain) => domain.id)) };
	const files = skillFiles(skills);
	const problems = files.flatMap((file) => checkFile(file, context));
	if (sources) problems.push(...compareSources(table, sources));
	return { files: files.length, problems };
}

if (isMainModule(import.meta.url)) {
	const options = parseArgs(process.argv.slice(2));
	const { files, problems } = runCheck({
		skills: options.skills.length ? options.skills : DEFAULT_SKILL_ROOTS.map((dir) => join(ROOT, dir)),
		tools: options.tools.length ? options.tools : DEFAULT_TOOL_ROOTS.map((dir) => join(ROOT, dir)),
		sources: options.sources,
	});
	for (const problem of problems) console.error(problem);
	console.log(`check:skills: ${files} files, ${problems.length} problem(s)`);
	if (problems.length) process.exitCode = 1;
}
