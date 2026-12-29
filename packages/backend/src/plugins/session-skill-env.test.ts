import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDefaultPluginAccountsDeps } from "../nsh-host/handlers/plugins-accounts";
import { buildBuiltinPackManifest } from "./command-index";
import type { DronePluginManifest } from "./manifest";
import { PluginRegistryStore } from "./registry";
import { getSciencePack } from "./science-packs";
import { SecretInjector } from "./secret-injector";
import {
	attachSessionLsCompatShim,
	buildSessionSkillChildEnv,
	disposeAllSessionLsCompatShims,
	disposeSessionLsCompatShim,
	registerHostPluginSecurityContext,
	requiresLsCompatShim,
	resolveSessionSkillEnv,
	resolveSessionSkillEnvSync,
} from "./session-skill-env";
import { SecretRedactor } from "./stream-redactor";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			await disposeAllSessionLsCompatShims(join(dir, "agent")).catch(() => undefined);
			await rm(dir, { recursive: true, force: true });
		}
	}
});

async function makeSandbox() {
	const root = await mkdtemp(join(tmpdir(), "drone-ls-env-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const projectA = join(root, "project-a");
	const projectB = join(root, "project-b");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectA, { recursive: true });
	await mkdir(projectB, { recursive: true });
	return { agentDir, projectA, projectB, registry: new PluginRegistryStore(agentDir) };
}

function writePlugin(
	registry: PluginRegistryStore,
	opts: {
		installId: string;
		manifest: DronePluginManifest;
		scope?: "global" | "project";
		projectCwd?: string;
		enabled?: boolean;
		disabledProjects?: string[];
		disabledSkillIds?: string[];
	},
) {
	const current = registry.read();
	registry.writeLocked({
		plugins: [
			...current.plugins,
			{
				installId: opts.installId,
				pluginKey: opts.manifest.pluginKey,
				sourceKey: opts.manifest.sourceKey,
				sourceKind: opts.manifest.sourceKind,
				revision: "rev1",
				activeRevision: "rev1",
				scope: opts.scope ?? "global",
				...(opts.projectCwd ? { projectCwd: opts.projectCwd } : {}),
				enabled: opts.enabled ?? true,
				disabledProjects: opts.disabledProjects ?? [],
				disabledSkillIds: opts.disabledSkillIds ?? [],
				installedAt: new Date(0).toISOString(),
				updatedAt: new Date(0).toISOString(),
				manifest: opts.manifest,
			},
		],
		componentOwners: current.componentOwners,
	});
}

it("does NOT start or inject ls-compat-shim when literature/citation_checker/paper_finder are absent or disabled", async () => {
	const { agentDir, projectA, projectB, registry } = await makeSandbox();
	const completePrompt = vi.fn(async () => "unused");

	expect(requiresLsCompatShim(registry, projectA)).toBe(false);
	const emptyEnv = await resolveSessionSkillEnv(
		agentDir,
		projectA,
		{ registry },
		{ sessionId: "s1", completePrompt },
	);
	expect(emptyEnv.env.ANTIGRAVITY_LS_ADDRESS).toBeUndefined();
	expect(emptyEnv.env.ANTIGRAVITY_CSRF_TOKEN).toBeUndefined();

	const genomicsPack = getSciencePack("genomics");
	if (!genomicsPack) throw new Error("missing genomics pack");
	writePlugin(registry, { installId: "builtin-genomics", manifest: buildBuiltinPackManifest(genomicsPack) });
	expect(requiresLsCompatShim(registry, projectA)).toBe(false);

	const litPack = getSciencePack("literature");
	if (!litPack) throw new Error("missing literature pack");
	writePlugin(registry, {
		installId: "builtin-lit-a",
		manifest: buildBuiltinPackManifest(litPack),
		scope: "project",
		projectCwd: projectA,
	});
	expect(requiresLsCompatShim(registry, projectB)).toBe(false);
	expect(requiresLsCompatShim(registry, projectA)).toBe(true);

	const bEnv = await buildSessionSkillChildEnv(
		agentDir,
		projectB,
		{ PATH: "/usr/bin", OPENAI_API_KEY: "sk-must-never-leak" },
		{ registry },
		{ sessionId: "s-b", completePrompt },
	);
	expect(bEnv.env.ANTIGRAVITY_LS_ADDRESS).toBeUndefined();
	expect(bEnv.env.OPENAI_API_KEY).toBeUndefined();
});

it("lazily injects ANTIGRAVITY_LS_ADDRESS/CSRF/CONVERSATION_ID for builtin:literature, redacts CSRF, and closes cleanly on dispose", async () => {
	const { agentDir, projectA, registry } = await makeSandbox();
	const litPack = getSciencePack("literature");
	if (!litPack) throw new Error("missing literature pack");
	writePlugin(registry, { installId: "builtin-lit-global", manifest: buildBuiltinPackManifest(litPack) });

	const redactor = new SecretRedactor();
	const completePrompt = vi.fn(async (prompt: string) => `ans:${prompt}`);
	const child = await buildSessionSkillChildEnv(
		agentDir,
		projectA,
		{ PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-ant-never-leak", GEMINI_API_KEY: "AIza-never-leak" },
		{ registry, redactor },
		{ sessionId: "sess-lit-1", completePrompt },
	);

	expect(child.env.ANTIGRAVITY_LS_ADDRESS).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
	expect(child.env.ANTIGRAVITY_CSRF_TOKEN).toMatch(/^[0-9a-f]{64}$/u);
	expect(child.env.ANTIGRAVITY_CONVERSATION_ID).toBe("sess-lit-1");
	expect(child.env.ANTHROPIC_API_KEY).toBeUndefined();
	expect(child.env.GEMINI_API_KEY).toBeUndefined();
	expect(redactor.redactString(`token=${child.env.ANTIGRAVITY_CSRF_TOKEN}`)).not.toContain(
		child.env.ANTIGRAVITY_CSRF_TOKEN,
	);

	const syncEnv = resolveSessionSkillEnvSync(agentDir, projectA, { registry }, "sess-lit-1");
	expect(syncEnv.env.ANTIGRAVITY_LS_ADDRESS).toBe(child.env.ANTIGRAVITY_LS_ADDRESS);

	const resp = await fetch(
		`${child.env.ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/GetModelResponse`,
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-codeium-csrf-token": child.env.ANTIGRAVITY_CSRF_TOKEN ?? "",
			},
			body: JSON.stringify({ prompt: "verify-claim", model: "DRONE_ACTIVE" }),
		},
	);
	expect(resp.status).toBe(200);
	expect(await resp.json()).toEqual({ response: "ans:verify-claim" });

	await disposeSessionLsCompatShim(agentDir, "sess-lit-1");
	expect(
		resolveSessionSkillEnvSync(agentDir, projectA, { registry }, "sess-lit-1").env.ANTIGRAVITY_LS_ADDRESS,
	).toBeUndefined();
	await expect(
		fetch(
			`${child.env.ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/GetAvailableModels`,
			{
				method: "POST",
				headers: { "x-codeium-csrf-token": child.env.ANTIGRAVITY_CSRF_TOKEN ?? "" },
				body: "{}",
			},
		),
	).rejects.toThrow();
});

