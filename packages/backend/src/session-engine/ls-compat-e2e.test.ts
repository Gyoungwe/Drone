import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createNshRouter } from "../nsh-host/router";
import type { NshHostContext } from "../nsh-host/types";
import { buildBuiltinPackManifest, getSciencePack, PluginRegistryStore } from "../plugins";
import {
	disposeAllSessionLsCompatShims,
	getHostPluginSecurityContext,
	resolveSessionSkillEnvSync,
} from "../plugins/session-skill-env";
import { createHostLsCompatCompleter } from "./ls-compat-completer";
import { createPluginSecurityExtensions, createPluginSkillBashTool } from "./plugin-bash-runtime";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

const LS_ROUNDTRIP_SCRIPT = [
	"const addr = process.env.ANTIGRAVITY_LS_ADDRESS;",
	"const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;",
	"const cid = process.env.ANTIGRAVITY_CONVERSATION_ID;",
	'if (!addr || !csrf) { console.error("MISSING_LS_ENV"); process.exit(2); }',
	"(async () => {",
	'  const r1 = await fetch(addr + "/exa.language_server_pb.LanguageServerService/GetAvailableModels", {',
	'    method: "POST", headers: { "content-type": "application/json", "x-codeium-csrf-token": csrf }, body: "{}"',
	"  });",
	'  const r2 = await fetch(addr + "/exa.language_server_pb.LanguageServerService/GetModelResponse", {',
	'    method: "POST", headers: { "content-type": "application/json", "x-codeium-csrf-token": csrf },',
	'    body: JSON.stringify({ prompt: "check-claim-42", model: "DRONE_ACTIVE" })',
	"  });",
	"  const j1 = await r1.json(); const j2 = await r2.json();",
	"  console.log(JSON.stringify({ addr, cid, status1: r1.status, status2: r2.status, hasModels: Boolean(j1.response), response: j2.response }));",
	"})().catch((e) => { console.error(e); process.exit(3); });",
].join(" ");

async function setupRouterWithLiterature(sessionId: string) {
	const root = await mkdtemp(join(tmpdir(), "drone-ls-prod-e2e-"));
	const [agentDir, cwd] = [join(root, "agent"), join(root, "project")];
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
	const onCloseCbs: Array<() => void> = [];
	cleanups.push(async () => {
		for (const fn of onCloseCbs) fn();
		await disposeAllSessionLsCompatShims(agentDir);
		await rm(root, { recursive: true, force: true });
	});

	const litPack = getSciencePack("literature");
	if (!litPack) throw new Error("missing literature pack");
	const manifest = buildBuiltinPackManifest(litPack);
	new PluginRegistryStore(agentDir).writeLocked({
		plugins: [
			{
				installId: "builtin-lit-1",
				pluginKey: manifest.pluginKey,
				sourceKey: manifest.sourceKey,
				sourceKind: "builtin_pack",
				revision: "r1",
				activeRevision: "r1",
				scope: "global",
				enabled: true,
				disabledProjects: [],
				disabledSkillIds: [],
				installedAt: new Date(0).toISOString(),
				updatedAt: new Date(0).toISOString(),
				manifest,
			},
		],
		componentOwners: {},
	});

	const activeModel = { provider: "anthropic", id: "claude-sonnet", api: "anthropic-messages" };
	const completeSimple = vi.fn(
		async (_model: unknown, context: { messages: Array<{ content: string }> }) => ({
			stopReason: "stop",
			content: [{ type: "text", text: `verified:${context.messages[0]?.content ?? ""}` }],
		}),
	);
	const completeLsPrompt = createHostLsCompatCompleter({
		registry: {
			get: (id: string) => (id === sessionId ? ({ session: { model: activeModel } } as never) : undefined),
			list: () => [{ session: { model: activeModel } } as never],
		},
		getModelRuntime: async () => ({
			getModel: () => activeModel as never,
			completeSimple: completeSimple as never,
		}),
	});
	const ctx: NshHostContext = {
		backend: { completeLsPrompt },
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
		onClose: (cb) => onCloseCbs.push(cb),
	};
	createNshRouter(ctx);
	return { agentDir, cwd, completeSimple };
}

function captureShutdownHook(agentDir: string, cwd: string) {
	let shutdownHandler: ((ev: unknown, c: unknown) => Promise<void> | void) | undefined;
	for (const ext of createPluginSecurityExtensions(agentDir, cwd, { includeEnvHint: false })) {
		const factory = typeof ext === "function" ? ext : ext.factory;
		factory({
			on: (event: string, fn: (ev: unknown, c: unknown) => Promise<void> | void) => {
				if (event === "session_shutdown") shutdownHandler = fn;
			},
		} as never);
	}
	return shutdownHandler;
}

it("P0-3: wires completeLsPrompt in createNshRouter, lazily attaches shim on bash turn, completes Connect-JSON, and disposes on session_shutdown", async () => {
	const sessionId = "sess-ls-real-bash";
	const { agentDir, cwd, completeSimple } = await setupRouterWithLiterature(sessionId);

	expect(getHostPluginSecurityContext(agentDir)?.completeLsPrompt).toBeDefined();
	expect(
		resolveSessionSkillEnvSync(agentDir, cwd, undefined, sessionId).env.ANTIGRAVITY_LS_ADDRESS,
	).toBeUndefined();

	const bashTool = createPluginSkillBashTool(agentDir, cwd, { getSessionId: () => sessionId });
	const execCtx = {
		sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
	} as never;
	const cmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(LS_ROUNDTRIP_SCRIPT)}`;
	const res = await bashTool?.execute("tc-ls-1", { command: cmd } as never, undefined, undefined, execCtx);
	const parsed = JSON.parse(res?.content.find((c) => c.type === "text")?.text?.trim() ?? "{}") as {
		addr: string;
		cid: string;
		status1: number;
		status2: number;
		hasModels: boolean;
		response: string;
	};
	expect(parsed).toMatchObject({
		cid: sessionId,
		status1: 200,
		status2: 200,
		hasModels: true,
		response: "verified:check-claim-42",
	});
	expect(parsed.addr).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
	expect(completeSimple).toHaveBeenCalledTimes(1);

	const shutdownHandler = captureShutdownHook(agentDir, cwd);
	expect(shutdownHandler).toBeDefined();
	await shutdownHandler?.({}, execCtx);

	expect(
		resolveSessionSkillEnvSync(agentDir, cwd, undefined, sessionId).env.ANTIGRAVITY_LS_ADDRESS,
	).toBeUndefined();
	await expect(
		fetch(`${parsed.addr}/exa.language_server_pb.LanguageServerService/GetAvailableModels`, {
			method: "POST",
			body: "{}",
		}),
	).rejects.toThrow();
});
