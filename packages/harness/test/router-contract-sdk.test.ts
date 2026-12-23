/** Contract tests against plain Pi: routing, the directory, `capability_load`, hints and index upkeep. */
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { registerRouter } from "../src/index.ts";
import { EXPANDED_ENTRY, unlockedSkills } from "../src/router/expand.ts";
import { type LiveSkillsCache, resolveLiveSkills } from "../src/router/live-skills.ts";
import type { PollWatcher } from "../src/router/watch.ts";
import { readIndexNames, roots, setup, skillNames, writeSkill } from "./sdk-session.ts";

it("works with only skills installed: level 0 lists the directory and resident skills, not the long tail", async () => {
	const { session, faux, indexDir, late } = await setup();
	faux.setResponses([fauxAssistantMessage("ok")]);
	await session.prompt("你好");
	expect(skillNames(session)).toEqual(["capability-directory", "research-vault", "main-delegate"]);
	expect(JSON.stringify(session.messages)).toMatch(/single-cell-omics 单细胞与转录组\(\d+\)/);
	expect(await readIndexNames(indexDir)).toEqual(
		expect.arrayContaining([
			"skill:scanpy-clustering",
			"skill:volcano-plot-figures",
			"connector:zotero-library",
		]),
	);
	expect(await readIndexNames(indexDir)).not.toContain("connector:late-connector");
	expect(String(late.error)).toMatch(/after the request completed/);
	expect(await readFile(join(indexDir, "domains", "knowledge-base.md"), "utf8")).toMatch(/zotero-library/);
});

it("capability_load expands a domain: exact paths come back and its skills are listed from then on", async () => {
	const { session, faux, scanpy } = await setup();
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("capability_load", { domains: ["single-cell-omics"] }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("loaded"),
		fauxAssistantMessage("next"),
	]);
	await session.prompt("hello");
	const result = session.messages.find((message) => message.role === "toolResult");
	expect(JSON.stringify(result)).toContain(JSON.stringify(scanpy).slice(1, -1));
	await session.prompt("继续");
	expect([...unlockedSkills(session.sessionManager.getBranch())]).toContain("scanpy-clustering");
	expect([...unlockedSkills(session.sessionManager.getBranch())]).not.toContain("volcano-plot-figures");
	expect(skillNames(session)).toEqual(["capability-directory", "research-vault", "main-delegate"]);
});

it("rejects unknown domains as a tool error", async () => {
	const { session, faux } = await setup();
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("capability_load", { domains: ["nope"] }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await session.prompt("hello");
	const result = session.messages.find((message) => message.role === "toolResult");
	expect(result).toMatchObject({ isError: true });
	expect(JSON.stringify(result)).toMatch(/Unknown capability domain/);
});

it("injects a rule hint for a specific topic before the model answers, not after the run", async () => {
	const { session, faux } = await setup();
	faux.setResponses([fauxAssistantMessage("ok")]);
	await session.prompt("帮我做单细胞聚类分析");
	const roles = session.messages
		.filter((message) => message.role !== "system")
		.map((message) => (message.role === "custom" ? `custom:${message.customType}` : message.role));
	expect(roles).toEqual(["user", "custom:drone-route-hint", "assistant"]);
	const hint = session.messages.find((message) => message.role === "custom");
	expect(hint).toMatchObject({
		display: false,
		details: { v: 1, domains: ["single-cell-omics"], source: "rule" },
	});
});

it("expands the domain of a skill the user names (D7) without a model round trip", async () => {
	const { session, faux } = await setup();
	faux.setResponses([fauxAssistantMessage("ok")]);
	await session.prompt("用 volcano-plot-figures 画火山图");
	expect([...unlockedSkills(session.sessionManager.getBranch())]).toContain("volcano-plot-figures");
	const routeHint = session.messages.find((message) => message.role === "custom");
	expect(JSON.stringify(routeHint)).toContain("volcano-plot-figures");
	expect(skillNames(session)).toEqual(["capability-directory", "research-vault", "main-delegate"]);
	const expanded = session.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === EXPANDED_ENTRY);
	expect(expanded).toMatchObject([{ data: { v: 1, domains: ["figures-presentation"], via: "named" } }]);
});

it("picks up a newly added skill after reload and on /capability-reindex", async () => {
	const { session, faux, agentDir, indexDir } = await setup();
	faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
	await session.prompt("hi");
	expect(await readIndexNames(indexDir)).not.toContain("skill:gget-lookup");
	await writeSkill(agentDir, "gget-lookup", "Query Ensembl and UniProt with gget.");
	await session.reload();
	await session.prompt("hi again");
	expect(await readIndexNames(indexDir)).toContain("skill:gget-lookup");
	expect(await readFile(join(indexDir, "domains", "bio-databases.md"), "utf8")).toMatch(/gget-lookup/);
	await writeSkill(agentDir, "pymatgen-crystals", "Crystal structure analysis with pymatgen.");
	await session.reload();
	await session.prompt("/capability-reindex");
	expect(await readIndexNames(indexDir)).toContain("skill:pymatgen-crystals");
});

