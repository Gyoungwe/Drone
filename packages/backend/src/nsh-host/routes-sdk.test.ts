import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { createBackend } from "../create-backend";
import { startNshHostDaemon } from "./daemon";
import { createProjectOps } from "./handlers/projects";
import { createNshRouter } from "./router";
import type { NshHostContext } from "./types";

const sandbox = await vi.hoisted(async () => {
	const { mkdtemp } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const home = await mkdtemp(`${tmpdir()}/nsh-home-`);
	for (const k of ["HOME", "USERPROFILE"]) vi.stubEnv(k, home);
	vi.stubEnv("PI_CODING_AGENT_DIR", `${home}/agent`);
	return home;
});
afterAll(() => {
	vi.unstubAllEnvs();
	return rm(sandbox, { recursive: true, force: true });
});
const methods = {
	accounts: "list connect switch revoke resign disconnectProvider migrationPlan runMigration",
	sessions:
		"list get create send abort respondAsk archive rename delete moveToProject contextUsage getChild sendToChild reselectWorkspace listSlashCommands loadedResources",
	workspace:
		"listFiles searchFiles readFile readImageThumbnail readAttachmentThumbnail revealInFolder copyImage writeFile diff pickAttachment validateAttachments pickProjectFolder pickLiterature",
	harnessConfig: "get reset rollback save",
	knowledge:
		"tree read search applyPatch createNote renameNote deleteNote relations listVaults bindVault pickVaultFolder runTidy listProposals previewProposal resolveProposal listProposalHistory undoProposal resolveProposalBatch",
	memory:
		"list upsert remove listProposals listRecentAccepted resolveProposal groomPreview groomApply listCoreProfile upsertCoreProfile demoteCoreProfile toggleLock listActivity undoActivity listArchive restoreArchive listConflicts resolveConflict getPolicy setPolicy",
	comments: "list save delete resolve reanchor",
	compute: "discoverLocalSsh listRemoteDir readRemoteFile pullRemoteFile mkdirRemote",
	literature:
		"search list inspect previewUrl pageMetrics outline searchInPaper importPaths importRecord update remove reverify generateSummary saveExcerptToVault translateSelection askAboutPaper institutionStatus toggleInstitutionLogin listAnnotations saveAnnotation deleteAnnotation annotations.list annotations.create annotations.update annotations.delete annotations.exportToVault",
	mcpApps: "approveDomains callBridge close open",
	ops: "listBots setBotModel setBotAvatar updateBotDoc listProjects createProject updateProject archiveProject setProjectRemoteBinding listHosts addHost updateHost deleteHost testHost prepareDirect reviewDirect getJobResult listJobs cancelJob deleteJob clearFinishedJobs getJobPage getJobLog listSchedules listScheduleTemplates enableScheduleTemplate createSchedule updateSchedule triggerScheduleNow deleteSchedule listCalendarItems createCalendarItem updateCalendarItem deleteCalendarItem approveAction",
	plugins:
		"catalog checkUpdates discoverLocalAntigravity getDetail install list preview readSkillDoc remove toggle update listPermissions revokePermission clearPermissions openSidecar stopSidecar sidecarStatus sidecarAction exportSidecarDataset",
	researchLedger: "get exportBundle updateHumanReview setScope waiveScopeDrift extractFromSession",
	researchPlans: "list get listGrouped",
	rsi: "listReports getReport runAuditNow applyProposal dismissProposal",
	skills: "checkUpdates update auditRedundancy archiveRedundant restoreArchive",
	settings:
		"get patch getFastBrain setFastBrain setFastBrainMode setFastBrainKey setFastBrainModel testFastBrain exportFastBrainCorpus clearFastBrainCorpus getLocalLayaStatus installLocalLaya cancelLocalLayaInstall uninstallLocalLaya importLocalLayaDir checkLocalLayaUpdate updateLocalLaya localEmbedStatus localEmbedInstall localEmbedUpdate localEmbedUnload getComputerUseStatus setComputerUseEnabled installComputerUseBinary cancelComputerUseDownload openComputerUsePermissionSettings testComputerUse listModels listProviders authorizeProvider respondAuthPrompt cancelAuthorize logoutProvider configureModel setExtensionEnabled addMcpServer updateMcpServer removeMcpServer listMcpServers refreshMcpServer listMcpTools listConnectors authorizeConnector browseConnectorCatalog installCatalogConnector browseBioContextCatalog getBioContextServerTools toggleModelEnabled syncUpstreamModels testProvider mobileLinkStatus setMobileLinkPrefs rotateMobilePairing revokeMobileDevice listExtensions addLocalExtension removeLocalExtension pickExtensionFolder updateBuiltinExtension listSkills translateSkills browseSkillCatalog installSkill removeSkill removeSkillRepo updateSkill checkSkillRepoUpdates updateSkillRepo getUsageStats recordUsageEvent resetUsageStats cleanupIdleCapability listIntegrations getMcpStatus enableBuiltinMcp toggleIntegration saveWebdavCredentials testWebdav syncWebdavNow accountQuota",
	slides:
		"getRuntimeStatus installRuntime upgradeRuntime listTemplates importTemplate listDecks createDeck updateDeck getDeckSnapshot unwatchDeck readSlidePreview readSlideThumbnail saveSlideNote openPptx buildActionPrompt inspectSlide listHistory diffRevisions patchElements manageSlides undo redo rollback checkpoint setSlideLock exportPptx",
	extensions: "listBuiltin listLocal listDiscovered addLocal removeLocal",
	statusBar: "listItems quota",
	telemetry: "listSessions getSession annotateRoutingTurn exportSummary",
	uiOverrides: "get reset rollback safeModeStatus save",
	uiViews: "applyImport delete exportBundle get list previewImport rollback save",
	updates:
		"status check applyHotUpdate upgradeHomebrew setChannel setPreferences skipVersion getInterruptedOnRestart clearInterruptedOnRestart rollback restartApp",
};
async function workspace() {
	const [cwd, closers] = [await mkdtemp(join(tmpdir(), "rpc-")), [] as Array<() => void>];
	await mkdir(join(cwd, "agent"));
	const ctx: NshHostContext = {
		onClose: (cb) => void closers.push(cb),
		backend: {},
		agentDir: join(cwd, "agent"),
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: () => undefined,
	};
	onTestFinished(() => {
		for (const cb of closers) cb();
		return rm(cwd, { recursive: true, force: true });
	});
	return { ctx, cwd, router: createNshRouter(ctx) };
}
it("rejects a missing private project folder before checking directory availability", async () => {
	const { ctx } = await workspace();
	const pickFolder = createProjectOps(ctx, async () => join(ctx.agentDir, "not-created"))[
		"workspace.pickProjectFolder"
	];
	await expect(pickFolder?.()).rejects.toMatchObject({ code: "PRIVATE_PATH" });
});
it("accepts only a chosen public project folder and grants access after saving", async () => {
	const { ctx, cwd } = await workspace();
	const path = join(await realpath(cwd), "study");
	await mkdir(path);
	ctx.workspaceRoots.clear();
	let choice: string | null = null;
	const routes = createProjectOps(ctx, async () => choice);
	const pickFolder = routes["workspace.pickProjectFolder"];
	expect(await pickFolder?.()).toBeNull();
	choice = ctx.agentDir;
	await expect(pickFolder?.()).rejects.toMatchObject({ code: "PRIVATE_PATH" });
	choice = path;
	expect(await pickFolder?.()).toBe(path);
	expect(ctx.workspaceRoots.size).toBe(0);
	await routes["ops.createProject"]?.({ name: "Study", cwd: path });
	expect(ctx.workspaceRoots.has(path)).toBe(true);
});
it("routes a child follow-up only to a writable child of the requested parent", async () => {
	const { ctx, cwd } = await workspace();
	const child = { sessionId: "child", parentSessionId: "parent", cwd, readOnly: false };
	const owner = { sessionId: "parent", cwd, readOnly: false };
	const sendSubagentMessage = vi.fn(async () => ({ assistantMessageId: "reply" }));
	const sessions = {
		listSubagentSessions: async () => [child],
		listAllSessions: async () => [owner],
		listActiveSessionRuntime: () => [],
		sendSubagentMessage,
	} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>;
	const router = createNshRouter({ ...ctx, backend: { sessions } });
	const send = (parent: string) => router.invoke("sessions.sendToChild", ["child", "核验", parent]);
	await expect(send("other")).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
	await send("parent");
	expect(sendSubagentMessage).toHaveBeenCalledWith("child", "parent", "核验", "followUp");
	owner.readOnly = true;
	await expect(send("parent")).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
	owner.readOnly = false;
	child.readOnly = true;
	await expect(send("parent")).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
	expect(sendSubagentMessage).toHaveBeenCalledTimes(1);
});
it("blocks child follow-ups when parent is archived, turns read-only mid-flight, or child workspace is unauthorized", async () => {
	const { ctx, cwd } = await workspace();
	const outside = await mkdtemp(join(tmpdir(), "rpc-outside-"));
	onTestFinished(() => rm(outside, { recursive: true, force: true }));
	const child = { sessionId: "child", parentSessionId: "parent", cwd, readOnly: false };
	const owner: { sessionId: string; cwd: string; readOnly: boolean; archived?: boolean } = {
		sessionId: "parent",
		cwd,
		readOnly: false,
	};
	let archivedIds: string[] = [];
	let listCalls = 0;
	let flipParentReadOnlyOnSecondList = false;
	const sendSubagentMessage = vi.fn(async () => ({ assistantMessageId: "reply" }));
	const sessions = {
		listSubagentSessions: async () => [child],
		listAllSessions: async () => {
			listCalls += 1;
			if (flipParentReadOnlyOnSecondList && listCalls >= 2) {
				return [{ ...owner, readOnly: true }];
			}
			return [{ ...owner }];
		},
		listArchivedSessionIds: async () => archivedIds,
		listActiveSessionRuntime: () => [],
		sendSubagentMessage,
	} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>;
	const router = createNshRouter({ ...ctx, backend: { sessions } });
	const send = () => router.invoke("sessions.sendToChild", ["child", "核验", "parent"]);

	// 1. Parent marked archived via meta or archive list
	owner.archived = true;
	await expect(send()).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
	owner.archived = false;
	archivedIds = ["parent"];
	await expect(send()).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
	archivedIds = [];
	// 2. Unauthorized cross-workspace child
	child.cwd = outside;
	await expect(send()).rejects.toMatchObject({ code: "WORKSPACE_UNAVAILABLE" });
	child.cwd = cwd;
	// 3. TOCTOU race: parent becomes read-only after initial check
	listCalls = 0;
	flipParentReadOnlyOnSecondList = true;
	await expect(send()).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
	expect(sendSubagentMessage).not.toHaveBeenCalled();
});
it("keeps a proposal pending when its saved body differs", async () => {
	const { ctx, cwd } = await workspace();
	const ref = { kind: "file", layer: "project", file: "note.md" };
	const resolveDecisionOutcome = vi.fn();
	const backend = Object.assign({}, ctx.backend, {
		memory: {
			create: async () => ({ ref }),
			entries: async () => ({ project: [{ ref, layer: "project", title: "Note", body: "stale" }] }),
		},
		decisionFeedback: {
			listPendingMemoryProposals: () => [
				{ traceId: "note", gateTraceId: "note", cwd, suggestedTitle: "Note", suggestedContent: "expected" },
			],
			resolveDecisionOutcome,
		},
	});
	const router = createNshRouter({ ...ctx, backend });
	await expect(router.invoke("memory.resolveProposal", ["note", "accept_project"])).rejects.toThrow(
		"Memory write verification failed",
	);
	expect(resolveDecisionOutcome).not.toHaveBeenCalled();
});
async function memoryVerificationFixture() {
	const { ctx, cwd } = await workspace();
	type Entry = {
		ref: { kind: "file"; layer: "project" | "global"; file: string };
		layer: "project" | "global";
		title: string;
		body: string;
	};
	const stored = new Map<string, Entry>();
	let seq = 0;
	let corruptNextProject = true;
	const corruptGlobal = true;
	const resolveDecisionOutcome = vi.fn();
	const deleteSpy = vi.fn(async (_cwd: string, ref: { layer: string; file: string }) => {
		stored.delete(`${ref.layer}:${ref.file}`);
		return { removed: true };
	});
	const backend = Object.assign({}, ctx.backend, {
		memory: {
			create: async (_cwd: string, input: { layer: "project" | "global"; title: string; body: string }) => {
				seq += 1;
				const ref = { kind: "file" as const, layer: input.layer, file: `note-${seq}.md` };
				const body =
					input.layer === "project" && corruptNextProject
						? "partial"
						: input.layer === "global" && corruptGlobal
							? "stale-global"
							: input.body.replaceAll(/\r\n?/g, "\n").trim().normalize("NFC");
				if (input.layer === "project") corruptNextProject = false;
				stored.set(`${input.layer}:${ref.file}`, {
					ref,
					layer: input.layer,
					title: input.title.replaceAll(/\s+/g, " ").trim().normalize("NFC"),
					body,
				});
				return { ref };
			},
			delete: deleteSpy,
			entries: async () => ({
				project: [...stored.values()].filter((e) => e.layer === "project"),
				global: [...stored.values()].filter((e) => e.layer === "global"),
			}),
		},
		decisionFeedback: {
			listPendingMemoryProposals: () => [
				{
					traceId: "p1",
					gateTraceId: "p1",
					cwd,
					suggestedTitle: "Cafe\u0301  Note",
					suggestedContent: "  line 1\r\nline 2\n  ",
				},
			],
			resolveDecisionOutcome,
		},
	});
	const router = createNshRouter({ ...ctx, backend });
	return { router, stored, deleteSpy, resolveDecisionOutcome };
}
it("normalizes memory verification, rolls back failed creates before retry, and checks global scope", async () => {
	const { router, stored, deleteSpy, resolveDecisionOutcome } = await memoryVerificationFixture();
	// Invalid action never defaults to global
	await expect(router.invoke("memory.resolveProposal", ["p1", "accept"])).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});

	// Global scope also verifies and rolls back on mismatch
	await expect(router.invoke("memory.resolveProposal", ["p1", "accept_global"])).rejects.toThrow(
		"Memory write verification failed",
	);
	expect(deleteSpy).toHaveBeenCalledTimes(1);
	expect(stored.size).toBe(0);
	expect(resolveDecisionOutcome).not.toHaveBeenCalled();
	// Project partial write fails, rolls back, and retry succeeds without duplicate despite CRLF/trim/Unicode normalization
	await expect(router.invoke("memory.resolveProposal", ["p1", "accept_project"])).rejects.toThrow(
		"Memory write verification failed",
	);
	expect(deleteSpy).toHaveBeenCalledTimes(2);
	expect(stored.size).toBe(0);
	expect(resolveDecisionOutcome).not.toHaveBeenCalled();
	const saved = await router.invoke("memory.resolveProposal", ["p1", "accept_project"]);
	expect(saved).toMatchObject({ scope: "project", title: "Caf\u00e9 Note", content: "line 1\nline 2" });
	expect(stored.size).toBe(1);
	expect(resolveDecisionOutcome).toHaveBeenCalledWith("memory-write-gate.v1", "p1", {
		userAction: "accepted",
	});
});
it("whitelists all contract names and aliases", async () => {
	const { router } = await workspace();
	const names = Object.entries(methods).flatMap(([domain, entries]) =>
		entries.split(" ").map((name) => `${domain}.${name}`),
	);
	expect(router.listMethods()).toEqual(names.sort());
	for (const name of ["sessions.dispose", "constructor", "__proto__", "settings.saveApiKey"])
		await expect(router.invoke(name, [])).rejects.toMatchObject({ code: "METHOD_NOT_FOUND" });
});
it("persists settings, projects and Vault selection and validates note paths", async () => {
	const { cwd, ctx, router } = await workspace();
	const vault = join(cwd, "vault");
	await mkdir(vault);
	await router.invoke("knowledge.bindVault", [{ name: "Notes", path: vault }]);
	await router.invoke("knowledge.createNote", [{ path: "a.md", title: "Test", content: "body" }]);
	await router.invoke("settings.patch", [{ language: "en" }]);
	await router.invoke("ops.createProject", [{ name: "My project", cwd }]);
	const reopened = createNshRouter(ctx);
	expect(await reopened.invoke("settings.get", [])).toMatchObject({ language: "en" });
	expect(await reopened.invoke("ops.listProjects", [])).toMatchObject([{ name: "My project" }]);
	expect(await reopened.invoke("knowledge.read", ["a.md"])).toMatchObject({ title: "Test" });
	await symlink(tmpdir(), join(vault, "link"));
	await expect(router.invoke("knowledge.applyPatch", ["link/x.md", "x"])).rejects.toThrow();
	await expect(router.invoke("knowledge.bindVault", [{ name: "bad", path: tmpdir() }])).rejects.toThrow();
	await expect(
		router.invoke("ops.createProject", [{ name: "bad", cwd: tmpdir(), trusted: true }]),
	).rejects.toThrow();
});
it("keeps agent files private even inside a broader workspace", async () => {
	const { ctx, cwd, router } = await workspace();
	const path = join(ctx.agentDir, "auth.json");
	await symlink(ctx.agentDir, join(cwd, "alias"));
	for (const [method, args] of [
		["workspace.writeFile", [path, "fixture"]],
		["workspace.diff", [join(cwd, "alias", "auth.json"), "fixture"]],
		["workspace.listFiles", [cwd, "alias"]],
		["knowledge.bindVault", [{ path: cwd }]],
	] as const)
		await expect(router.invoke(method, [...args])).rejects.toMatchObject({ code: "PRIVATE_PATH" });
});
it.runIf(process.platform === "darwin" || process.platform === "win32")(
	"keeps a not-yet-created agent directory private on case-insensitive volumes",
	async () => {
		const { ctx, cwd } = await workspace();
		const agentDir = join(cwd, "pi", "agent");
		const router = createNshRouter({ ...ctx, agentDir });
		for (const path of [join(cwd, "PI", "Agent", "auth.json"), join(cwd, "pi", "AGENT", "models.json")])
			await expect(router.invoke("workspace.writeFile", [path, "{}"])).rejects.toMatchObject({
				code: "PRIVATE_PATH",
			});
	},
);
it("rejects unregistered local sources before touching the installer", async () => {
	const { router } = await workspace();
	for (const method of ["extensions.addLocal", "settings.addLocalExtension"])
		await expect(router.invoke(method, [tmpdir()])).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
});
it("checks the resolved note extension", async () => {
	const { cwd, router } = await workspace();
	const path = join(cwd, "notes");
	await router.invoke("knowledge.bindVault", [{ path }]);
	await router.invoke("workspace.writeFile", [join(path, "data.json"), "{}"]);
	await symlink("data.json", join(path, "alias.md"));
	await expect(router.invoke("knowledge.read", ["alias.md"])).rejects.toMatchObject({ code: "INVALID_PATH" });
});
it("dispatches to a real isolated backend, including unsaved sessions", async () => {
	const { cwd, ctx } = await workspace();
	const roots = [fileURLToPath(new URL("../../../../extension-packages/node_modules", import.meta.url))];
	expect(process.env.PI_CODING_AGENT_DIR).toBe(`${sandbox}/agent`);
	const backend = createBackend({
		dailyDiscovery: false,
		defaultCwd: cwd,
		desktopIntegration: { extensionPackageRoots: roots, appendSystemPrompt: [], additionalSkillPaths: [] },
	});
	try {
		await backend.sessions.init();
		const routes = createNshRouter({ ...ctx, backend, extensionRoots: roots });
		const call = (m: string, a: unknown[] = []) => routes.invoke(m, a);
		const probe = vi
			.spyOn(backend.settings, "testProvider")
			.mockResolvedValueOnce({ ok: false, error: "api_key=private-fixture" });
		const result = await call("settings.testProvider", ["fixture"]);
		probe.mockRestore();
		expect(result).toMatchObject({ ok: false });
		expect(JSON.stringify(result)).not.toContain("private-fixture");
		const session = (await call("sessions.create", [{ cwd, title: "NSH" }])) as { id: string };
		expect(await call("sessions.list")).toContainEqual(
			expect.objectContaining({ id: session.id, title: "NSH" }),
		);
		expect(await call("sessions.get", [session.id])).toMatchObject({ messages: [] });
		const proj = await call("ops.createProject", [{ name: "Study", cwd, background: "Background" }]);
		expect(proj).toMatchObject({ background: "Background" });
		const item = (await call("memory.upsert", [{ scope: "global", title: "Example", content: "Note" }])) as {
			id: string;
		};
		expect(await call("memory.list", ["global"])).toContainEqual(expect.objectContaining({ id: item.id }));
		await call("memory.remove", [item.id]);
		expect(await call("memory.list")).toBeInstanceOf(Array);
		expect(await call("ops.listHosts")).toBeInstanceOf(Array);
		expect(await call("extensions.listBuiltin")).toContainEqual(expect.objectContaining({ id: "pi-core" }));
		expect(await call("literature.list")).toEqual([]);
		expect(await call("settings.get")).toMatchObject({ permissionMode: "default" });
		expect(await call("workspace.listFiles", [cwd])).toBeInstanceOf(Array);
	} finally {
		await backend.dispose();
	}
});
it("disposes only once on parent EOF and concurrent shutdown", async () => {
	const [{ cwd, ctx }, input] = [await workspace(), new PassThrough()];
	let disposed = 0;
	const daemon = await startNshHostDaemon({
		...ctx,
		workspaceRoots: [cwd],
		backend: { dispose: async () => void disposed++ },
		stdio: { input, output: new PassThrough() },
	});
	input.end();
	await new Promise((r) => input.once("end", r));
	await Promise.all([daemon.shutdown(), daemon.shutdown()]);
	expect(disposed).toBe(1);
});