it("activates for custom plugins containing enabled citation_checker or paper_finder and skips when skill is disabled", async () => {
	const { agentDir, projectA, registry } = await makeSandbox();
	const customManifest: DronePluginManifest = {
		format: "antigravity",
		name: "custom-lit",
		pluginKey: "local:custom-lit",
		sourceKey: "local:/tmp/custom-lit",
		sourceKind: "local_dir",
		displayName: ["Custom Lit", "Custom Lit"],
		category: ["Literature", "Literature"],
		description: ["Custom", "Custom"],
		version: "1.0.0",
		license: "Apache-2.0",
		domains: [],
		executableFiles: [],
		writePermissions: [],
		risks: [],
		prompts: [],
		commands: [],
		providers: [],
		mcpServers: [],
		sidecars: [],
		skills: [
			{ id: "paper_finder", name: "Paper Finder", relativePath: "skills/paper_finder", hasScripts: true },
		],
	};

	writePlugin(registry, {
		installId: "custom-lit-1",
		manifest: customManifest,
		disabledSkillIds: ["paper_finder"],
	});
	expect(requiresLsCompatShim(registry, projectA)).toBe(false);

	writePlugin(registry, { installId: "custom-lit-2", manifest: customManifest });
	expect(requiresLsCompatShim(registry, projectA)).toBe(true);

	const handle = await attachSessionLsCompatShim(
		agentDir,
		projectA,
		{ sessionId: "sess-custom", completePrompt: async () => "ok" },
		{ registry },
	);
	expect(handle).not.toBeNull();
	expect(handle?.shim.closed).toBe(false);
	await handle?.dispose();
	expect(handle?.shim.closed).toBe(true);
});