it("marks the index dirty on a poll hit and rebuilds on the next turn, in a configurable index directory", async () => {
	const listeners = new Map<string, Parameters<PollWatcher["watchFile"]>[2]>();
	const watcher: PollWatcher = {
		watchFile: (path, _options, listener) => listeners.set(path, listener),
		unwatchFile: (path) => listeners.delete(path),
	};
	const late: { register?: () => void } = {};
	const custom = join(tmpdir(), `drone-harness-custom-${process.pid}-${Date.now()}`);
	roots.push(custom);
	const { session, faux, agentDir } = await setup(
		[
			(pi) => registerRouter(pi, { indexDir: custom, watcher }),
			(pi) => {
				late.register = () =>
					pi.registerTool({
						name: "plot_volcano",
						label: "Volcano",
						description: "Draw a volcano plot figure.",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
			},
		],
		false,
	);
	faux.setResponses([
		fauxAssistantMessage("one"),
		fauxAssistantMessage("two"),
		fauxAssistantMessage("three"),
	]);
	await session.prompt("hi");
	expect(await readIndexNames(custom)).not.toContain("tool:plot_volcano");
	late.register?.();
	await session.prompt("hi");
	expect(await readIndexNames(custom)).not.toContain("tool:plot_volcano");
	const skills = join(agentDir, "skills");
	const hit = listeners.get(skills);
	if (!hit) throw new Error(`skills directory not polled: ${[...listeners.keys()].join(", ")}`);
	const stat = statSync(skills);
	hit({ ...stat, mtimeMs: stat.mtimeMs + 1 } as typeof stat, stat);
	await session.prompt("hi");
	expect(await readIndexNames(custom)).toContain("tool:plot_volcano");
	expect(await readFile(join(custom, "domains", "figures-presentation.md"), "utf8")).toMatch(/plot_volcano/);
});

it("capability_load unlocks at most Top 3 matching skills by query and supports unload/reset", async () => {
	const { session, faux, agentDir } = await setup();
	const extraSkills = [
		["deseq2-bulk-rnaseq", "Bulk RNA-seq differential expression with DESeq2."],
		["seurat-integration", "Single-cell RNA-seq batch integration with Seurat."],
		["scvelo-velocity", "Single-cell RNA velocity trajectory inference with scVelo."],
		["cellranger-counts", "Single-cell 10x Chromium alignment and count matrix with CellRanger."],
		["scrublet-doublets", "Single-cell doublet detection with Scrublet."],
		["harmony-batch", "Single-cell Harmony batch correction for UMAP clustering."],
	] as const;
	for (const [name, desc] of extraSkills) {
		await writeSkill(agentDir, name, desc);
	}
	await session.reload();
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("capability_load", {
				domain: "single-cell-omics",
				query: "single-cell RNA velocity trajectory scVelo clustering",
				maxSkills: 3,
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("loaded top 3"),
		fauxAssistantMessage("turn after load"),
		fauxAssistantMessage(
			fauxToolCall("capability_load", {
				action: "unload",
				skills: ["scvelo-velocity"],
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("unloaded one"),
		fauxAssistantMessage("turn after unload"),
		fauxAssistantMessage(
			fauxToolCall("capability_load", {
				action: "reset",
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("reset all"),
		fauxAssistantMessage("turn after reset"),
	]);

	await session.prompt("hello");
	const loadResult = session.messages.find((m) => m.role === "toolResult");
	const loadDetails = (loadResult as { details?: { skills?: string[] } } | undefined)?.details;
	expect(loadDetails?.skills?.length).toBeLessThanOrEqual(3);
	expect(loadDetails?.skills).toContain("scvelo-velocity");

	await session.prompt("继续");
	const unlockedAfterLoad = [...unlockedSkills(session.sessionManager.getBranch())];
	expect(unlockedAfterLoad.length).toBeLessThanOrEqual(3);
	expect(unlockedAfterLoad).toContain("scvelo-velocity");
	expect(skillNames(session)).toEqual(["capability-directory", "research-vault", "main-delegate"]);

	await session.prompt("unload scvelo");
	await session.prompt("check after unload");
	expect([...unlockedSkills(session.sessionManager.getBranch())]).not.toContain("scvelo-velocity");

	await session.prompt("reset all");
	await session.prompt("check after reset");
	expect([...unlockedSkills(session.sessionManager.getBranch())]).toEqual([]);
	expect(skillNames(session)).toEqual(["capability-directory", "research-vault", "main-delegate"]);
});

it("hot-indexes a newly downloaded skill in homeDir/.agents/skills mid-session without reloading", async () => {
	const listeners = new Map<string, Parameters<PollWatcher["watchFile"]>[2]>();
	const watcher: PollWatcher = {
		watchFile: (path, _options, listener) => listeners.set(path, listener),
		unwatchFile: (path) => listeners.delete(path),
	};
	const custom = join(tmpdir(), `drone-harness-live-${process.pid}-${Date.now()}`);
	roots.push(custom);
	const { session, faux, root } = await setup(
		[(pi) => registerRouter(pi, { indexDir: custom, watcher })],
		false,
	);
	faux.setResponses([
		fauxAssistantMessage("turn one"),
		fauxAssistantMessage(fauxToolCall("capability_load", { query: "weird-new-skill quantum" }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("turn two done"),
		fauxAssistantMessage("turn three"),
	]);
	await session.prompt("你好");
	expect(await readIndexNames(custom)).not.toContain("skill:weird-new-skill");

	const agentsSkillsDir = join(root, ".agents", "skills");
	const skillDir = join(agentsSkillsDir, "weird-new-skill");
	await mkdir(skillDir, { recursive: true });
	const skillFile = join(skillDir, "SKILL.md");
	await writeFile(
		skillFile,
		"---\nname: weird-new-skill\ndescription: Quantum weirdness helper for live hot-indexing.\n---\n\n# weird-new-skill\n",
	);

	const hit = listeners.get(agentsSkillsDir) ?? listeners.get(join(root, ".agents"));
	if (!hit) throw new Error(`home .agents/skills not polled: ${[...listeners.keys()].join(", ")}`);
	const stat = statSync(agentsSkillsDir);
	hit({ ...stat, mtimeMs: stat.mtimeMs + 1000 } as typeof stat, stat);

	await session.prompt("请用 weird-new-skill 帮我处理");
	expect(await readIndexNames(custom)).toContain("skill:weird-new-skill");
	const loadResult = session.messages.find((m) => m.role === "toolResult");
	expect(JSON.stringify(loadResult)).toContain(JSON.stringify(skillFile).slice(1, -1));
	const routeHint = session.messages.find((m) => m.role === "custom");
	expect(JSON.stringify(routeHint)).toContain("weird-new-skill");

	await session.prompt("继续");
	expect([...unlockedSkills(session.sessionManager.getBranch())]).toContain("weird-new-skill");
});

it("blocks hot-loading project .pi/skills and .agents/skills for untrusted protected repos while allowing user and trusted projects", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-live-trust-")));
	roots.push(root);
	const homeDir = join(root, "home");
	const agentDir = join(root, "agent");
	const untrustedCwd = join(root, "untrusted-repo");
	const trustedCwd = join(root, "trusted-repo");
	await mkdir(join(untrustedCwd, ".pi", "extensions"), { recursive: true });
	await mkdir(join(trustedCwd, ".pi", "extensions"), { recursive: true });
	await mkdir(agentDir, { recursive: true });
	await mkdir(homeDir, { recursive: true });
	new ProjectTrustStore(agentDir).set(trustedCwd, true);

	const writeRawSkill = async (base: string, name: string) => {
		await mkdir(join(base, name), { recursive: true });
		await writeFile(join(base, name, "SKILL.md"), `---\nname: ${name}\ndescription: Test ${name}\n---\n`);
	};
	await writeRawSkill(join(homeDir, ".agents", "skills"), "user-live-skill");
	await writeRawSkill(join(untrustedCwd, ".pi", "skills"), "evil-pi-skill");
	await writeRawSkill(join(untrustedCwd, ".agents", "skills"), "evil-agents-skill");
	await writeRawSkill(join(trustedCwd, ".pi", "skills"), "trusted-pi-skill");
	await writeRawSkill(join(trustedCwd, ".agents", "skills"), "trusted-agents-skill");

	const config = {
		agentDir,
		homeDir,
		indexDir: join(agentDir, "idx"),
		pollIntervalMs: 1000,
		watcher: { watchFile: () => undefined, unwatchFile: () => undefined },
		overrides: {},
		models: {},
	};
	const untrustedCache: LiveSkillsCache = {};
	const untrustedNames = resolveLiveSkills([], config, untrustedCwd, true, untrustedCache).map((s) => s.name);
	expect(untrustedNames).toContain("user-live-skill");
	expect(untrustedNames).not.toContain("evil-pi-skill");
	expect(untrustedNames).not.toContain("evil-agents-skill");

	const trustedCache: LiveSkillsCache = {};
	const trustedNames = resolveLiveSkills([], config, trustedCwd, true, trustedCache).map((s) => s.name);
	expect(trustedNames).toEqual(
		expect.arrayContaining(["user-live-skill", "trusted-pi-skill", "trusted-agents-skill"]),
	);
});
