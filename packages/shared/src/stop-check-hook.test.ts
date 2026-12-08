import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const STOP_HOOK = join(REPO_ROOT, ".claude/hooks/stop-check.mjs");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();
}

function initGitRepo(): string {
	const repoDir = makeTempDir("drone-stop-repo-");
	git(repoDir, ["init", "-b", "main"]);
	writeFileSync(join(repoDir, "README.md"), "# test\n", "utf8");
	git(repoDir, ["add", "."]);
	git(repoDir, ["commit", "-m", "init"]);
	return repoDir;
}

function runStopHook(engine: "agy" | "claude", cwd: string, stdin: unknown, extraEnv?: NodeJS.ProcessEnv) {
	return spawnSync(process.execPath, [STOP_HOOK, "--engine", engine], {
		cwd,
		encoding: "utf8",
		input: JSON.stringify(stdin),
		env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
	});
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("stop-check dual-engine hook", () => {
	it("allows non-git directories and non-Drone git repos without crashing on both engines", () => {
		const nonGitDir = makeTempDir("drone-stop-nongit-");
		const otherGitRepo = initGitRepo();

		for (const cwd of [nonGitDir, otherGitRepo]) {
			const agyRes = runStopHook("agy", cwd, {
				cwd,
				hookEventName: "Stop",
				terminationReason: "NO_TOOL_CALL",
			});
			expect(agyRes.status).toBe(0);
			expect(JSON.parse(agyRes.stdout)).toEqual({ decision: "" });

			const claudeRes = runStopHook("claude", cwd, { cwd, stop_hook_active: false });
			expect(claudeRes.status).toBe(0);
		}

		// Even with CLAUDE_PROJECT_DIR pointing to the Drone repo, an explicit unrelated non-git cwd must allow immediately.
		const envWithProjectDir = { CLAUDE_PROJECT_DIR: REPO_ROOT };
		const agyWithEnv = runStopHook(
			"agy",
			nonGitDir,
			{ cwd: nonGitDir, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
			envWithProjectDir,
		);
		expect(agyWithEnv.status).toBe(0);
		expect(JSON.parse(agyWithEnv.stdout)).toEqual({ decision: "" });

		const claudeWithEnv = runStopHook(
			"claude",
			nonGitDir,
			{ cwd: nonGitDir, stop_hook_active: false },
			envWithProjectDir,
		);
		expect(claudeWithEnv.status).toBe(0);
	});

	it("still blocks bloat gate failures inside a Drone repo on both engines", () => {
		const repoDir = initGitRepo();
		mkdirSync(join(repoDir, "scripts"), { recursive: true });
		mkdirSync(join(repoDir, "docs"), { recursive: true });
		writeFileSync(
			join(repoDir, "scripts/check-bloat.mjs"),
			'import { statSync, existsSync } from "node:fs";\nif (existsSync("docs/huge.md") && statSync("docs/huge.md").size > 12288) { console.error("[文档膨胀] docs/huge.md 超过 12 KiB"); process.exit(1); }\n',
			"utf8",
		);
		writeFileSync(join(repoDir, "scripts/check-structure.mjs"), "process.exit(0);\n", "utf8");
		git(repoDir, ["add", "scripts"]);
		git(repoDir, ["commit", "-m", "add gate scripts"]);

		writeFileSync(join(repoDir, "docs/huge.md"), "x".repeat(13000), "utf8");

		const agyBlocked = runStopHook("agy", repoDir, {
			cwd: repoDir,
			hookEventName: "Stop",
			terminationReason: "NO_TOOL_CALL",
		});
		expect(agyBlocked.status).toBe(0);
		const agyJson = JSON.parse(agyBlocked.stdout) as { decision: string; reason?: string };
		expect(agyJson.decision).toBe("continue");
		expect(agyJson.reason).toContain("Stop check failed");
		expect(agyJson.reason).toContain("docs/huge.md");

		const claudeBlocked = runStopHook("claude", repoDir, { cwd: repoDir, stop_hook_active: false });
		expect(claudeBlocked.status).toBe(2);
		expect(claudeBlocked.stderr).toContain("Stop check failed");

		rmSync(join(repoDir, "docs/huge.md"));
		const agyClean = runStopHook("agy", repoDir, {
			cwd: repoDir,
			hookEventName: "Stop",
			terminationReason: "NO_TOOL_CALL",
		});
		expect(agyClean.status).toBe(0);
		expect(JSON.parse(agyClean.stdout)).toEqual({ decision: "" });
	});
});
