import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DecisionModelSettingsView, LocalLayaStatusView } from "@drone/shared";
import { expect, it, vi } from "vitest";
import { createNshRouter } from "../router";
import type { DroneEvent, NshHostContext } from "../types";
import { assertSafeFirstPartyPackage, pickExtensionFolderPath } from "./extensions-update";
import { sanitizeSecretText } from "./settings-guards";
import { taskAssistance } from "./task-assistance";

type Backend = NshHostContext["backend"];

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "nsh-s3-32a-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const events: DroneEvent[] = [];
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: (ev) => events.push(ev),
	};
	return { root, agentDir, cwd, events, ctx };
}

function makeLocalLayaMock() {
	let cb: ((s: LocalLayaStatusView) => void) | undefined;
	let laya: LocalLayaStatusView = {
		installed: false,
		runtimeReady: false,
		platformSupported: true,
		modelId: null,
		modelSource: null,
		modelDir: null,
		diskBytes: 0,
		state: "not-installed",
	};
	return {
		getStatus: vi.fn(async () => laya),
		install: vi.fn(async () => {
			cb?.({
				...laya,
				state: "installing",
				progress: { stage: "downloading-model", downloadedBytes: 512, totalBytes: 1024 },
			});
			laya = {
				...laya,
				installed: true,
				runtimeReady: true,
				modelId: "drone-laya-zh-en-v1",
				modelSource: "builtin-hf",
				state: "ready-idle",
			};
			cb?.(laya);
			return laya;
		}),
		cancel: vi.fn(async () => undefined),
		uninstall: vi.fn(async () => {
			laya = { ...laya, installed: false, runtimeReady: false, state: "not-installed" };
			return laya;
		}),
		importLocalModelDir: vi.fn(async (dir: string) => {
			laya = { ...laya, installed: true, modelDir: dir, modelSource: "custom-local", state: "ready-idle" };
			return laya;
		}),
		onProgress: vi.fn((fn: (s: LocalLayaStatusView) => void) => {
			cb = fn;
			return () => {
				cb = undefined;
			};
		}),
		dispose: vi.fn(async () => undefined),
	} as NonNullable<Backend["localLaya"]>;
}

function makeFastBrainMocks() {
	const dm: DecisionModelSettingsView = {
		enabled: true,
		engine: "typesafe-cloud",
		points: {
			catalogClassify: true,
			turnRouting: true,
			routineScreening: true,
			recallGate: true,
			recallRerank: true,
			memoryWriteGate: true,
		},
		apiKeySet: true,
		corpusCaptureEnabled: false,
		selectedModel: "jev-latest",
		availableModels: ["jev-latest", "jev-1.14.0", "drone-laya-zh-en-v1"],
	};
	const decisionModel = {
		getSettings: vi.fn(async () => dm),
		saveSettings: vi.fn(async (input) => Object.assign(dm, input)),
		setApiKey: vi.fn(async () => Object.assign(dm, { apiKeySet: true })),
		clearApiKey: vi.fn(async () => Object.assign(dm, { apiKeySet: false })),
		testConnection: vi.fn(async () => ({
			ok: true,
			enabled: true,
			latencyMs: 42,
			model: "jev-1.14.0",
			availableModels: ["jev-1.14.0"],
		})),
	} as unknown as NonNullable<Backend["decisionModel"]>;
	return { decisionModel, localLaya: makeLocalLayaMock() };
}

