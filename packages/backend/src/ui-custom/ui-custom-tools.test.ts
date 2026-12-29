import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UiCustomizationUpdatedEvent, UiSpecV1 } from "@gyoungwe/drone-contracts";
import { DEFAULT_PERMISSION_CONFIG, type PermissionConfirm } from "@gyoungwe/drone-contracts/permissions";
import {
	evaluatePermissionCall,
	guardTaintedToolCall,
	registerCustomOverride,
	registerPromptExtension,
} from "@gyoungwe/drone-harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildContextualApproval } from "../permissions/contextual-options";
import { type ApprovalDecision, ApprovalService, projectMemoryPattern } from "../services/approvals";
import type { ExtensionAPI, ExtensionContext } from "../session-engine/sdk";
import { ProjectTrustStore } from "../session-engine/sdk";
import { subscribeUiCustomizationUpdated } from "./ui-custom-events";
import {
	createUiCustomToolsExtension,
	createUiInspectCustomizationTool,
	createUiProposeCustomizationTool,
	UI_INSPECT_CUSTOMIZATION_TOOL,
	UI_PROPOSE_CUSTOMIZATION_TOOL,
} from "./ui-custom-tools";
import { exportUiViewBundle } from "./ui-spec-autofix";
import { createUiViewsStore } from "./ui-views-store";

const tempDirs: string[] = [];

function makeDir(prefix = "drone-ui-tools-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sampleSpec(id = "deg-custom"): UiSpecV1 {
	return {
		schemaVersion: 1,
		id,
		title: "Custom DEG View",
		mounts: ["inline", "dock"],
		root: "root",
		elements: {
			root: { type: "Stack", props: { direction: "column", gap: "md" }, children: ["m1"] },
			m1: { type: "Metric", props: { label: "DEGs", value: "321", tone: "ok" } },
		},
	};
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("T1 red-team: taint hard-deny in permission gate", () => {
	it("hard-denies ui_propose_customization in taint-guard & evaluatePermissionCall under fullAccess", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-taint-proj-");
		const confirm = vi.fn<PermissionConfirm>(async () => true);
		const taintedCtx = {
			tainted: true,
			taintSources: ["external-paper.pdf"],
			interactive: true,
			projectRoot: projectDir,
			cwd: projectDir,
			mode: "fullAccess",
		};
		expect(
			guardTaintedToolCall(
				{ toolName: UI_PROPOSE_CUSTOMIZATION_TOOL, input: { kind: "l2_view" } },
				taintedCtx,
			),
		).toMatchObject({
			action: "deny",
			category: "sensitive-write",
			reason: expect.stringContaining("external-paper.pdf"),
		});
		expect(
			guardTaintedToolCall({ toolName: UI_INSPECT_CUSTOMIZATION_TOOL, input: {} }, taintedCtx),
		).toBeUndefined();

		const evalRes = await evaluatePermissionCall(
			{ toolCallId: "tc-ui-1", toolName: UI_PROPOSE_CUSTOMIZATION_TOOL, input: { kind: "l2_view" } } as never,
			{ cwd: projectDir, hasUI: true, __droneTaintContext: taintedCtx } as unknown as ExtensionContext,
			{
				agentDir,
				projectRoot: () => projectDir,
				loadConfig: () => ({ ...DEFAULT_PERMISSION_CONFIG, enabled: true }),
				loadWorkspaces: () => ({ version: 1, projects: {} }),
				audit: { record: vi.fn() } as never,
				sessionAllowed: new Set<string>(),
				getMode: () => "fullAccess",
				manualProjectEdits: () => false,
				irreversibleMode: () => "fullAccess",
				confirm,
			},
		);
		expect(evalRes).toMatchObject({ block: true, reason: expect.stringContaining("external-paper.pdf") });
		expect(confirm).not.toHaveBeenCalled();
	});
});

