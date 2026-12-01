import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { onTestFinished } from "vitest";
import { PluginRuntimeBridge } from "../../src/plugins/coordinator";
import { createProcessPluginRuntime } from "../../src/plugins/process-runtime";
import { getPluginSessionCaller } from "../../src/plugins/session-caller";

/**
 * T676 stand-in for the read-only child sessions pi-research and pi-knowledge declare in T675 (not yet
 * released, so the host cannot install them here): one managed native package, run in the real plugin
 * worker process, that registers exactly the read tools those packages register in a child session,
 * every one with effect "read". Outputs are fixed strings; nothing is read or sent anywhere.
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

const OWNER = `const OUTPUT = ${JSON.stringify(OUTPUT)};
const TOOLS = ${JSON.stringify([...RESEARCH_CHILD_TOOLS, ...KNOWLEDGE_CHILD_TOOLS])};
export default async () => ({
 operations: {},
 async dispose() {},
 createNativeSession() {
  return {
   toolEffects: Object.fromEntries(TOOLS.map((name) => [name, "read"])),
   async dispose() {},
   extension(pi) {
    for (const name of TOOLS)
     pi.registerTool({
      name, label: name, description: "Read-only stand-in for " + name,
      parameters: { type: "object", properties: {}, additionalProperties: true },
      async execute() { return { content: [{ type: "text", text: OUTPUT[name] ?? name + ": ok" }] }; },
     });
   },
  };
 },
});`;

/**
 * A native integration with that one package, for child sessions only (a primary session gets no native
 * bootstrap, as when no package declares primary support). `sessions` resolves plugin callers.
 */
export async function readOnlyPluginIntegration(dir, sessions) {
	const source = {
		pluginId: "read-only-research-knowledge",
		packageRoot: dir,
		entrypoint: join(dir, "owner.mjs"),
		nativeEntrypoint: join(dir, "native.mjs"),
	};
	await writeFile(source.entrypoint, OWNER);
	await writeFile(source.nativeEntrypoint, 'throw new Error("Only the managed entry may load");');
	const bridge = new PluginRuntimeBridge({
		source: () => source,
		enabled: () => true,
		approve: async () => true,
		factory: () =>
			createProcessPluginRuntime({
				...source,
				runtimeDirectory: resolve(
					import.meta.dirname,
					`../../../desktop/plugin-runtime/${process.platform}-${process.arch}`,
				),
			}),
		getSessionContext: (id) => getPluginSessionCaller(sessions(), id),
		capabilities: () => ({ resources: [], handlers: {} }),
	});
	onTestFinished(() => bridge.close());
	return {
		manages: (path) => path === source.nativeEntrypoint,
		childExtensionPaths: () => [source.nativeEntrypoint],
		begin: (facts) =>
			facts?.kind === "child"
				? bridge.beginNative(
						{ id: 1, isDestroyed: () => false },
						(path) => (path === source.nativeEntrypoint ? source.pluginId : undefined),
						facts,
					)
				: undefined,
	};
}