it("bridges fastbrain model switching, probe, and local Laya install/import with path guards", async ({
	onTestFinished,
}) => {
	const { root, ctx, events } = await makeCtx(onTestFinished);
	const fullCtx: NshHostContext = { ...ctx, backend: makeFastBrainMocks() };
	const router = createNshRouter(fullCtx);

	expect(await router.invoke("settings.getFastBrain", [])).toMatchObject({
		installed: true,
		mode: "jev",
		model: "jev-latest",
	});
	for (const bad of ["../evil", "gpt-4o"]) {
		await expect(router.invoke("settings.setFastBrainModel", [bad])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}
	expect(await router.invoke("settings.setFastBrainModel", ["jev-1.14.0"])).toMatchObject({
		model: "jev-1.14.0",
	});
	expect(await router.invoke("settings.testFastBrain", [])).toEqual({
		ok: true,
		latencyMs: 42,
		model: "jev-1.14.0",
		message: "jev-1.14.0",
		detail: "jev-1.14.0",
	});

	expect(await router.invoke("settings.installLocalLaya", [])).toMatchObject({
		installed: true,
		modelId: "drone-laya-zh-en-v1",
	});
	expect(events.filter((e) => e.type === "local_laya_progress")).toHaveLength(2);
	expect(await router.invoke("settings.cancelLocalLayaInstall", [])).toMatchObject({
		installed: true,
		state: "ready-idle",
	});
	expect(await router.invoke("settings.uninstallLocalLaya", [])).toMatchObject({ installed: false });

	const modelDir = join(root, "custom-laya");
	await mkdir(modelDir);
	const realModelDir = await realpath(modelDir);
	expect(await router.invoke("settings.importLocalLayaDir", [modelDir])).toMatchObject({
		installed: true,
		modelDir: realModelDir,
	});
	expect(
		await taskAssistance(fullCtx, async () => modelDir).handlers["settings.importLocalLayaDir"]?.(),
	).toMatchObject({ modelDir: realModelDir });
});

it("blocks symlinks, private agentDir, and protected system directories in importLocalLayaDir and pickExtensionFolder", async ({
	onTestFinished,
}) => {
	const { root, ctx } = await makeCtx(onTestFinished);
	const fullCtx: NshHostContext = { ...ctx, backend: makeFastBrainMocks() };
	const router = createNshRouter(fullCtx);

	const modelDir = join(root, "custom-laya");
	await mkdir(modelDir);
	const linkDir = join(root, "laya-link");
	await symlink(modelDir, linkDir, process.platform === "win32" ? "junction" : undefined);
	const nestedSub = join(modelDir, "sub");
	await mkdir(nestedSub);
	const parentLinkSub = join(linkDir, "sub");
	await expect(router.invoke("settings.importLocalLayaDir", [linkDir])).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	await expect(router.invoke("settings.importLocalLayaDir", [parentLinkSub])).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	await expect(router.invoke("settings.importLocalLayaDir", [ctx.agentDir])).rejects.toMatchObject({
		code: "PRIVATE_PATH",
	});
	const protectedSystemDir = process.platform === "win32" ? "C:\\Windows" : "/etc";
	await expect(router.invoke("settings.importLocalLayaDir", [protectedSystemDir])).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	expect(await pickExtensionFolderPath(fullCtx, async () => modelDir)).toBe(await realpath(modelDir));
	await expect(pickExtensionFolderPath(fullCtx, async () => linkDir)).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	await expect(pickExtensionFolderPath(fullCtx, async () => parentLinkSub)).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	await expect(pickExtensionFolderPath(fullCtx, async () => protectedSystemDir)).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	await expect(pickExtensionFolderPath(fullCtx, async () => ctx.agentDir)).rejects.toMatchObject({
		code: "PRIVATE_PATH",
	});
});

it("supports provider logout, accountHint passthrough, and sanitized probe errors", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	let connected = true;
	const removeCredential = vi.fn(async () => {
		connected = false;
	});
	const settings = {
		listProviders: vi.fn(async () => [
			{
				id: "antigravity",
				name: "Google Antigravity",
				configured: connected,
				oauth: { loginLabel: "OAuth" },
				authLabel: connected ? "OAuth · scientist@lab.org" : undefined,
				models: [],
			},
		]),
		removeCredential,
		testProvider: vi
			.fn()
			.mockResolvedValueOnce({ ok: false, error: "HTTP 401 Unauthorized (Bearer secret-token-123)" })
			.mockResolvedValueOnce({ ok: false, error: 'Bad request {"api_key": "sk-live-secret999"}' }),
	} as unknown as NonNullable<Backend["settings"]>;

	const router = createNshRouter({ ...ctx, backend: { settings } });
	expect(await router.invoke("settings.listProviders", [])).toEqual([
		{
			provider: "antigravity",
			label: "Google Antigravity",
			authKind: "oauth",
			connected: true,
			accountHint: "OAuth · scientist@lab.org",
		},
	]);
	const p1 = (await router.invoke("settings.testProvider", ["antigravity"])) as {
		ok: boolean;
		message: string;
	};
	expect(p1.ok).toBe(false);
	expect(p1.message).toContain("HTTP 401 Unauthorized");
	expect(p1.message).not.toContain("secret-token-123");
	const p2 = (await router.invoke("settings.testProvider", ["antigravity"])) as { message: string };
	expect(p2.message).not.toContain("sk-live-secret999");

	await expect(router.invoke("settings.logoutProvider", ["unknown"])).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	expect(await router.invoke("settings.logoutProvider", ["antigravity"])).toEqual([
		{ provider: "antigravity", label: "Google Antigravity", authKind: "oauth", connected: false },
	]);
	expect(removeCredential).toHaveBeenCalledWith("antigravity");
});

function makeSkillRow(name: string, description: string, source: string, path: string) {
	return {
		name,
		description,
		source: "skill" as const,
		supported: true,
		skill: { name, description, scope: "user" as const, source, path, disableModelInvocation: false },
	};
}

