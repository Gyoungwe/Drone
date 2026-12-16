import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { mergeWithDefaults } from "@gyoungwe/drone-contracts/permissions";
import { afterEach, describe, expect, it, vi } from "vitest";
import droneHarnessReadOnly from "../index.readonly.ts";
import { PermissionAuditLog } from "../permissions/audit.ts";
import { evaluatePermissionCall, type PermissionEvalDeps } from "../permissions/evaluate.ts";
import {
	CHILD_SESSION_CONTEXT_PROP,
	consumeHarnessToolInputConfirmed,
	markHarnessToolInputConfirmed,
	READONLY_SESSION_CONTEXT_PROP,
} from "../permissions/harness-config-guard.ts";
import { guardTaintedToolCall, TAINT_CONTEXT_PROP } from "../permissions/taint-guard.ts";
import { configStore } from "./store.ts";
import {
	createHarnessToolsSessionState,
	makeHarnessApplyOverrideTool,
	makeHarnessProposeEditTool,
	makeHarnessResetTool,
} from "./tools.ts";

const tempDirs: string[] = [];

function createFixtureDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-harness-rt-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeCtx(
	cwd: string,
	options: {
		confirm?: () => Promise<boolean>;
		hasUI?: boolean;
		extra?: Record<string, unknown>;
	} = {},
): ExtensionToolContext {
	const hasUI = options.hasUI ?? true;
	const confirmFn = options.confirm ?? (async () => true);
	return {
		cwd,
		hasUI,
		ui: hasUI
			? {
					confirm: vi.fn(confirmFn),
					select: vi.fn(async () => ((await confirmFn()) ? "Allow once" : "Deny")),
				}
			: undefined,
		...(options.extra ?? {}),
	} as unknown as ExtensionToolContext;
}

function makeFullAccessDeps(
	agentDir: string,
	projectDir: string,
	overrides: Partial<PermissionEvalDeps> = {},
): PermissionEvalDeps {
	return {
		agentDir,
		projectRoot: () => projectDir,
		loadConfig: () => mergeWithDefaults({ enabled: true, autoApproveProjectEdits: true }),
		loadWorkspaces: () => ({ version: 1, projects: {} }),
		audit: new PermissionAuditLog(join(agentDir, "audit.jsonl")),
		sessionAllowed: new Set<string>(),
		getMode: () => "fullAccess",
		manualProjectEdits: () => false,
		irreversibleMode: () => "fullAccess",
		...overrides,
	};
}

