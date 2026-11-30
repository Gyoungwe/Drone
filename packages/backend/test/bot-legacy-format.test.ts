import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseBotFile } from "../src/bots/definition";
import { discoverAgents as newDiscover, parseAgentMarkdown as newParse } from "../src/tools/subagent/agents";
import {
	discoverAgents as oldDiscover,
	parseAgentMarkdown as oldParse,
} from "./fixtures/base-agents-0ca0fa40";

// T657 round 2: the review's 66 header shapes. A file without a valid `id:` reads its old fields with
// the old line rules, so every shape must parse exactly like the base (0ca0fa40) parser.

const H = (head: string, body = "\nbody text\n") => `---\n${head}\n---${body}`;
const CASES: Record<string, string> = {
	colonInValue: H("name: a\ndescription: Uses tools: read and grep"),
	colonNoSpace: H("name: a\ndescription: see http://x.y/z\nmodel: openai:gpt-4o"),
	hashComment: H("name: a\ndescription: does x # note"),
	hashNoSpace: H("name: a\ndescription: C# helper"),
	hashLeading: H("name: a\ndescription: #tag first"),
	doubleQuoted: H('name: "a"\ndescription: "say \\"hi\\""'),
	singleQuotedEsc: H("name: a\ndescription: 'it''s fine'"),
	quoteInside: H('name: a\ndescription: the "best" one'),
	unbalancedQuote: H('name: a\ndescription: "open only'),
	toolsComma: H("name: a\ntools: read, grep, find"),
	toolsBracket: H("name: a\ntools: [read, grep]"),
	toolsQuotedItems: H("name: a\ntools: [\"read\", 'grep']"),
	toolsEmpty: H("name: a\ntools:"),
	toolsEmptyBracket: H("name: a\ntools: []"),
	toolsComment: H("name: a\ntools: read, grep # only these"),
	toolsBlockList: H("name: a\ntools:\n  - read\n  - grep"),
	yes: H("name: yes\ndescription: no"),
	trueBool: H("name: True\ndescription: false"),
	nullName: H("name: null"),
	tildeName: H("name: ~"),
	nullDesc: H("name: a\ndescription: null\nmodel: null"),
	numName: H("name: 007\ndescription: 1.0"),
	hexName: H("name: 0x1F"),
	floatName: H("name: 1e3\nmodel: 1.50"),
	infName: H("name: .inf"),
	dateish: H("name: a\ndescription: 2024-01-01"),
	dupKeys: H("name: a\nname: b\ndescription: first\ndescription: second"),
	indented: H("  name: a\n  description: x"),
	mixedIndent: H("name: a\n  description: x"),
	continuation: H("name: a\ndescription: first line\n  second line"),
	crlf: H("name: a\ndescription: x\ntools: read, grep").replace(/\n/g, "\r\n"),
	noBody: "---\nname: a\ndescription: x\n---",
	noBodyNl: "---\nname: a\ndescription: x\n---\n",
	bom: `\uFEFF${H("name: a")}`,
	flowMap: H("name: a\ndescription: {x}"),
	flowSeqName: H("name: [a]"),
	atSign: H("name: a\ndescription: @mention"),
	backtick: H("name: a\ndescription: `code`"),
	alias: H("name: a\ndescription: *star"),
	anchor: H("name: a\ndescription: &x y"),
	tag: H("name: a\ndescription: !important thing"),
	pipe: H("name: a\ndescription: |"),
	gt: H("name: a\ndescription: >"),
	dashValue: H("name: a\ndescription: - item"),
	percent: H("name: a\ndescription: %d done"),
	question: H("name: a\ndescription: ? maybe"),
	tabs: H("name:\ta\ndescription:\tx"),
	keyUnderscore: H("name: a\nmcp-servers: [x, y]\nmcp: read-local"),
	mcpServersBoth: H("name: a\nmcpServers: x\nmcp-servers: y"),
	mcpOther: H("name: a\nmcp: full"),
	emptyName: H('name: ""'),
	unknownKeyObj: H("name: a\nfoo:\n  bar: 1"),
	commentLine: H("# comment\nname: a"),
	trailingSpaces: H("name: a   \ndescription:   x   "),
	numberedTools: H("name: a\ntools: 1, 2"),
	memoryOld: H("name: a\nmemory: lots"),
	scheduleOld: H("name: a\nschedule: daily"),
	idOld: H("name: a\nid: My Agent"),
	chineseColon: H("name: 侦察\ndescription: 用法：读文件"),
	windowsPath: H("name: a\ndescription: C:\\Users\\x"),
	urlModel: H("name: a\nmodel: openrouter/anthropic/claude-3.5"),
	trailingDash: "---\nname: a\n--- \nbody",
	dashesInBody: H("name: a", "\nline\n---\nmore\n"),
	keyNoSpace: H("name:a\ndescription:x"),
	upperKey: H("Name: a\nname: b"),
	emptyHeader: "---\n---\nbody",
};