it("reads SKILL.md markdown safely and blocks symlinks, oversized files, and private agentDir", async ({
	onTestFinished,
}) => {
	const { root, cwd, ctx } = await makeCtx(onTestFinished);
	const skillDir = join(cwd, "my-skill");
	await mkdir(skillDir, { recursive: true });
	const skillPath = join(skillDir, "SKILL.md");
	await writeFile(skillPath, "# Real Skill\n\nDetailed instructions.\n");

	const outsideDir = await mkdtemp(join(tmpdir(), "nsh-outside-"));
	onTestFinished(() => rm(outsideDir, { recursive: true, force: true }));
	await writeFile(join(outsideDir, "SKILL.md"), "# Secret");
	const escapeLink = join(skillDir, "escape.md");
	let createdFileSymlink = false;
	try {
		await symlink(join(outsideDir, "SKILL.md"), escapeLink);
		createdFileSymlink = true;
	} catch (error) {
		if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
	}
	const parentEscapeLink = join(cwd, "link-skill-dir");
	await symlink(outsideDir, parentEscapeLink, process.platform === "win32" ? "junction" : undefined);
	const hugeSkillPath = join(skillDir, "HUGE.md");
	await writeFile(hugeSkillPath, "x".repeat(65 * 1024));
	const privateAgentMd = join(ctx.agentDir, "PRIVATE.md");
	await writeFile(privateAgentMd, "# Private Agent Secret");

	const managedDir = join(ctx.agentDir, "skills", "user-demo");
	await mkdir(managedDir, { recursive: true });
	const managedPath = join(managedDir, "SKILL.md");
	await writeFile(managedPath, "# User Demo\n");
	const rows = [
		makeSkillRow("own", "Short", "npm:@gyoungwe/pi-core", skillPath),
		makeSkillRow("user-demo", "Managed", "user", managedPath),
		...(createdFileSymlink ? [makeSkillRow("esc", "Fallback", "local", escapeLink)] : []),
		makeSkillRow("dir-esc", "DirFallback", "local", join(parentEscapeLink, "SKILL.md")),
		makeSkillRow("huge", "HugeFallback", "local", hugeSkillPath),
		makeSkillRow("priv", "PrivateFallback", "local", privateAgentMd),
	];
	const router = createNshRouter({
		...ctx,
		defaultCwd: root,
		backend: {
			sessions: {
				listSlashCommandsForCwd: vi.fn(async () => rows),
			} as unknown as NonNullable<Backend["sessions"]>,
		},
	});
	const skills = (await router.invoke("settings.listSkills", [])) as Array<{
		id: string;
		repo: string;
		detailMarkdown: string;
		source?: string;
		removable?: boolean;
	}>;
	expect(skills.find((s) => s.id === "own")).toMatchObject({
		repo: "Gyoungwe/drone-plugins",
		detailMarkdown: "# Real Skill\n\nDetailed instructions.\n",
		source: "builtin",
		removable: false,
	});
	expect(skills.find((s) => s.id === "user-demo")).toMatchObject({
		source: "user",
		removable: true,
	});
	if (createdFileSymlink) {
		expect(skills.find((s) => s.id === "esc")).toMatchObject({ detailMarkdown: "Fallback" });
	}
	expect(skills.find((s) => s.id === "dir-esc")).toMatchObject({ detailMarkdown: "DirFallback" });
	expect(skills.find((s) => s.id === "huge")).toMatchObject({ detailMarkdown: "HugeFallback" });
	expect(skills.find((s) => s.id === "priv")).toMatchObject({ detailMarkdown: "PrivateFallback" });
});

it("updates builtin extensions and rejects malicious package names or escaped secrets", async ({
	onTestFinished,
}) => {
	const { root, ctx } = await makeCtx(onTestFinished);
	const extRoot = join(root, "ext-mods");
	const pkgDir = join(extRoot, "@gyoungwe", "pi-core");
	await mkdir(pkgDir, { recursive: true });
	await writeFile(
		join(pkgDir, "package.json"),
		JSON.stringify({ name: "@gyoungwe/pi-core", version: "1.0.0", pi: { extensions: ["index.js"] } }),
	);
	await writeFile(join(pkgDir, "index.js"), "export default () => {};");
	const reloadMcpSessions = vi.fn(async () => undefined);
	const router = createNshRouter({
		...ctx,
		extensionRoots: [extRoot],
		backend: {
			sessions: { reloadMcpSessions } as unknown as NonNullable<Backend["sessions"]>,
			packages: {
				updatePackage: vi.fn(async () => ({ status: "succeeded", version: "1.1.0" })),
				listPluginSources: vi.fn(async () => []),
			} as unknown as NonNullable<Backend["packages"]>,
		},
	});
	expect(await router.invoke("settings.updateBuiltinExtension", ["pi-core"])).toMatchObject({
		id: "pi-core",
		version: "1.1.0",
		updated: true,
	});
	expect(reloadMcpSessions).toHaveBeenCalledTimes(1);
	for (const badPkg of [
		"@gyoungwe/..",
		"@gyoungwe/a..b",
		"@gyoungwe/pkg/sub",
		"@gyoungwe/pkg@1.0.0",
		" @gyoungwe/pi-core ",
		"@gyoungwe/pkg\n",
	]) {
		expect(() => assertSafeFirstPartyPackage(badPkg)).toThrow();
	}
	const redacted = sanitizeSecretText('{"password": "my\\"escaped\\"pw"} davs://u:s3cr3t@host/dav', "fb");
	expect(redacted).not.toContain("escaped");
	expect(redacted).not.toContain("s3cr3t");
});