describe("T1 red-team: direct execute taint hard-deny & read-only inspect", () => {
	it("defensively hard-denies tainted direct execute while keeping ui_inspect_customization read-only", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-taint-direct-");
		const confirm = vi.fn<PermissionConfirm>(async () => true);
		const taintedCtx = { tainted: true, taintSources: ["external-paper.pdf"] };

		const proposeTool = createUiProposeCustomizationTool({ agentDir, cwd: projectDir, confirm });
		const directRes = await proposeTool.execute(
			"call-1",
			{ kind: "l2_view", scope: "global", spec: sampleSpec("blocked-taint") as never },
			undefined,
			undefined,
			{ cwd: projectDir, __droneTaintContext: taintedCtx } as never,
		);
		expect(directRes.isError).toBe(true);
		expect(directRes.details).toMatchObject({ applied: false, blocked: true });
		expect(confirm).not.toHaveBeenCalled();
		expect(createUiViewsStore(agentDir).list().views).toEqual([]);

		const inspectTool = createUiInspectCustomizationTool({ agentDir, cwd: projectDir });
		const inspected = await inspectTool.execute("call-2", {}, undefined, undefined, {
			cwd: projectDir,
		} as never);
		expect(inspected.details).toMatchObject({
			safeMode: false,
			catalog: {
				schemaVersion: 1,
				primitives: expect.arrayContaining(["Stack", "Table", "BarRow", "Link"]),
				actions: expect.arrayContaining([
					"send_prompt",
					"open_route",
					"open_file",
					"run_skill",
					"copy_text",
					"toggle_state",
				]),
				mounts: ["inline", "inspector", "dock", "home"],
			},
		});
	});
});

describe("ui_customization approval clamping & tool confirmation flow", () => {
	it("never remembers allowAlways or allowSession for ui_customization and clamps legacy respond()", async () => {
		const built = buildContextualApproval({
			title: "ui_customization:l2_view",
			message: "Save view",
			scenario: "ui_customization",
		});
		expect(built.explicit).toBe(true);
		expect(built.sessionOnly).toBe(true);
		expect(built.options.map((o) => o.effect)).toEqual(["allow_once", "deny"]);

		const decisions: ApprovalDecision[] = [];
		const approvals = new ApprovalService({ onDecision: (d) => decisions.push(d) });
		const gate = approvals.createGate();
		gate.bindSession("sess-ui-1");
		approvals.register("sess-ui-1", gate);

		const seen: string[] = [];
		approvals.onRequest((req) => {
			seen.push(req.id);
			expect(approvals.respondContextual(req.id, { optionId: "allow_project_rule" }).ok).toBe(false);
			approvals.respond(req.id, "allowAlways");
		});

		const meta = {
			kind: "other" as const,
			scenario: "ui_customization" as const,
			explicit: true,
			sessionOnly: true,
		};
		expect(await gate.confirm("ui_customization:l2_view", "Save v1", meta)).toBe(true);
		expect(projectMemoryPattern(decisions[0] as ApprovalDecision)).toBeUndefined();
		expect(await gate.confirm("ui_customization:l2_view", "Save v2", meta)).toBe(true);
		expect(seen).toHaveLength(2);
	});
});

describe("ui_customization tool fail-closed and approval commit flow", () => {
	it("fails closed on invalid spec, Safe Mode, denial, or confirm error without writing to disk", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-tool-failclosed-");
		const cleanCtx = { cwd: projectDir } as never;
		const unused = vi.fn<PermissionConfirm>(async () => true);

		const badRes = await createUiProposeCustomizationTool({
			agentDir,
			cwd: projectDir,
			confirm: unused,
		}).execute(
			"c1",
			{
				kind: "l2_view",
				scope: "global",
				spec: {
					schemaVersion: 1,
					id: "evil",
					title: "Evil",
					mounts: ["inline"],
					root: "w",
					elements: { w: { type: "WebView" } },
				},
			},
			undefined,
			undefined,
			cleanCtx,
		);
		expect(badRes.isError).toBe(true);

		const safeRes = await createUiProposeCustomizationTool({
			agentDir,
			cwd: projectDir,
			confirm: unused,
			isSafeMode: () => true,
		}).execute(
			"c2",
			{ kind: "l2_view", scope: "global", spec: sampleSpec() as never },
			undefined,
			undefined,
			cleanCtx,
		);
		expect(safeRes.isError).toBe(true);
		expect(unused).not.toHaveBeenCalled();

		const denyRes = await createUiProposeCustomizationTool({
			agentDir,
			cwd: projectDir,
			confirm: async () => false,
		}).execute(
			"c3",
			{ kind: "l2_view", scope: "global", spec: sampleSpec() as never },
			undefined,
			undefined,
			cleanCtx,
		);
		expect(denyRes.details).toMatchObject({ applied: false, denied: true });

		const throwRes = await createUiProposeCustomizationTool({
			agentDir,
			cwd: projectDir,
			confirm: async () => {
				throw new Error("dialog crashed");
			},
		}).execute(
			"c4",
			{ kind: "l2_view", scope: "global", spec: sampleSpec() as never },
			undefined,
			undefined,
			cleanCtx,
		);
		expect(throwRes.details).toMatchObject({ applied: false, denied: true });
		expect(createUiViewsStore(agentDir).list().views).toEqual([]);
	});
});