const strip = (value: unknown) =>
	value ? JSON.parse(JSON.stringify(value, (key, item) => (key === "bot" ? undefined : item))) : value;

it("parses all 66 header shapes exactly like the base parser", () => {
	expect(Object.keys(CASES)).toHaveLength(66);
	const diffs = Object.entries(CASES)
		.filter(([, content]) => {
			const before = JSON.stringify(strip(oldParse(content, "/p.md", "user")));
			return before !== JSON.stringify(strip(newParse(content, "/p.md", "user")));
		})
		.map(([label]) => label);
	expect(diffs).toEqual([]);
});

it("discovers the same agents as the base for duplicate, overriding and reserved names", async () => {
	const root = mkdtempSync(join(tmpdir(), "drone-legacy-discover-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "proj");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
	writeFileSync(join(agentDir, "agents", "a1.md"), H("name: dup\ndescription: first"));
	writeFileSync(join(agentDir, "agents", "a2.md"), H("name: dup\ndescription: second"));
	writeFileSync(join(agentDir, "agents", "b.md"), H("name: scout\ndescription: mine"));
	writeFileSync(join(agentDir, "agents", "c.md"), H("name: helper\ntools:\n  - read\n  - bash"));
	writeFileSync(join(cwd, ".pi", "agents", "c.md"), H("name: helper\ndescription: proj"));
	writeFileSync(join(cwd, ".pi", "agents", "d.md"), H("name: knowledge-navigator\ndescription: hijack"));
	for (const projectTrusted of [false, true]) {
		const before = (await oldDiscover(cwd, { projectTrusted, agentDir })).map(strip);
		const after = (await newDiscover(cwd, { projectTrusted, agentDir })).map(strip);
		expect(after).toEqual(before);
	}
});

it("parses the re-review's 24 shapes plus 5 new-field collisions like the base and keeps them dispatchable like the base", () => {
	const MORE: Record<string, string> = {
		quotedList: H('name: a\ntools: "read, grep"'),
		mixedQuotesComment: H("name: a\ntools: ['read', \"grep\" ] # c"),
		unterminated: H('name: a\ndescription: "unterminated'),
		spaced: H("name:   spaced   value   "),
		modelComment: H("name: a\nmodel: anthropic/claude # pick"),
		mcpServersQuoted: H('name: a\nmcpServers: [x, "y z"]\nmcp: "none"'),
		emptyId: H("name: a\nid:"),
		badId: H("name: a\nid: Bad Id"),
		memoryCollision: H("name: a\nmemory: lots"),
		draftCollision: H("name: a\ndraft: true"),
		draftYes: H("name: a\ndraft: yes"),
		scheduleCollision: H("name: a\nschedule: daily"),
		avatarCollision: H("name: a\navatar: [x]"),
		crlfBlockList: "---\r\nname: a\r\ntools:\r\n  - read\r\n---\r\nbody",
		openerTrailingSpace: "--- \nname: a\n---\nbody",
		bodyFrontmatter: "---\nname: a\n---\n---\nname: b\n---\n",
		blockScalarDesc: H("name: a\ndescription: |\n  multi\n  line"),
		emptyToolItems: H("name: a\ntools: read,,grep,"),
		quotedNameComment: H("name: 'a' # x"),
		tabContinuation: H("name: a\ndescription: x\n\tmore"),
		nestedId: H("name: a\nmeta:\n  id: nested"),
		noClose: "---\nname: a\nbody",
		upperId: H("name: a\nID: upper"),
		bomOpener: `\uFEFF---\nname: a\n---\nbody`,
		memoryNonsense: H("name: a\nmemory: nonsense"),
		scheduleGarbage: H("name: a\nschedule: 乱写 [ : }"),
		draftTrue: H("name: a\ndraft: true"),
		idWithSpaces: H("name: a\nid: my agent"),
		idEmpty: H("name: a\nid: "),
	};
	expect(Object.keys(MORE)).toHaveLength(29);
	const diffs: string[] = [];
	for (const [label, content] of Object.entries(MORE)) {
		const before = oldParse(content, "/p.md", "user");
		if (JSON.stringify(strip(before)) !== JSON.stringify(strip(newParse(content, "/p.md", "user"))))
			diffs.push(label);
		// Dispatchable in the base ⇔ parsed with no issue and not a draft now.
		const parsed = parseBotFile(content);
		const dispatchable = !!parsed.fields && parsed.issues.length === 0 && !parsed.fields.draft;
		if (dispatchable !== (before !== null)) diffs.push(`${label} (dispatchable)`);
	}
	expect(diffs).toEqual([]);
});
