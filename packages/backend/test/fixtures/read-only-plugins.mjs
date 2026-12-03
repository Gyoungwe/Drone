import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Stand-ins for the bundled pi-research and pi-knowledge pure Pi extensions: each package lists a full
 * entry that must never load in a bot child and a read-only entry that registers exactly the read tools
 * the real packages register there (readOnlyHint). Outputs are fixed strings; nothing is read or sent.
 */

/** pi-research in a child session (T675 receipt, section 1): seven read tools. */
export const RESEARCH_CHILD_TOOLS = [
	"research_search_sources",
	"research_read_source",
	"research_answer_sources",
	"research_status",
	"connector_list",
	"connector_get",
	"research_zotero_status",
];
/** pi-knowledge in a child session (T675: CHILD_READ_TOOLS, thirteen read tools). */
export const KNOWLEDGE_CHILD_TOOLS = [
	"knowledge_status",
	"knowledge_search",
	"research_check_answer",
	"research_knowledge_status",
	"research_prepare_knowledge",
	"research_read_knowledge",
	"research_restore_evidence",
	"research_resume_topic",
	"research_search_explainers",
	"research_search_knowledge",
	"research_task_status",
	"research_topics",
	"research_wiki_review_status",
];

/** Fixed outputs; research_read_source hands out reading receipt rcpt-1 like the real tool. */
const OUTPUT = {
	research_search_sources: "1 hit: research-sources/paper.pdf",
	research_read_source:
		"Receipt rcpt-1 for research-sources/paper.pdf (pages 1-5): batch correction compared.",
	research_search_knowledge: "1 hit: wiki/batch-correction.md",
	research_read_knowledge: "Entry kb-7: Harmony corrects batches on PCA embeddings.",
};

/** The read-only entry of one stand-in package. */
const readonlyEntry = (tools) => `const OUTPUT = ${JSON.stringify(OUTPUT)};
export default function (pi) {
 for (const name of ${JSON.stringify(tools)})
  pi.registerTool({
   name, label: name, description: "Read-only stand-in for " + name,
   annotations: { readOnlyHint: true },
   parameters: { type: "object", properties: {}, additionalProperties: true },
   async execute() { return { content: [{ type: "text", text: OUTPUT[name] ?? name + ": ok" }] }; },
  });
}`;

/** A bundled-extension root (\`node_modules\`) holding the two stand-in packages. */
export async function readOnlyExtensionRoot(dir) {
	const modules = join(dir, "extension-packages", "node_modules");
	for (const [name, tools] of [
		["pi-research", RESEARCH_CHILD_TOOLS],
		["pi-knowledge", KNOWLEDGE_CHILD_TOOLS],
	]) {
		const root = join(modules, "@gyoungwe", name);
		await mkdir(join(root, "dist"), { recursive: true });
		const pi = { extensions: ["./dist/index.mjs", "./dist/index.readonly.mjs"] };
		await writeFile(
			join(root, "package.json"),
			JSON.stringify({ name: `@gyoungwe/${name}`, version: "1.0.0", pi }),
		);
		await writeFile(join(root, "dist", "index.mjs"), "export default function () {}\n");
		await writeFile(join(root, "dist", "index.readonly.mjs"), readonlyEntry(tools));
	}
	return modules;
}
