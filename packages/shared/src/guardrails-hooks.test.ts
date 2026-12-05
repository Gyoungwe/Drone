import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const MWG_HOOK = join(REPO_ROOT, ".claude/hooks/modern-web-guidance-hook.mjs");
const ANTI_HOOK = join(REPO_ROOT, ".claude/hooks/anti-reinvent-hook.mjs");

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

function initRepoWithOriginMain(): { repoDir: string; stateDir: string } {
	const repoDir = makeTempDir("drone-guard-repo-");
	const stateDir = makeTempDir("drone-guard-state-");
	git(repoDir, ["init", "-b", "main"]);
	writeFileSync(join(repoDir, "README.md"), "# test\n", "utf8");
	writeFileSync(
		join(repoDir, "package.json"),
		`${JSON.stringify({ name: "tmp-pkg", version: "1.0.0", dependencies: {} }, null, 2)}\n`,
		"utf8",
	);
	git(repoDir, ["add", "."]);
	git(repoDir, ["commit", "-m", "init"]);
	const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
	git(repoDir, ["update-ref", "refs/remotes/origin/main", baseSha]);
	git(repoDir, ["checkout", "-b", "feat/test"]);
	return { repoDir, stateDir };
}

function runHook(
	hookScript: string,
	args: string[],
	opts: { cwd: string; stateDir: string; stdin?: unknown; extraEnv?: Record<string, string> },
) {
	return spawnSync(process.execPath, [hookScript, ...args], {
		cwd: opts.cwd,
		encoding: "utf8",
		input: opts.stdin ? JSON.stringify(opts.stdin) : undefined,
		env: {
			...process.env,
			DRONE_MWG_STATE_DIR: opts.stateDir,
			DRONE_MWG_SKIP_NETWORK: "1",
			DRONE_MWG_SKIP_REPO_CHECKS: "1",
			...opts.extraEnv,
		},
	});
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("modern-web-guidance-hook hardening", () => {
	it("blocks Stop for committed UI files off origin/main until retrieve is recorded", () => {
		const { repoDir, stateDir } = initRepoWithOriginMain();
		const uiRel = "packages/desktop/src/renderer/src/SampleInput.tsx";
		const uiAbs = join(repoDir, uiRel);
		mkdirSync(dirname(uiAbs), { recursive: true });
		writeFileSync(uiAbs, "export const SampleInput = () => <button type='button'>OK</button>;\n", "utf8");
		git(repoDir, ["add", uiRel]);
		git(repoDir, ["commit", "-m", "add ui file without mwg"]);

		const blocked = runHook(MWG_HOOK, ["--engine", "agy", "--event", "Stop"], {
			cwd: repoDir,
			stateDir,
			stdin: { cwd: repoDir, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
		});
		expect(blocked.status).toBe(0);
		const blockedJson = JSON.parse(blocked.stdout) as { decision: string; reason?: string };
		expect(blockedJson.decision).toBe("continue");
		expect(blockedJson.reason).toContain("SampleInput.tsx");

		const rec = runHook(MWG_HOOK, ["--record", "ime-safe-enter-submit", "--cwd", repoDir], {
			cwd: repoDir,
			stateDir,
		});
		expect(rec.status).toBe(0);

		writeFileSync(uiAbs, "export const SampleInput = () => <button type='button'>Done</button>;\n", "utf8");
		git(repoDir, ["add", uiRel]);
		git(repoDir, ["commit", "-m", "follow-up commit preserves receipt"]);

		const passed = runHook(MWG_HOOK, ["--engine", "agy", "--event", "Stop"], {
			cwd: repoDir,
			stateDir,
			stdin: { cwd: repoDir, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
		});
		expect(passed.status).toBe(0);
		expect(JSON.parse(passed.stdout)).toEqual({ decision: "" });
	});

	it("catches legacy-scan bugs on Stop even after retrieve is recorded", () => {
		const { repoDir, stateDir } = initRepoWithOriginMain();
		const uiRel = "packages/desktop/src/renderer/src/SampleInput.tsx";
		const uiAbs = join(repoDir, uiRel);
		mkdirSync(dirname(uiAbs), { recursive: true });
		writeFileSync(
			uiAbs,
			'export const SampleInput = ({ send }: { send: () => void }) => <textarea onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} />;\n',
			"utf8",
		);
		const rec = runHook(MWG_HOOK, ["--record", "ime-safe-enter-submit", "--cwd", repoDir], {
			cwd: repoDir,
			stateDir,
		});
		expect(rec.status).toBe(0);

		const legacyBlocked = runHook(MWG_HOOK, ["--engine", "agy", "--event", "Stop"], {
			cwd: repoDir,
			stateDir,
			stdin: { cwd: repoDir, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
		});
		expect(legacyBlocked.status).toBe(0);
		const legacyJson = JSON.parse(legacyBlocked.stdout) as { decision: string; reason?: string };
		expect(legacyJson.decision).toBe("continue");
		expect(legacyJson.reason).toContain("ime-safe-enter-submit");
	});
});

describe("anti-reinvent-hook PreToolUse dep gate", () => {
	it("blocks adding e18e-replaceable packages to package.json and allows after --ack-dep", () => {
		const { repoDir, stateDir } = initRepoWithOriginMain();
		const pkgPath = join(repoDir, "package.json");
		const proposed = JSON.stringify(
			{ name: "tmp-pkg", version: "1.0.0", dependencies: { "is-odd": "^3.0.1", "node-fetch": "^3.3.0" } },
			null,
			2,
		);

		const denied = runHook(ANTI_HOOK, ["--engine", "agy", "--event", "PreToolUse"], {
			cwd: repoDir,
			stateDir,
			stdin: {
				cwd: repoDir,
				hookEventName: "PreToolUse",
				toolCall: { args: { Path: pkgPath, Content: proposed } },
			},
		});
		expect(denied.status).toBe(0);
		const deniedJson = JSON.parse(denied.stdout) as { decision: string; reason?: string };
		expect(deniedJson.decision).toBe("deny");
		expect(deniedJson.reason).toContain("is-odd");
		expect(deniedJson.reason).toContain("node-fetch");

		runHook(ANTI_HOOK, ["--ack-dep", "is-odd:test-reason", "--cwd", repoDir], { cwd: repoDir, stateDir });
		runHook(ANTI_HOOK, ["--ack-dep", "node-fetch:test-reason", "--cwd", repoDir], { cwd: repoDir, stateDir });

		const allowed = runHook(ANTI_HOOK, ["--engine", "agy", "--event", "PreToolUse"], {
			cwd: repoDir,
			stateDir,
			stdin: {
				cwd: repoDir,
				hookEventName: "PreToolUse",
				toolCall: { args: { Path: pkgPath, Content: proposed } },
			},
		});
		expect(allowed.status).toBe(0);
		expect(JSON.parse(allowed.stdout)).toEqual({ decision: "allow" });
	});
});

describe("anti-reinvent-hook Stop oxlint and jscpd gates", () => {
	it("blocks when oxlint catches a reinvented built-in pattern", () => {
		const { repoDir, stateDir } = initRepoWithOriginMain();
		const srcRel = "src/clock.ts";
		mkdirSync(join(repoDir, "src"), { recursive: true });
		writeFileSync(
			join(repoDir, srcRel),
			"export const nowMs = (): number => new Date().getTime();\n",
			"utf8",
		);

		const res = runHook(ANTI_HOOK, ["--engine", "agy", "--event", "Stop"], {
			cwd: repoDir,
			stateDir,
			stdin: { cwd: repoDir, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
		});
		expect(res.status).toBe(0);
		const parsed = JSON.parse(res.stdout) as { decision: string; reason?: string };
		expect(parsed.decision).toBe("continue");
		expect(parsed.reason).toContain("prefer-date-now");
	});

	it("blocks when jscpd catches a duplicated 25-line function across 2 files and leaves no report files", () => {
		const { repoDir, stateDir } = initRepoWithOriginMain();
		mkdirSync(join(repoDir, "src"), { recursive: true });
		const body = Array.from(
			{ length: 24 },
			(_, i) => `  const v${i} = input.items.filter((x) => x.id > ${i}).map((x) => x.value * ${i + 1});`,
		).join("\n");
		const duplicated = `export function calc(input: { items: Array<{ id: number; value: number }> }) {\n${body}\n  return input.items.length;\n}\n`;
		writeFileSync(join(repoDir, "src/dup-a.ts"), duplicated, "utf8");
		writeFileSync(join(repoDir, "src/dup-b.ts"), duplicated, "utf8");

		const blocked = runHook(ANTI_HOOK, ["--engine", "agy", "--event", "Stop"], {
			cwd: repoDir,
			stateDir,
			stdin: { cwd: repoDir, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
		});
		expect(blocked.status).toBe(0);
		const blockedJson = JSON.parse(blocked.stdout) as { decision: string; reason?: string };
		expect(blockedJson.decision).toBe("continue");
		expect(blockedJson.reason).toContain("jscpd");

		const untracked = git(repoDir, ["ls-files", "--others", "--exclude-standard"])
			.split("\n")
			.filter(Boolean);
		expect(untracked.sort()).toEqual(["src/dup-a.ts", "src/dup-b.ts"]);

		runHook(ANTI_HOOK, ["--ack-clone", "intentional-test-dup", "--cwd", repoDir], { cwd: repoDir, stateDir });
		const allowed = runHook(ANTI_HOOK, ["--engine", "agy", "--event", "Stop"], {
			cwd: repoDir,
			stateDir,
			stdin: { cwd: repoDir, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
		});
		expect(allowed.status).toBe(0);
		expect(JSON.parse(allowed.stdout)).toEqual({ decision: "" });
	});
});

describe("anti-reinvent-hook missing binaries", () => {
	it("degrades safely without blocking Stop when oxlint and jscpd binaries are missing", () => {
		const { repoDir, stateDir } = initRepoWithOriginMain();
		const emptyHome = makeTempDir("drone-guard-empty-home-");
		mkdirSync(join(repoDir, "src"), { recursive: true });
		writeFileSync(
			join(repoDir, "src/clean.ts"),
			`${Array.from({ length: 30 }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`,
			"utf8",
		);

		const res = runHook(ANTI_HOOK, ["--engine", "agy", "--event", "Stop"], {
			cwd: repoDir,
			stateDir,
			stdin: { cwd: repoDir, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
			extraEnv: { HOME: emptyHome, PATH: "/usr/bin:/bin" },
		});
		expect(res.status).toBe(0);
		expect(JSON.parse(res.stdout)).toEqual({ decision: "" });
		expect(res.stderr).toContain("oxlint");
		expect(res.stderr).toContain("jscpd");
	});
});
