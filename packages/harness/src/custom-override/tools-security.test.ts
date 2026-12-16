import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { mergeWithDefaults } from "@gyoungwe/drone-contracts/permissions";
import { afterEach, expect, it, vi } from "vitest";
import { PermissionAuditLog } from "../permissions/audit.ts";
import { evaluatePermissionCall, type PermissionEvalDeps } from "../permissions/evaluate.ts";
import {
	createHarnessToolsSessionState,
	makeHarnessApplyOverrideTool,
	makeHarnessInspectTool,
	makeHarnessProposeEditTool,
	makeHarnessResetTool,
} from "./tools.ts";

const tempDirs: string[] = [];

function createFixtureDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-harness-redteam-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeCtx(cwd: string, confirmResult?: boolean, hasUI = true): ExtensionToolContext {
	return {
		cwd,
		hasUI,
		ui: hasUI
			? {
					confirm: vi.fn(async () => Boolean(confirmResult)),
					select: vi.fn(async () => (confirmResult ? "Allow once" : "Deny")),
				}
			: undefined,
	} as unknown as ExtensionToolContext;
}

function makeFullAccessDeps(
	agentDir: string,
	projectDir: string,
	confirm?: PermissionEvalDeps["confirm"],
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
		confirm,
	};
}

it("registers all four tools as deferred and enforces propose -> confirm -> apply -> reset", async () => {
	const agentDir = createFixtureDir();
	const projectDir = createFixtureDir();
	const state = createHarnessToolsSessionState();
	const inspect = makeHarnessInspectTool({ agentDir, state });
	const propose = makeHarnessProposeEditTool({ agentDir, state });
	const apply = makeHarnessApplyOverrideTool({ agentDir, state });
	const reset = makeHarnessResetTool({ agentDir, state });

	expect([inspect.exposure, propose.exposure, apply.exposure, reset.exposure]).toEqual([
		"deferred",
		"deferred",
		"deferred",
		"deferred",
	]);

	const proposed = await propose.execute(
		"1",
		{ scope: "global", patch: { deliveryStyle: { language: "zh" } }, summary: "Use Chinese" },
		undefined,
		undefined,
		makeCtx(projectDir, true),
	);
	const proposalHash = (proposed.details as { proposalHash: string }).proposalHash;
	const before = await inspect.execute("2", {}, undefined, undefined, makeCtx(projectDir));
	expect((before.details as { sealStatus: { global: string } }).sealStatus.global).toBe("missing");

	await expect(
		apply.execute("3", { proposalHash }, undefined, undefined, makeCtx(projectDir, false, false)),
	).rejects.toThrow(/fail-closed/u);
	await expect(
		apply.execute("4", { proposalHash }, undefined, undefined, makeCtx(projectDir, false, true)),
	).rejects.toThrow(/fail-closed/u);

	const applied = await apply.execute(
		"5",
		{ proposalHash },
		undefined,
		undefined,
		makeCtx(projectDir, true, true),
	);
	expect((applied.details as { appliesRemaining: number }).appliesRemaining).toBe(2);

	await expect(
		reset.execute(
			"r1",
			{ scope: "global", section: "all" },
			undefined,
			undefined,
			makeCtx(projectDir, false),
		),
	).rejects.toThrow(/fail-closed/u);
	const resetOk = await reset.execute(
		"r2",
		{ scope: "global", section: "all" },
		undefined,
		undefined,
		makeCtx(projectDir, true),
	);
	expect((resetOk.details as { reset: boolean }).reset).toBe(true);
});

it("enforces per-session rate limit of 3 applies", async () => {
	const agentDir = createFixtureDir();
	const projectDir = createFixtureDir();
	const state = createHarnessToolsSessionState();
	const propose = makeHarnessProposeEditTool({ agentDir, state });
	const apply = makeHarnessApplyOverrideTool({ agentDir, state });

	for (const verbosity of ["concise", "detailed", "balanced"] as const) {
		const p = await propose.execute(
			"p",
			{ scope: "global", patch: { deliveryStyle: { verbosity } } },
			undefined,
			undefined,
			makeCtx(projectDir, true),
		);
		await apply.execute(
			"a",
			{ proposalHash: (p.details as { proposalHash: string }).proposalHash },
			undefined,
			undefined,
			makeCtx(projectDir, true),
		);
	}
	const p4 = await propose.execute(
		"p4",
		{ scope: "global", patch: { deliveryStyle: { language: "en" } } },
		undefined,
		undefined,
		makeCtx(projectDir, true),
	);
	await expect(
		apply.execute(
			"a4",
			{ proposalHash: (p4.details as { proposalHash: string }).proposalHash },
			undefined,
			undefined,
			makeCtx(projectDir, true),
		),
	).rejects.toThrow(/Rate limit exceeded/u);
});

