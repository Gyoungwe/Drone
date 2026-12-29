import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { mergeWithDefaults } from "@gyoungwe/drone-contracts/permissions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PermissionAuditLog } from "./audit.ts";
import { evaluatePermissionCall, type PermissionEvalDeps } from "./evaluate.ts";

const DIR_SYMLINK_TYPE = process.platform === "win32" ? "junction" : "dir";

function trySymlinkFile(target: string, linkPath: string): boolean {
	try {
		symlinkSync(target, linkPath, "file");
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) return false;
		throw error;
	}
}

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
		const globalViewsDir = join(globalDir, "views");
		mkdirSync(globalViewsDir, { recursive: true });
		const globalFile = join(globalDir, "override.json");
		writeFileSync(globalFile, '{"schemaVersion":1}');
		const globalViewsFile = join(globalViewsDir, "views.json");
		writeFileSync(globalViewsFile, '{"schemaVersion":1,"views":[]}');

		const symGlobal = join(projectDir, "link-ui-override.json");
		const hasSymGlobal = trySymlinkFile(globalFile, symGlobal);
		const hardGlobal = join(projectDir, "hard-ui-override.json");
		linkSync(globalFile, hardGlobal);
		const hardViews = join(projectDir, "hard-ui-views.json");
		linkSync(globalViewsFile, hardViews);
		const symProject = join(projectDir, "link-proj-ui.json");
		const hasSymProject = trySymlinkFile(join(projectDir, ".pi", "drone-ui.json"), symProject);

		const targets = [
			globalFile,
			globalViewsFile,
			join(globalViewsDir, ".seal.json"),
			join(globalDir, ".seal.json"),
			join(globalDir, ".history", "1700000000000-snap.json"),
			join(projectDir, ".pi", "drone-ui.json"),
			join(projectDir, ".pi", ".drone-ui.seal.json"),
			join(projectDir, ".pi", ".drone-ui.history", "1700000000000-snap.json"),
			join(projectDir, ".pi", "drone-ui-views.json"),
			join(projectDir, ".pi", ".drone-ui-views.seal.json"),
			join(projectDir, ".pi", ".drone-ui-views.history", "1700000000000-snap.json"),
			hardGlobal,
			hardViews,
			...(hasSymGlobal ? [symGlobal] : []),
			...(hasSymProject ? [symProject] : []),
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
			`printf '{}' > ${join(agentDir, "drone", "ui-overrides", "views", "views.json")}`,
			`rm -f ${join(agentDir, "drone", "ui-overrides", "views", ".seal.json")}`,
			`rm -f ${join(agentDir, "drone", "ui-overrides", ".seal.json")}`,
			`cd ${join(agentDir, "drone")} && rm -rf ui-overrides`,
			`rm ${join(agentDir, "drone")}/[u]i-overrides/override.json`,
			'printf "{}" > .pi/drone-ui.json',
			'printf "{}" > .pi/drone-ui-views.json',
			'printf "{}" > .pi/drone-""ui.json',
			"rm -f .pi/.drone-ui.seal.json",
			"rm -f .pi/.drone-ui-views.seal.json",
			"cd .pi && rm -rf .drone-ui.history",
			"cd .pi && rm -rf .drone-ui-views.history",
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

describe("UI overrides path normalization, prefix boundary, and cd/pushd flag bypasses", () => {
	it("blocks traversal, case, slash, backslash, and parent symlink bypasses without prefix false positives", async () => {
		const agentDir = createDir();
		const projectDir = createDir();
		const deps = makeFullAccessDeps(agentDir, projectDir);
		const ctx = makeCtx(projectDir);

		const globalDir = join(agentDir, "drone", "ui-overrides");
		mkdirSync(globalDir, { recursive: true });
		mkdirSync(join(projectDir, "sub"), { recursive: true });
		const parentLink = join(projectDir, "parent-ui-link");
		symlinkSync(globalDir, parentLink, DIR_SYMLINK_TYPE);
		const danglingTarget = join(agentDir, "drone", "ui-overrides", "views");
		mkdirSync(danglingTarget, { recursive: true });
		const danglingParentLink = join(projectDir, "dangling-ui-dir");
		symlinkSync(danglingTarget, danglingParentLink, DIR_SYMLINK_TYPE);
		rmSync(danglingTarget, { recursive: true, force: true });

		const bypassPaths = [
			"./.pi/drone-ui.json",
			"sub/../.pi/drone-ui.json",
			".pi//drone-ui.json",
			".PI/DRONE-UI.JSON",
			".pi\\sub\\..\\drone-ui.json",
			`${agentDir}/drone//ui-overrides//override.json`,
			`${agentDir}/drone/ui-overrides/`,
			`${agentDir}/drone/UI-OVERRIDES/override.json`,
			`${agentDir}\\drone\\sub\\..\\ui-overrides\\override.json`,
			join(parentLink, "uncreated-subdir", "override.json"),
			join(danglingParentLink, "new-view.json"),
		];
		for (const target of bypassPaths) {
			const res = await evaluatePermissionCall(
				{ toolName: "write", input: { path: target } } as unknown as ToolCallEvent,
				ctx,
				deps,
			);
			expect(res?.block, `Expected write bypass path to be blocked: ${target}`).toBe(true);
		}

		const siblingSafe = join(agentDir, "drone", "ui-overrides-backup", "note.json");
		const siblingRes = await evaluatePermissionCall(
			{ toolName: "write", input: { path: siblingSafe } } as unknown as ToolCallEvent,
			ctx,
			deps,
		);
		expect(siblingRes).toBeUndefined();
	});

	it("blocks bash cd/pushd option flags pointing to symlinked protected dirs", async () => {
		const agentDir = createDir();
		const projectDir = createDir();
		const deps = makeFullAccessDeps(agentDir, projectDir);
		const ctx = makeCtx(projectDir);

		const globalDir = join(agentDir, "drone", "ui-overrides");
		mkdirSync(globalDir, { recursive: true });
		symlinkSync(globalDir, join(projectDir, "parent-ui-link"), DIR_SYMLINK_TYPE);
		symlinkSync(join(agentDir, "drone"), join(projectDir, "drone-root-link"), DIR_SYMLINK_TYPE);

		for (const command of [
			"cd -- parent-ui-link && rm -f *",
			"cd -P parent-ui-link && printf '{}' > override.json",
			"pushd drone-root-link && rm -rf ui-overrides",
		]) {
			const res = await evaluatePermissionCall(
				{ toolName: "bash", input: { command } } as unknown as ToolCallEvent,
				ctx,
				deps,
			);
			expect(res?.block, `Expected bash cd/pushd bypass to be blocked: ${command}`).toBe(true);
		}
	});
});

describe("UI overrides bash subshell, brace group, and command wrapper bypasses", () => {
	it("blocks command substitutions, brace groups, absolute binaries, and shell wrappers", async () => {
		const agentDir = createDir();
		const projectDir = createDir();
		const deps = makeFullAccessDeps(agentDir, projectDir);
		const ctx = makeCtx(projectDir);
		const droneRoot = join(agentDir, "drone");

		const bypassCommands = [
			`$(cd ${droneRoot} && rm -rf ui-overrides)`,
			`{ cd ${droneRoot}; rm -rf ui-overrides; }`,
			`builtin cd ${droneRoot} && rm -rf ui-overrides`,
			"$(rm -rf .pi)",
			"echo $(rm -rf .pi)",
			"{ rm -rf .pi; }",
			"/bin/rm -rf .pi",
			"command rm -rf .pi",
			"env rm -rf .pi",
			`/bin/rm -rf ${droneRoot}`,
			`$(rm -rf ${droneRoot})`,
			"env -i /bin/rm -rf .pi",
			"sudo -u root rm -rf .pi",
			"echo `rm -rf .pi`",
		];

		for (const command of bypassCommands) {
			const res = await evaluatePermissionCall(
				{ toolName: "bash", input: { command } } as unknown as ToolCallEvent,
				ctx,
				deps,
			);
			expect(res?.block, `Expected wrapper/subshell bypass to be blocked: ${command}`).toBe(true);
		}

		const benign = await evaluatePermissionCall(
			{
				toolName: "bash",
				input: { command: "echo $(git status) && { ls -la; }" },
			} as unknown as ToolCallEvent,
			ctx,
			deps,
		);
		expect(benign).toBeUndefined();
	});
});