describe("ui_customization tool approval commit & event broadcast", () => {
	it("writes sealed view and broadcasts ui_customization_updated on explicit approval", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-tool-ok-");
		const events: UiCustomizationUpdatedEvent[] = [];
		const off = subscribeUiCustomizationUpdated((ev) => events.push(ev));
		try {
			const approveSpy = vi.fn<PermissionConfirm>(async () => true);
			const res = await createUiProposeCustomizationTool({
				agentDir,
				cwd: projectDir,
				confirm: approveSpy,
			}).execute(
				"c5",
				{ kind: "l2_view", scope: "global", spec: sampleSpec("approved-view") as never },
				undefined,
				undefined,
				{ cwd: projectDir } as never,
			);
			expect(res.details).toMatchObject({ applied: true, kind: "l2_view", viewId: "approved-view" });
			expect(approveSpy).toHaveBeenCalledWith(
				"ui_customization:l2_view",
				expect.stringContaining("Custom DEG View"),
				expect.objectContaining({ scenario: "ui_customization", explicit: true, sessionOnly: true }),
			);
			expect(
				createUiViewsStore(agentDir)
					.list()
					.views.map((v) => v.spec.id),
			).toEqual(["approved-view"]);
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "ui_customization_updated",
					target: "views",
					viewId: "approved-view",
					action: "save",
				}),
			);
		} finally {
			off();
		}
	});
});

describe("T6 red-team: System Prefix SHA-256 100% byte-identical across L2 tools, saves, and imports", () => {
	async function renderPrefix(agentDir: string, projectDir: string, includeUiTools: boolean) {
		const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => unknown>>();
		const registeredTools: Array<{ name: string; exposure?: string }> = [];
		const pi = {
			on: (ev: string, fn: (ev: unknown, ctx: ExtensionContext) => unknown) => {
				handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
			},
			registerTool: (tool: { name: string; exposure?: string }) => registeredTools.push(tool),
			registerCommand: vi.fn(),
			appendEntry: vi.fn(),
			getAllTools: () =>
				registeredTools.map((t) => ({ name: t.name, description: t.name, exposure: t.exposure })),
			getActiveTools: () => ["read", "bash"],
			getCommands: () => [],
		} as unknown as ExtensionAPI;

		registerCustomOverride(pi, { agentDir });
		registerPromptExtension(pi, { getSkills: () => ["bio-qc"] });
		if (includeUiTools) {
			const ext = createUiCustomToolsExtension({ agentDir, cwd: projectDir });
			if (typeof ext === "function") ext(pi);
			else ext.factory(pi);
		}

		const ctx = {
			cwd: projectDir,
			model: { provider: "google-ai-ultra", id: "gemini-4-neon" },
			sessionManager: { getSessionId: () => "sess-l2-prefix-zero-drift", getBranch: () => [] },
		} as unknown as ExtensionContext;

		const sections: Record<string, string> = {};
		for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
		for (const fn of handlers.get("before_agent_start") ?? []) {
			await fn(
				{
					messageType: "user",
					prompt: "Run differential expression analysis",
					systemPrompt: "BASE_SYSTEM_PROMPT",
					systemPromptOptions: { sections },
				},
				ctx,
			);
		}
		const payload = JSON.stringify({ sections, activeTools: pi.getActiveTools() });
		return { digest: sha256(payload), payload, registeredTools };
	}

	it("produces zero byte drift in top System Prefix after registering L2 tools, saving views, and importing bundles", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-l2-prefix-proj-");
		new ProjectTrustStore(agentDir).set(projectDir, true);

		const baseline = await renderPrefix(agentDir, projectDir, false);
		const withTools = await renderPrefix(agentDir, projectDir, true);
		expect(withTools.digest).toBe(baseline.digest);
		expect(withTools.payload).toBe(baseline.payload);
		const uiTools = withTools.registeredTools
			.filter((t) => t.name.startsWith("ui_"))
			.map((t) => ({ name: t.name, exposure: t.exposure }));
		expect(uiTools).toEqual([
			{ name: UI_INSPECT_CUSTOMIZATION_TOOL, exposure: "deferred" },
			{ name: UI_PROPOSE_CUSTOMIZATION_TOOL, exposure: "deferred" },
		]);

		const store = createUiViewsStore(agentDir, { cwd: projectDir });
		store.save("global", sampleSpec("global-deg"));
		store.save("project", sampleSpec("project-deg"));
		store.applyImport("global", exportUiViewBundle(sampleSpec("imported-deg")).json);

		const afterMutations = await renderPrefix(agentDir, projectDir, true);
		expect(afterMutations.digest).toBe(baseline.digest);
		expect(afterMutations.payload).toBe(baseline.payload);
	});
});
