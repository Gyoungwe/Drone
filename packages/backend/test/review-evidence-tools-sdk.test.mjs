import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { BotRuntime } from "../src/bots/runtime";
import { reviewFilesFor } from "../src/handoffs/review-scope";
import { PluginRuntimeBridge } from "../src/plugins/coordinator";
import { createProcessPluginRuntime } from "../src/plugins/process-runtime";
import { getPluginSessionCaller } from "../src/plugins/session-caller";
import { SessionRegistry } from "../src/session/registry";
import { SessionTraces } from "../src/session/traces";
import { runSubagent } from "../src/tools/subagent/runner";
import { SHIPPED_BOTS } from "./fixtures/bundled-bots";
import { testKeychain } from "./fixtures/test-keychain";

// T664 decision 3: the shipped review bot keeps the evidence tool names. When a package provides one
// (here a fake managed native package, as the real pi-evidence does not yet declare child support) the
// review bot can run it and cite its check; without it the tool is absent and the bot reads files instead.

const OWNER = `export default async() => ({
 operations:{},
 async dispose(){},
 createNativeSession(){return {
  toolEffects:{evidence_validate_manifest:"read"},
  async dispose(){},
  extension(pi){pi.registerTool({
   name:"evidence_validate_manifest",label:"Validate",description:"Fake evidence check",
   parameters:{type:"object",properties:{}},
   async execute(){return {content:[{type:"text",text:"manifest: 3/3 checks passed"}]};}
  });}
 };}
});`;

const BRIEF = {
	goal: "Review the DE table",
	scope: "The listed file",
	acceptance: "Verdict with evidence",
	verification: "Gate reads the report",
	deliverables: "handoff_report",
};

/** A fake managed native package that provides evidence_validate_manifest to child sessions. */
async function fakeEvidencePackage(cwd, sessions) {
	const source = {
		pluginId: "evidence-fake",
		packageRoot: cwd,
		entrypoint: join(cwd, "owner.mjs"),
		nativeEntrypoint: join(cwd, "native.mjs"),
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
					`../../desktop/plugin-runtime/${process.platform}-${process.arch}`,
				),
			}),
		getSessionContext: (id) => getPluginSessionCaller(sessions, id),
		capabilities: () => ({ resources: [], handlers: {} }),
	});
	onTestFinished(() => bridge.close());
	return {
		manages: (path) => path === source.nativeEntrypoint,
		childExtensionPaths: () => [source.nativeEntrypoint],
		begin: (facts) =>
			bridge.beginNative(
				{ id: 1, isDestroyed: () => false },
				(path) => (path === source.nativeEntrypoint ? source.pluginId : undefined),
				facts,
			),
	};
}

async function offlineRuntime(agentDir) {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "review-evidence-offline", tokensPerSecond: 0 });
	runtime.registerNativeProvider(faux.provider);
	vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);
	return { runtime, faux };
}

/** Tool results of a child session transcript as [tool, text]. */
async function toolResults(jsonlPath) {
	const lines = (await readFile(jsonlPath, "utf8")).split("\n").filter(Boolean);
	return lines
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.type === "message" && entry.message?.role === "toolResult")
		.map(({ message }) => [message.toolName, (message.content ?? []).map((b) => b.text ?? "").join("")]);
}

async function setup(withTool) {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), "drone-review-evidence-sdk-")));
	const agentDir = join(cwd, "agent");
	await mkdir(agentDir);
	await writeFile(join(cwd, "de.tsv"), "gene\tadjusted_p_value\nG1\t0.01\n");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	onTestFinished(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});
	const { runtime, faux } = await offlineRuntime(agentDir);
	const sessions = new SessionRegistry();
	// T666: the review bot is dispatchable only where handoff records can be signed.
	const bots = new BotRuntime({
		agentDir: () => agentDir,
		bundled: () => SHIPPED_BOTS,
		keyProtector: () => testKeychain(),
	});
	const review = (await bots.discover(cwd, { projectTrusted: true })).find(
		(agent) => agent.name === "review",
	);
	const integration = withTool ? await fakeEvidencePackage(cwd, sessions) : undefined;
	const deps = {
		getModelRuntime: async () => runtime,
		getSubagentModel: async () => undefined,
		gate: { confirm: async () => false },
		traces: new SessionTraces(),
		bots,
		...(integration
			? {
					nativeChildren: () => ({
						integration,
						register: (entry) => {
							sessions.add(entry);
							return () => sessions.delete(entry.session.sessionId);
						},
					}),
				}
			: {}),
	};
	const run = async (responses) => {
		faux.setResponses(responses);
		const reviewFiles = await reviewFilesFor(review, ["de.tsv"], { cwd, roots: [] });
		const result = await runSubagent(deps, {
			agent: review,
			task: "Review the table",
			brief: BRIEF,
			reviewFiles,
			cwd,
			projectTrusted: true,
			model: faux.getModel(),
			parentSessionId: "parent-1",
		});
		expect(result.exitCode, result.error).toBe(0);
		const [record] = (await bots.index().list("review")).runs;
		const tools = await toolResults(result.artifactPaths.jsonlPath);
		return { tools, handoff: await bots.handoffs.get(record?.handoffId ?? "") };
	};
	return { run };
}

const report = (summary, evidence) =>
	fauxAssistantMessage(fauxToolCall("handoff_report", { verdict: "pass", summary, evidence }));

it("runs the evidence check when a package provides it and cites the check in the report", async () => {
	const { run } = await setup(true);
	const { tools, handoff } = await run([
		fauxAssistantMessage(fauxToolCall("evidence_validate_manifest", {})),
		report("Steps 1–6 done.", [
			{ kind: "check", tool: "evidence_validate_manifest", item: "manifest", outcome: "3/3 checks passed" },
		]),
		fauxAssistantMessage("done"),
	]);
	expect(tools[0]).toEqual(["evidence_validate_manifest", "manifest: 3/3 checks passed"]);
	expect(handoff?.report?.evidence[0]).toMatchObject({ kind: "check", tool: "evidence_validate_manifest" });
}, 60_000);

it("reads the files instead when no evidence tool is available and says so", async () => {
	const { run } = await setup(false);
	const { tools, handoff } = await run([
		fauxAssistantMessage(fauxToolCall("evidence_validate_manifest", {})),
		fauxAssistantMessage(fauxToolCall("read", { path: "de.tsv" })),
		report("Steps 1–6 done. Evidence validation tools were not used.", [
			{ kind: "file", path: "de.tsv", row: 2 },
		]),
		fauxAssistantMessage("done"),
	]);
	expect(tools[0]).toEqual(["evidence_validate_manifest", "Tool evidence_validate_manifest not found"]);
	expect(tools[1]?.[1]).toContain("G1");
	expect(handoff?.report?.summary).toContain("Evidence validation tools were not used");
}, 60_000);