describe("path self-protection: symlinks, hardlinks, and alternate write tools", () => {
	it("blocks dangling symlinks, chained symlinks, loops, hardlinks, and alternate write tools", async () => {
		const agentDir = createFixtureDir();
		const projectDir = createFixtureDir();
		const deps = makeFullAccessDeps(agentDir, projectDir);
		const ctx = makeCtx(projectDir);

		const danglingFileLink = join(projectDir, "dangling-override.json");
		symlinkSync(join(agentDir, "drone", "harness", "override.json"), danglingFileLink);

		const danglingDirLink = join(projectDir, "dangling-harness-dir");
		symlinkSync(join(agentDir, "drone", "harness"), danglingDirLink);

		mkdirSync(join(projectDir, "sub"), { recursive: true });
		const relDanglingLink = join(projectDir, "sub", "rel-link.json");
		symlinkSync(join("..", ".pi", "drone-harness.json"), relDanglingLink);

		const loopA = join(projectDir, "loop-a");
		const loopB = join(projectDir, "loop-b");
		symlinkSync(loopB, loopA);
		symlinkSync(loopA, loopB);

		const blockedPaths = [danglingFileLink, join(danglingDirLink, "override.json"), relDanglingLink, loopA];
		for (const target of blockedPaths) {
			const res = await evaluatePermissionCall(
				{ toolName: "write", input: { path: target } } as unknown as ToolCallEvent,
				ctx,
				deps,
			);
			expect(res?.block, `Expected write to ${target} to be blocked`).toBe(true);
		}

		// Hardlink to sealed override.json must be blocked by guard AND fail-closed in store.
		const store = configStore(agentDir, projectDir);
		store.save("global", { deliveryStyle: { language: "zh" } }, "seed");
		const hardlinkPath = join(projectDir, "hardlink-override.json");
		linkSync(join(agentDir, "drone", "harness", "override.json"), hardlinkPath);
		const hardlinkRes = await evaluatePermissionCall(
			{ toolName: "edit", input: { path: hardlinkPath } } as unknown as ToolCallEvent,
			ctx,
			deps,
		);
		expect(hardlinkRes?.block).toBe(true);
		expect(store.get().sealStatus.global).toBe("tampered");

		// Alternate write / patch tools.
		const patchRes = await evaluatePermissionCall(
			{
				toolName: "apply_patch",
				input: { patch: "*** Update File: .pi/drone-harness.json\n@@\n-{}\n+{}" },
			} as unknown as ToolCallEvent,
			ctx,
			deps,
		);
		expect(patchRes?.block).toBe(true);
		const renameRes = await evaluatePermissionCall(
			{
				toolName: "rename_file",
				input: { oldPath: "tmp.json", newPath: ".pi/drone-harness.json" },
			} as unknown as ToolCallEvent,
			ctx,
			deps,
		);
		expect(renameRes?.block).toBe(true);
	});
});

describe("path self-protection: bash bypass vectors", () => {
	it("blocks bash quote-splitting, escapes, bare symlinks, cd, env vars, globs, and ancestor deletion", async () => {
		const agentDir = createFixtureDir();
		const projectDir = createFixtureDir();
		const deps = makeFullAccessDeps(agentDir, projectDir);
		const ctx = makeCtx(projectDir);

		const bareLink = join(projectDir, "bare-link");
		symlinkSync(join(agentDir, "drone", "harness", "override.json"), bareLink);

		const blockedCommands = [
			'printf "{}" > .pi/drone-""harness.json',
			'printf "{}" > .pi/drone\\-harness.json',
			"cat > \".pi/drone-\"'harness.json'",
			"cat > bare-link",
			"dd of=bare-link",
			"cd .pi && rm .seal.json",
			"cd .pi && rm -rf .history",
			`cd ${join(agentDir, "drone")} && rm -rf harness`,
			`H=harness; printf "{}" > ${join(agentDir, "drone")}/$H/override.json`,
			'F=drone-harness.json; printf "{}" > .pi/$F',
			'P=.pi; S=.seal.json; rm "$P/$S"',
			"rm .pi/drone-h*.json",
			"rm .pi/.sea*",
			`rm ${join(agentDir, "drone")}/[h]arness/override.json`,
			"rm -rf .pi",
			"mv .pi .pi.bak",
			`rm -rf ${join(agentDir, "drone")}`,
		];

		for (const command of blockedCommands) {
			const res = await evaluatePermissionCall(
				{ toolName: "bash", input: { command } } as unknown as ToolCallEvent,
				ctx,
				deps,
			);
			expect(res?.block, `Expected bash command to be blocked: ${command}`).toBe(true);
		}

		// Normal non-harness commands remain allowed in fullAccess.
		for (const safeCommand of ["git status", "ls .pi", "cat .pi/skills/demo/SKILL.md"]) {
			const res = await evaluatePermissionCall(
				{ toolName: "bash", input: { command: safeCommand } } as unknown as ToolCallEvent,
				ctx,
				deps,
			);
			expect(res, `Expected safe command not to be blocked: ${safeCommand}`).toBeUndefined();
		}
	});
});

