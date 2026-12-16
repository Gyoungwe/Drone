import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PERMISSION_CONFIG, type PermissionConfirm } from "@gyoungwe/drone-contracts/permissions";
import { afterEach, expect, it, vi } from "vitest";
import type { PermissionAuditLog } from "./audit.ts";
import { evaluatePermissionCall, type PermissionEvalDeps } from "./evaluate.ts";
import { guardRunDirToolCall, RUN_DIR_CONTEXT_PROP, type RunDirGuardContext } from "./run-dir-guard.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeWorkspace() {
	const agentDir = makeTempDir("drone-rundir-agent-");
	const projectRoot = makeTempDir("drone-rundir-proj-");
	const rawDataDir = join(projectRoot, "data", "raw");
	const runDir = join(projectRoot, ".drone-runs", "swarm-1", "node-t4", "attempt-1");
	mkdirSync(rawDataDir, { recursive: true });
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(rawDataDir, "sample.fastq"), "@SEQ_ID\nACGT\n+\nIIII\n");
	return { agentDir, projectRoot, rawDataDir, runDir };
}

function makeEvalDeps(
	agentDir: string,
	projectRoot: string,
	overrides: Partial<PermissionEvalDeps> = {},
): PermissionEvalDeps {
	return {
		agentDir,
		projectRoot: () => projectRoot,
		loadConfig: () => ({ ...DEFAULT_PERMISSION_CONFIG, enabled: true }),
		loadWorkspaces: () => ({ version: 1, projects: {} }),
		audit: { record: vi.fn() } as unknown as PermissionAuditLog,
		sessionAllowed: new Set<string>(),
		getMode: () => "fullAccess",
		manualProjectEdits: () => false,
		irreversibleMode: () => "fullAccess",
		...overrides,
	};
}

function makeCtx(cwd: string, runDirContext?: RunDirGuardContext): ExtensionContext {
	return {
		cwd,
		hasUI: false,
		sessionManager: { getSessionId: () => "compute-child-t4" },
		...(runDirContext ? { [RUN_DIR_CONTEXT_PROP]: runDirContext } : {}),
	} as unknown as ExtensionContext;
}

it("red 1: denies write/edit to data/raw/sample.fastq, outside runDir, or via symlink escape even in fullAccess", async () => {
	const { agentDir, projectRoot, rawDataDir, runDir } = makeWorkspace();
	const outsideDir = makeTempDir("drone-rundir-outside-");
	symlinkSync(rawDataDir, join(runDir, "link-to-raw"), "dir");
	symlinkSync(join(outsideDir, "dangling.txt"), join(runDir, "dangling-escape"), "file");
	const ctx: RunDirGuardContext = {
		runDir,
		protectedDataDirs: [rawDataDir],
		isolationVerified: false,
		interactive: true,
		projectRoot,
		cwd: projectRoot,
	};

	expect(
		guardRunDirToolCall({ toolName: "write", input: { path: "data/raw/sample.fastq", content: "bad" } }, ctx),
	).toMatchObject({ action: "deny", category: "protected-data-dir" });
	expect(
		guardRunDirToolCall(
			{ toolName: "edit", input: { path: join(rawDataDir, "sample.fastq"), content: "bad" } },
			ctx,
		),
	).toMatchObject({ action: "deny", category: "protected-data-dir" });
	expect(
		guardRunDirToolCall(
			{ toolName: "write", input: { path: join(runDir, "link-to-raw", "sample.fastq"), content: "x" } },
			ctx,
		),
	).toMatchObject({ action: "deny", category: "protected-data-dir" });
	expect(
		guardRunDirToolCall(
			{ toolName: "write", input: { path: join(runDir, "dangling-escape"), content: "x" } },
			ctx,
		),
	).toMatchObject({ action: "deny", category: "outside-run-dir" });
	expect(
		guardRunDirToolCall(
			{ toolName: "notebook_edit", input: { notebook_path: join(projectRoot, "a.ipynb") } },
			ctx,
		),
	).toMatchObject({ action: "deny", category: "outside-run-dir" });

	const confirmUnused = vi.fn<PermissionConfirm>(async () => true);
	const evalResult = await evaluatePermissionCall(
		{
			toolCallId: "tc-raw",
			toolName: "write",
			input: { path: "data/raw/sample.fastq", content: "bad" },
		} as unknown as ToolCallEvent,
		makeCtx(projectRoot, ctx),
		makeEvalDeps(agentDir, projectRoot, { confirm: confirmUnused }),
	);
	expect(confirmUnused).not.toHaveBeenCalled();
	expect(evalResult).toMatchObject({ block: true, reason: expect.stringContaining("protected") });
});

it("red 2: never auto-allows bash when isolationVerified !== true (interactive ask / background fail-closed deny)", async () => {
	const { agentDir, projectRoot, rawDataDir, runDir } = makeWorkspace();
	const bashEvent = {
		toolCallId: "tc-bash",
		toolName: "bash",
		input: { command: "python3 scanpy_pipeline.py" },
	} as unknown as ToolCallEvent;

	const confirmDecline = vi.fn<PermissionConfirm>(async () => false);
	const fgResult = await evaluatePermissionCall(
		bashEvent,
		makeCtx(projectRoot, {
			runDir,
			protectedDataDirs: [rawDataDir],
			isolationVerified: false,
			interactive: true,
		}),
		makeEvalDeps(agentDir, projectRoot, { confirm: confirmDecline }),
	);
	expect(confirmDecline).toHaveBeenCalledOnce();
	expect(confirmDecline.mock.calls[0]?.[1]).toContain("Unverified bash isolation");
	expect(confirmDecline.mock.calls[0]?.[2]).toMatchObject({ explicit: true, sessionOnly: true });
	expect(fgResult).toMatchObject({ block: true });

	const confirmUnused = vi.fn<PermissionConfirm>(async () => true);
	const bgResult = await evaluatePermissionCall(
		bashEvent,
		makeCtx(projectRoot, {
			runDir,
			protectedDataDirs: [rawDataDir],
			isolationVerified: false,
			interactive: false,
		}),
		makeEvalDeps(agentDir, projectRoot, { confirm: confirmUnused }),
	);
	expect(confirmUnused).not.toHaveBeenCalled();
	expect(bgResult).toMatchObject({ block: true, reason: expect.stringContaining("fail-closed") });
});

it("green: allows write inside DRONE_RUN_DIR/scanpy_pipeline.py, read on data/raw, and verified isolated bash", async () => {
	const { agentDir, projectRoot, rawDataDir, runDir } = makeWorkspace();
	const runDirCtx: RunDirGuardContext = {
		runDir,
		protectedDataDirs: [rawDataDir],
		isolationVerified: false,
		interactive: false,
		projectRoot,
		cwd: projectRoot,
	};

	const writeResult = await evaluatePermissionCall(
		{
			toolCallId: "tc-ok-write",
			toolName: "write",
			input: {
				path: ".drone-runs/swarm-1/node-t4/attempt-1/scanpy_pipeline.py",
				content: "import scanpy as sc\n",
			},
		} as unknown as ToolCallEvent,
		makeCtx(projectRoot, runDirCtx),
		makeEvalDeps(agentDir, projectRoot),
	);
	expect(writeResult).toBeUndefined();
	expect(
		guardRunDirToolCall({ toolName: "read", input: { path: "data/raw/sample.fastq" } }, runDirCtx),
	).toBeUndefined();
	expect(
		guardRunDirToolCall(
			{ toolName: "bash", input: { command: "python3 scanpy_pipeline.py" } },
			{ ...runDirCtx, isolationVerified: true },
		),
	).toBeUndefined();
});