it("blocks untrusted project proposals and stale baseline hashes", async () => {
	const agentDir = createFixtureDir();
	const projectDir = createFixtureDir();
	const state = createHarnessToolsSessionState();
	const propose = makeHarnessProposeEditTool({ agentDir, state });
	const apply = makeHarnessApplyOverrideTool({ agentDir, state });

	await expect(
		propose.execute(
			"1",
			{ scope: "project", patch: { deliveryStyle: { language: "en" } } },
			undefined,
			undefined,
			makeCtx(projectDir, true),
		),
	).rejects.toThrow(/PROJECT_UNTRUSTED/u);

	new ProjectTrustStore(agentDir).set(projectDir, true);
	const p1 = await propose.execute(
		"2",
		{ scope: "global", patch: { deliveryStyle: { language: "zh" } } },
		undefined,
		undefined,
		makeCtx(projectDir, true),
	);
	const p2 = await propose.execute(
		"3",
		{ scope: "global", patch: { deliveryStyle: { language: "en" } } },
		undefined,
		undefined,
		makeCtx(projectDir, true),
	);
	await apply.execute(
		"4",
		{ proposalHash: (p1.details as { proposalHash: string }).proposalHash },
		undefined,
		undefined,
		makeCtx(projectDir, true),
	);
	await expect(
		apply.execute(
			"5",
			{ proposalHash: (p2.details as { proposalHash: string }).proposalHash },
			undefined,
			undefined,
			makeCtx(projectDir, true),
		),
	).rejects.toThrow(/Baseline effectiveHash changed/u);
});

it("blocks write/edit/bash targeting protected harness paths, case variants, and symlinks in fullAccess", async () => {
	const agentDir = createFixtureDir();
	const projectDir = createFixtureDir();
	mkdirSync(join(agentDir, "drone", "harness"), { recursive: true });
	const linkPath = join(projectDir, "sneaky-link");
	symlinkSync(join(agentDir, "drone", "harness"), linkPath);

	const deps = makeFullAccessDeps(agentDir, projectDir);
	const ctx = makeCtx(projectDir, true, true);
	const blockedPaths = [
		join(agentDir, "drone", "harness", "override.json"),
		join(agentDir, "drone", "harness", ".seal.json"),
		join(agentDir, "drone", "harness", ".history", "123.json"),
		join(projectDir, ".pi", "drone-harness.json"),
		join(projectDir, ".PI", "DRONE-HARNESS.JSON"),
		join(projectDir, ".pi", "drone-prompts", "rule.md"),
		join(linkPath, "override.json"),
	];

	for (const targetPath of blockedPaths) {
		for (const toolName of ["write", "edit"]) {
			const res = await evaluatePermissionCall(
				{ toolName, input: { path: targetPath } } as unknown as ToolCallEvent,
				ctx,
				deps,
			);
			expect(res?.block).toBe(true);
		}
	}

	for (const command of [
		`touch ${join(agentDir, "drone", "harness", "override.json")}`,
		"ls .pi/drone-harness.json",
		"ls .PI/DRONE-PROMPTS/a.md",
		`ls ${join(linkPath, "override.json")}`,
	]) {
		const res = await evaluatePermissionCall(
			{ toolName: "bash", input: { command } } as unknown as ToolCallEvent,
			ctx,
			deps,
		);
		expect(res?.block).toBe(true);
	}
});

it("forces explicit confirmation for harness_apply_override and harness_reset even in fullAccess", async () => {
	const agentDir = createFixtureDir();
	const projectDir = createFixtureDir();
	const confirmDeny = vi.fn(async () => false);
	const depsDeny = makeFullAccessDeps(agentDir, projectDir, confirmDeny);
	const ctx = makeCtx(projectDir, false, true);

	const blockedApply = await evaluatePermissionCall(
		{
			toolName: "harness_apply_override",
			input: { proposalHash: "a".repeat(64) },
		} as unknown as ToolCallEvent,
		ctx,
		depsDeny,
	);
	expect(blockedApply?.block).toBe(true);
	expect(confirmDeny).toHaveBeenCalledTimes(1);

	const blockedReset = await evaluatePermissionCall(
		{ toolName: "harness_reset", input: { scope: "global", section: "all" } } as unknown as ToolCallEvent,
		ctx,
		depsDeny,
	);
	expect(blockedReset?.block).toBe(true);
	expect(confirmDeny).toHaveBeenCalledTimes(2);
});