describe("tainted, child/subagent, and readonly-bot isolation", () => {
	it("blocks tainted, child, and readonly calls in evaluatePermissionCall and taint-guard", async () => {
		const agentDir = createFixtureDir();
		const projectDir = createFixtureDir();
		const confirmSpy = vi.fn(async () => true);
		const deps = makeFullAccessDeps(agentDir, projectDir, { confirm: confirmSpy });

		const restrictedContexts = [
			makeCtx(projectDir, {
				extra: { [TAINT_CONTEXT_PROP]: { tainted: true, taintSources: ["web"], interactive: true } },
			}),
			makeCtx(projectDir, { extra: { [CHILD_SESSION_CONTEXT_PROP]: true } }),
			makeCtx(projectDir, { extra: { [READONLY_SESSION_CONTEXT_PROP]: true } }),
			makeCtx(projectDir, {
				extra: {
					sessionManager: {
						getSessionFile: () => join(agentDir, "subagent-sessions", "proj", "child.jsonl"),
					},
				},
			}),
		];

		for (const ctx of restrictedContexts) {
			for (const toolName of ["harness_apply_override", "harness_reset"]) {
				const res = await evaluatePermissionCall(
					{ toolName, input: { scope: "global", proposalHash: "a".repeat(64) } } as unknown as ToolCallEvent,
					ctx,
					deps,
				);
				expect(res?.block).toBe(true);
			}
		}
		expect(confirmSpy).not.toHaveBeenCalled();

		const taintDecision = guardTaintedToolCall(
			{ toolName: "harness_apply_override", input: { proposalHash: "a".repeat(64) } },
			{ tainted: true, taintSources: ["untrusted.md"], interactive: true, mode: "fullAccess" },
		);
		expect(taintDecision?.action).toBe("deny");
	});

	it("rejects direct tool calls in restricted sessions and omits harness_* from readonly entry", async () => {
		const agentDir = createFixtureDir();
		const projectDir = createFixtureDir();
		const state = createHarnessToolsSessionState();
		const propose = makeHarnessProposeEditTool({ agentDir, state });
		const apply = makeHarnessApplyOverrideTool({ agentDir, state });
		const reset = makeHarnessResetTool({ agentDir, state });
		const p = await propose.execute(
			"1",
			{ scope: "global", patch: { deliveryStyle: { language: "zh" } } },
			undefined,
			undefined,
			makeCtx(projectDir),
		);
		const hash = (p.details as { proposalHash: string }).proposalHash;

		const restricted = [
			makeCtx(projectDir, { extra: { [TAINT_CONTEXT_PROP]: { tainted: true, interactive: true } } }),
			makeCtx(projectDir, { extra: { [CHILD_SESSION_CONTEXT_PROP]: true } }),
			makeCtx(projectDir, { extra: { [READONLY_SESSION_CONTEXT_PROP]: true } }),
		];
		for (const ctx of restricted) {
			await expect(apply.execute("2", { proposalHash: hash }, undefined, undefined, ctx)).rejects.toThrow(
				/TAINTED_SESSION|RESTRICTED_SESSION/u,
			);
			await expect(reset.execute("3", { scope: "global" }, undefined, undefined, ctx)).rejects.toThrow(
				/TAINTED_SESSION|RESTRICTED_SESSION/u,
			);
		}

		const registeredTools: string[] = [];
		const fakePi = {
			events: { on: vi.fn(), emit: vi.fn(), off: vi.fn() },
			on: vi.fn(),
			registerCommand: vi.fn(),
			registerTool: vi.fn((tool: { name: string }) => registeredTools.push(tool.name)),
		} as unknown as ExtensionAPI;
		droneHarnessReadOnly(fakePi);
		expect(registeredTools.filter((name) => name.startsWith("harness_"))).toEqual([]);
	});
});