it("respects disabledSkillIds on builtin:literature, rebuilds after closed shim, and guards stale context unregister", async () => {
	const { agentDir, projectA, registry } = await makeSandbox();
	const litPack = getSciencePack("literature");
	if (!litPack) throw new Error("missing literature pack");

	// Disabling both citation_checker and paper_finder on builtin:literature disables shim injection
	writePlugin(registry, {
		installId: "builtin-lit-disabled-skills",
		manifest: buildBuiltinPackManifest(litPack),
		disabledSkillIds: ["citation_checker", "paper_finder"],
	});
	expect(requiresLsCompatShim(registry, projectA)).toBe(false);
	const skipped = await resolveSessionSkillEnv(
		agentDir,
		projectA,
		{ registry },
		{ sessionId: "s-disabled", completePrompt: async () => "unused" },
	);
	expect(skipped.env.ANTIGRAVITY_LS_ADDRESS).toBeUndefined();

	// Enable citation_checker -> attach -> directly close shim -> rebuild must spawn a live replacement shim
	writePlugin(registry, { installId: "builtin-lit-active", manifest: buildBuiltinPackManifest(litPack) });
	const first = await attachSessionLsCompatShim(
		agentDir,
		projectA,
		{ sessionId: "s-rebuild", completePrompt: async () => "v1" },
		{ registry },
	);
	expect(first).not.toBeNull();
	await first?.shim.close();
	expect(first?.shim.closed).toBe(true);

	const rebuilt = await attachSessionLsCompatShim(
		agentDir,
		projectA,
		{ sessionId: "s-rebuild", completePrompt: async () => "v2" },
		{ registry },
	);
	expect(rebuilt).not.toBeNull();
	expect(rebuilt?.shim.closed).toBe(false);
	expect(rebuilt?.shim.port).not.toBe(first?.shim.port);

	// Replacing security context and calling old unregister must NOT dispose the active shim
	const deps = createDefaultPluginAccountsDeps(agentDir);
	const redactor = new SecretRedactor();
	const injector = new SecretInjector(deps.accountStore, deps.grantService, redactor);
	const baseCtx = {
		accountStore: deps.accountStore,
		grantService: deps.grantService,
		injector,
		redactor,
		registry,
	};
	const unregisterOld = registerHostPluginSecurityContext(agentDir, { ...baseCtx });
	const unregisterNew = registerHostPluginSecurityContext(agentDir, { ...baseCtx });
	unregisterOld();
	await new Promise((r) => setTimeout(r, 20));
	expect(rebuilt?.shim.closed).toBe(false);
	unregisterNew();
	await new Promise((r) => setTimeout(r, 20));
	expect(rebuilt?.shim.closed).toBe(true);
});
