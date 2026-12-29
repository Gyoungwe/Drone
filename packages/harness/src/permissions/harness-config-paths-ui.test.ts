import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { mergeWithDefaults } from "@gyoungwe/drone-contracts/permissions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PermissionAuditLog } from "./audit.ts";
import { evaluatePermissionCall, type PermissionEvalDeps } from "./evaluate.ts";

const tempDirs: string[] = [];

function createDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-ui-path-guard-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeCtx(cwd: string): ExtensionToolContext {
	return {
		cwd,
		hasUI: true,
		ui: { confirm: vi.fn(async () => true), select: vi.fn(async () => "Allow once") },
	} as unknown as ExtensionToolContext;
}

function makeFullAccessDeps(agentDir: string, projectDir: string): PermissionEvalDeps {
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
	};
}

describe("UI overrides path write protection (T1-path)", () => {
	it("blocks write, edit, apply_patch, symlink, and hardlink targeting global and project ui-overrides", async () => {
		const agentDir = createDir();
		const projectDir = createDir();
		const deps = makeFullAccessDeps(agentDir, projectDir);
		const ctx = makeCtx(projectDir);

		const globalDir = join(agentDir, "drone", "ui-overrides");
		mkdirSync(globalDir, { recursive: true });
		const globalFile = join(globalDir, "override.json");
		writeFileSync(globalFile, '{"schemaVersion":1}');

		const symGlobal = join(projectDir, "link-ui-override.json");
		symlinkSync(globalFile, symGlobal);
		const hardGlobal = join(projectDir, "hard-ui-override.json");
		linkSync(globalFile, hardGlobal);
		const symProject = join(projectDir, "link-proj-ui.json");
		symlinkSync(join(projectDir, ".pi", "drone-ui.json"), symProject);

		const targets = [
			globalFile,
			join(globalDir, ".seal.json"),
			join(globalDir, ".history", "1700000000000-snap.json"),
			join(projectDir, ".pi", "drone-ui.json"),
			join(projectDir, ".pi", ".drone-ui.seal.json"),
			join(projectDir, ".pi", ".drone-ui.history", "1700000000000-snap.json"),
			symGlobal,
			hardGlobal,
			symProject,
		];

		for (const toolName of ["write", "edit"] as const) {
			for (const target of targets) {
				const res = await evaluatePermissionCall(
					{ toolName, input: { path: target } } as unknown as ToolCallEvent,
					ctx,
					deps,
				);
				expect(res?.block, `Expected ${toolName} to ${target} to be blocked`).toBe(true);
			}
		}

		const patchRes = await evaluatePermissionCall(
			{
				toolName: "apply_patch",
				input: { patch: "*** Update File: .pi/drone-ui.json\n@@\n-{}\n+{}" },
			} as unknown as ToolCallEvent,
			ctx,
			deps,
		);
		expect(patchRes?.block).toBe(true);
	});
});

describe("UI overrides bash write protection (T1-path)", () => {
	it("blocks bash direct writes, quote-splits, globs, and removals targeting ui-overrides", async () => {
		const agentDir = createDir();
		const projectDir = createDir();
		const deps = makeFullAccessDeps(agentDir, projectDir);
		const ctx = makeCtx(projectDir);

		const blockedCommands = [
			`printf '{}' > ${join(agentDir, "drone", "ui-overrides", "override.json")}`,
			`rm -f ${join(agentDir, "drone", "ui-overrides", ".seal.json")}`,
			`cd ${join(agentDir, "drone")} && rm -rf ui-overrides`,
			`rm ${join(agentDir, "drone")}/[u]i-overrides/override.json`,
			'printf "{}" > .pi/drone-ui.json',
			'printf "{}" > .pi/drone-""ui.json',
			"rm -f .pi/.drone-ui.seal.json",
			"cd .pi && rm -rf .drone-ui.history",
			"rm .pi/.drone-ui*",
		];

		for (const command of blockedCommands) {
			const res = await evaluatePermissionCall(
				{ toolName: "bash", input: { command } } as unknown as ToolCallEvent,
				ctx,
				deps,
			);
			expect(res?.block, `Expected bash command to be blocked: ${command}`).toBe(true);
		}
	});
});