describe("TOCTOU, concurrent race, cross-project confusion, and confirmation binding", () => {
	it("blocks cross-project apply, concurrent replay, and post-confirm TOCTOU mutations", async () => {
		const agentDir = createFixtureDir();
		const projectA = createFixtureDir();
		const projectB = createFixtureDir();
		new ProjectTrustStore(agentDir).set(projectA, true);
		new ProjectTrustStore(agentDir).set(projectB, true);

		const state = createHarnessToolsSessionState();
		const propose = makeHarnessProposeEditTool({ agentDir, state });
		const apply = makeHarnessApplyOverrideTool({ agentDir, state });
		const reset = makeHarnessResetTool({ agentDir, state });

		const pA = await propose.execute(
			"pA",
			{ scope: "project", patch: { deliveryStyle: { language: "zh" } } },
			undefined,
			undefined,
			makeCtx(projectA),
		);
		const hashA = (pA.details as { proposalHash: string }).proposalHash;
		await expect(
			apply.execute("aB", { proposalHash: hashA }, undefined, undefined, makeCtx(projectB)),
		).rejects.toThrow(/Project cwd changed/u);

		let releaseConfirm!: () => void;
		const gate = new Promise<boolean>((resolve) => {
			releaseConfirm = () => resolve(true);
		});
		const slowCtx = makeCtx(projectA, { confirm: () => gate });
		const firstCall = apply.execute("r1", { proposalHash: hashA }, undefined, undefined, slowCtx);
		await expect(
			apply.execute("r2", { proposalHash: hashA }, undefined, undefined, makeCtx(projectA)),
		).rejects.toThrow(/concurrent replay rejected/u);
		configStore(agentDir, projectA).save("project", { deliveryStyle: { verbosity: "concise" } }, "external");
		releaseConfirm();
		await expect(firstCall).rejects.toThrow(/Baseline effectiveHash changed/u);

		const revokeCtx = makeCtx(projectA, {
			confirm: async () => {
				new ProjectTrustStore(agentDir).set(projectA, false);
				return true;
			},
		});
		await expect(reset.execute("rst", { scope: "project" }, undefined, undefined, revokeCtx)).rejects.toThrow(
			/PROJECT_UNTRUSTED/u,
		);
	});
});

describe("rate-limit concurrency and confirmation input binding", () => {
	it("blocks parallel >3 rate-limit bypass and invalidates confirmation token on input mutation", async () => {
		const agentDir = createFixtureDir();
		const projectDir = createFixtureDir();
		const freshState = createHarnessToolsSessionState();
		const pTool = makeHarnessProposeEditTool({ agentDir, state: freshState });
		const aTool = makeHarnessApplyOverrideTool({ agentDir, state: freshState });
		const hashes: string[] = [];
		for (const note of ["n1", "n2", "n3", "n4"]) {
			const res = await pTool.execute(
				note,
				{ scope: "global", patch: { deliveryStyle: { customNote: note } } },
				undefined,
				undefined,
				makeCtx(projectDir),
			);
			hashes.push((res.details as { proposalHash: string }).proposalHash);
		}
		let unblock!: () => void;
		const barrier = new Promise<boolean>((resolve) => {
			unblock = () => resolve(true);
		});
		const pendingCtx = makeCtx(projectDir, { confirm: () => barrier });
		const c1 = aTool.execute("c1", { proposalHash: hashes[0] ?? "" }, undefined, undefined, pendingCtx);
		const c2 = aTool.execute("c2", { proposalHash: hashes[1] ?? "" }, undefined, undefined, pendingCtx);
		const c3 = aTool.execute("c3", { proposalHash: hashes[2] ?? "" }, undefined, undefined, pendingCtx);
		await expect(
			aTool.execute("c4", { proposalHash: hashes[3] ?? "" }, undefined, undefined, makeCtx(projectDir)),
		).rejects.toThrow(/Rate limit exceeded/u);
		unblock();
		await Promise.allSettled([c1, c2, c3]);

		const inputObj = { proposalHash: "a".repeat(64) };
		markHarnessToolInputConfirmed(inputObj);
		inputObj.proposalHash = "b".repeat(64);
		expect(consumeHarnessToolInputConfirmed(inputObj)).toBe(false);
	});
});
