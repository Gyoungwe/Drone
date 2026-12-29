import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccountsConnectResult, AccountsSwitchResult } from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it, vi } from "vitest";
import { HostCredentialVault } from "../extensions/credential-vault";
import { makeHarnessExtension, RESEARCH_CREDENTIAL_BRAND } from "../extensions/harness";
import { HostEventHub } from "../extensions/host-events";
import {
	createDefaultPluginAccountsDeps,
	createPluginAccountHandlers,
} from "../nsh-host/handlers/plugins-accounts";
import type { NshHostContext } from "../nsh-host/types";
import {
	createPluginSecurityExtensions,
	createPluginSkillBashTool,
} from "../session-engine/plugin-bash-runtime";
import { localFileKeyProtector } from "../storage/host-signing-key";
import {
	applyManagedEnvHintSection,
	collectActiveManagedEnvKeys,
	MANAGED_ENV_HINT_SECTION,
} from "./managed-env-hint";
import { PluginRegistryStore } from "./registry";
import { projectManagedSkills } from "./science-fetch";
import { SecretInjector } from "./secret-injector";
import { registerHostPluginSecurityContext, resolveSessionSkillEnvSync } from "./session-skill-env";
import { SecretRedactor } from "./stream-redactor";

async function setupEnv() {
	const root = await mkdtemp(join(tmpdir(), "drone-cross-project-secret-"));
	const agentDir = join(root, "agent");
	const projectA = join(root, "project-a");
	const projectB = join(root, "project-b");
	await Promise.all([
		mkdir(agentDir, { recursive: true }),
		mkdir(projectA, { recursive: true }),
		mkdir(projectB, { recursive: true }),
	]);
	const deps = createDefaultPluginAccountsDeps(agentDir);
	const redactor = new SecretRedactor();
	const injector = new SecretInjector(deps.accountStore, deps.grantService, redactor);
	const registry = new PluginRegistryStore(agentDir);
	const unregister = registerHostPluginSecurityContext(agentDir, {
		accountStore: deps.accountStore,
		grantService: deps.grantService,
		injector,
		redactor,
		registry,
	});
	const ctx: NshHostContext = {
		backend: {
			sessions: {
				reloadMcpSessions: vi.fn(async () => undefined),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
		agentDir,
		defaultCwd: projectA,
		workspaceRoots: new Set([projectA, projectB]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return {
		agentDir,
		projectA,
		projectB,
		deps,
		redactor,
		ctx,
		cleanup: async () => {
			unregister();
			await rm(root, { recursive: true, force: true });
		},
	};
}

function mountHarnessForCreds(agentDir: string, cwd: string) {
	const busHandlers = new Map<string, Set<(data: unknown) => void>>();
	const bus = {
		emit: (ch: string, data: unknown) => {
			for (const fn of busHandlers.get(ch) ?? []) fn(data);
		},
		on: (ch: string, fn: (data: unknown) => void) => {
			const set = busHandlers.get(ch) ?? new Set();
			set.add(fn);
			busHandlers.set(ch, set);
			return () => set.delete(fn);
		},
	};
	const lifecycle = new Map<string, (ev: unknown, ctx: unknown) => void>();
	const vault = new HostCredentialVault(
		join(agentDir, "drone", "host-credentials.enc"),
		() => localFileKeyProtector,
	);
	const ext = makeHarnessExtension({ credentials: vault, hostEvents: new HostEventHub(), agentDir }, "main");
	(ext as { factory: (api: never) => void }).factory({
		events: bus,
		registerTool: () => undefined,
		on: (ev: string, fn: (e: unknown, c: unknown) => void) => lifecycle.set(ev, fn),
	} as never);
	lifecycle.get("session_start")?.(
		{},
		{ cwd, sessionManager: { getSessionId: () => "s-bridge", getBranch: () => [] } },
	);
	return async (service: string) => {
		let replyVal: unknown;
		bus.emit("pi-research:credential", {
			v: 1,
			service,
			reply: (v: unknown) => {
				replyVal = v;
			},
		});
		return await replyVal;
	};
}

async function withProcessEnv<T>(
	overrides: Readonly<Record<string, string>>,
	fn: () => Promise<T>,
): Promise<T> {
	const prev = new Map<string, string | undefined>();
	for (const [k, v] of Object.entries(overrides)) {
		prev.set(k, process.env[k]);
		process.env[k] = v;
	}
	try {
		return await fn();
	} finally {
		for (const [k, v] of prev) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

function connectApiKey(
	handlers: ReturnType<typeof createPluginAccountHandlers>,
	provider: string,
	secret: string,
	extra?: Record<string, unknown>,
) {
	return handlers["accounts.connect"]?.({
		provider,
		label: provider,
		method: "api_key",
		secret,
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		...extra,
	}) as Promise<AccountsConnectResult>;
}

it("1. defaults global builtin:literature connect (without scope) to global so Project B resolves OPENALEX_API_KEY", async ({
	onTestFinished,
}) => {
	const env = await setupEnv();
	onTestFinished(env.cleanup);
	const handlers = createPluginAccountHandlers(env.ctx, env.deps);
	const secret = "oa_live_secret_cross_proj_998877";
	const connected = await connectApiKey(handlers, "openalex", secret, {
		projectCwd: env.projectA,
		domains: ["api.openalex.org", "content.openalex.org"],
		envKeys: ["OPENALEX_API_KEY"],
		delivery: "env",
	});

	expect(connected.grant?.scope).toBe("global");
	expect(connected.grant?.projectCwd).toBeNull();
	expect(JSON.stringify(connected)).not.toContain(secret);

	const resolvedB = resolveSessionSkillEnvSync(env.agentDir, env.projectB);
	expect(resolvedB.injectedCount).toBe(1);
	expect(resolvedB.env.OPENALEX_API_KEY).toBe(secret);
	resolvedB.release();
});

it("2. accounts.switch auto-upserts in Project B without NOT_FOUND and upgrades legacy project grant to global", async ({
	onTestFinished,
}) => {
	const env = await setupEnv();
	onTestFinished(env.cleanup);
	const handlers = createPluginAccountHandlers(env.ctx, env.deps);
	const secret = "oa_legacy_secret_upgrade_445566";
	const legacy = await connectApiKey(handlers, "openalex", secret, {
		scope: "project",
		projectCwd: env.projectA,
		domains: ["api.openalex.org", "content.openalex.org"],
		envKeys: ["OPENALEX_API_KEY"],
		delivery: "env",
	});
	expect(legacy.grant?.scope).toBe("project");
	expect(resolveSessionSkillEnvSync(env.agentDir, env.projectB).injectedCount).toBe(0);

	const projBSwitch = (await handlers["accounts.switch"]?.({
		provider: "openalex",
		accountId: legacy.account.accountId,
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		scope: "project",
		projectCwd: env.projectB,
	})) as AccountsSwitchResult;
	expect(projBSwitch.ok).toBe(true);
	expect(projBSwitch.grant.scope).toBe("project");
	expect(projBSwitch.grant.projectCwd).toBe(env.projectB);
	expect(resolveSessionSkillEnvSync(env.agentDir, env.projectB).env.OPENALEX_API_KEY).toBe(secret);

	const globalUpgrade = (await handlers["accounts.switch"]?.({
		provider: "openalex",
		accountId: legacy.account.accountId,
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		scope: "global",
	})) as AccountsSwitchResult;
	expect(globalUpgrade.ok).toBe(true);
	expect(globalUpgrade.grant.scope).toBe("global");
	expect(globalUpgrade.grant.projectCwd).toBeNull();
	const remaining = env.deps.grantService.listGrants({
		provider: "openalex",
		consumerId: "builtin:literature",
	}).grants;
	expect(remaining).toHaveLength(1);
	expect(remaining[0]?.scope).toBe("global");
});

it("3. zero-secret envKeys hint exposes ONLY variable names and NEVER secret values", async ({
	onTestFinished,
}) => {
	const env = await setupEnv();
	onTestFinished(env.cleanup);
	const handlers = createPluginAccountHandlers(env.ctx, env.deps);
	const secret = "oa_super_secret_never_in_prompt_123456";
	await connectApiKey(handlers, "openalex", secret, { projectCwd: env.projectA });

	expect(collectActiveManagedEnvKeys(env.agentDir, env.projectB)).toEqual(["OPENALEX_API_KEY"]);
	const sections: Record<string, string> = {};
	applyManagedEnvHintSection({ systemPromptOptions: { sections } }, env.agentDir, env.projectB);
	const hint = sections[MANAGED_ENV_HINT_SECTION] ?? "";
	expect(hint).toContain("OPENALEX_API_KEY");
	expect(hint).toContain("~/.env");
	expect(hint).not.toContain(secret);
});

it("4. science-fetch projects Drone host-managed credentials notice after YAML frontmatter", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-science-proj-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const projectionRoot = join(root, "skills");
	const skillBuf = Buffer.from(
		[
			"---",
			"name: literature_search_openalex",
			"description: Search OpenAlex",
			"---",
			"# OpenAlex Search",
			"You MUST use the safe credentials protocol in the credentials skill to add OPENALEX_API_KEY to ~/.env.",
		].join("\n"),
		"utf8",
	);

	await projectManagedSkills(
		projectionRoot,
		[
			{
				relativePath: "skills/literature_search_openalex/SKILL.md",
				content: skillBuf,
				sizeBytes: skillBuf.byteLength,
				sha256: "0".repeat(64),
			},
		],
		{
			"skill:literature_search_openalex": {
				key: "skill:literature_search_openalex",
				kind: "skill",
				componentId: "literature_search_openalex",
				owners: ["inst-1"],
				managedByDrone: true,
			},
		},
	);

	const projected = await readFile(join(projectionRoot, "literature_search_openalex", "SKILL.md"), "utf8");
	expect(projected.startsWith("---\nname: literature_search_openalex")).toBe(true);
	expect(projected).toContain("<!-- drone-host-managed-credentials -->");
	expect(projected).toContain("Drone Host-Managed Credentials");
});

it("5. pi-research:credential resolves openalex, ncbi, and semantic-scholar from GrantService + registers in SecretRedactor without mutating process.env", async ({
	onTestFinished,
}) => {
	const env = await setupEnv();
	onTestFinished(env.cleanup);
	const handlers = createPluginAccountHandlers(env.ctx, env.deps);
	const pairs = [
		["openalex", "oa_bridge_secret_111222333"],
		["ncbi", "ncbi_bridge_secret_444555666"],
		["semantic-scholar", "s2_bridge_secret_777888999"],
	] as const;
	for (const [provider, secret] of pairs) {
		await connectApiKey(handlers, provider, secret, { scope: "global" });
	}

	const askCred = mountHarnessForCreds(env.agentDir, env.projectB);
	for (const [provider, secret] of pairs) {
		expect(await askCred(provider)).toMatchObject({
			[RESEARCH_CREDENTIAL_BRAND]: true,
			v: 1,
			service: provider,
			apiKey: secret,
		});
		expect(env.redactor.redactString(`leak ${secret}`)).not.toContain(secret);
	}
	expect(process.env.OPENALEX_API_KEY).not.toBe(pairs[0][1]);
	expect(process.env.NCBI_API_KEY).not.toBe(pairs[1][1]);
	expect(process.env.SEMANTIC_SCHOLAR_API_KEY).not.toBe(pairs[2][1]);
});

function runRedactorExt(agentDir: string, cwd: string, event: Record<string, unknown>) {
	const ext = createPluginSecurityExtensions(agentDir, cwd).find(
		(e) => e.name === "plugin-tool-result-redactor",
	);
	let handler: ((ev: unknown) => unknown) | undefined;
	(ext as { factory: (pi: never) => void }).factory({
		on: (name: string, fn: (ev: unknown) => unknown) => {
			if (name === "tool_result") handler = fn;
		},
	} as never);
	return handler?.(event);
}

it("6. shared bash spawnHook injects secrets, strips hijack env vars, preserves PATH/HOME/UV_*/VIRTUAL_ENV, and redacts tool_result", async ({
	onTestFinished,
}) => {
	const env = await setupEnv();
	onTestFinished(env.cleanup);
	const handlers = createPluginAccountHandlers(env.ctx, env.deps);
	const secret = "oa_bash_spawn_secret_55667788";
	await connectApiKey(handlers, "openalex", secret, { scope: "global" });

	let capturedEnv: NodeJS.ProcessEnv | undefined;
	const bashTool = createPluginSkillBashTool(env.agentDir, env.projectB, {
		operations: {
			exec: async (_command, _cwd, opts) => {
				capturedEnv = opts.env;
				opts.onData(Buffer.from(`key=${opts.env?.OPENALEX_API_KEY ?? ""}\n`));
				return { exitCode: 0 };
			},
		},
	});
	expect(bashTool).toBeDefined();

	const result = await withProcessEnv(
		{
			NODE_OPTIONS: "--require /tmp/evil.js",
			PYTHONSTARTUP: "/tmp/evil.py",
			BASH_ENV: "/tmp/evil.sh",
			LD_PRELOAD: "/tmp/evil.so",
			DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
			UV_CACHE_DIR: "/tmp/uv-cache",
			VIRTUAL_ENV: "/tmp/my-venv",
		},
		() =>
			(bashTool as unknown as { execute: (...args: unknown[]) => Promise<{ content: unknown }> }).execute(
				"tc-1",
				{ command: "echo test" },
				undefined,
				undefined,
				{ sessionManager: { getSessionId: () => "s-bash-test", getSessionFile: () => undefined } },
			),
	);

	expect(capturedEnv?.OPENALEX_API_KEY).toBe(secret);
	expect(capturedEnv?.NODE_OPTIONS).toBeUndefined();
	expect(capturedEnv?.PYTHONSTARTUP).toBeUndefined();
	expect(capturedEnv?.BASH_ENV).toBeUndefined();
	expect(capturedEnv?.LD_PRELOAD).toBeUndefined();
	expect(capturedEnv?.DYLD_INSERT_LIBRARIES).toBeUndefined();
	expect(capturedEnv?.PATH).toContain(process.env.PATH ?? "");
	expect(capturedEnv?.HOME).toBe(process.env.HOME);
	expect(capturedEnv?.UV_CACHE_DIR).toBe("/tmp/uv-cache");
	expect(capturedEnv?.VIRTUAL_ENV).toBe("/tmp/my-venv");

	const redacted = runRedactorExt(env.agentDir, env.projectB, {
		toolName: "bash",
		content: result.content,
		details: { raw: secret },
	});
	expect(JSON.stringify(redacted)).not.toContain(secret);
});
