import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { NshHostContext } from "../types";
import { decisionCorpusDir, exportFastBrainCorpus, scanLocalCorpusStats } from "./task-assistance-corpus";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("task-assistance-corpus streaming JSONL", () => {
	it("skips >8 MiB poison lines during stats scan and export without losing valid rows", async () => {
		const root = resolve(makeTempDir("drone-corpus-poison-"));
		const agentDir = resolve(root, "agent");
		const outDir = resolve(root, "out");
		const corpusDir = decisionCorpusDir(agentDir);
		mkdirSync(corpusDir, { recursive: true });
		mkdirSync(outDir, { recursive: true });

		const poison = `{"question":"turnRouting","blob":"${"Z".repeat(9 * 1024 * 1024)}"}`;
		const valid1 = JSON.stringify({ question: "turnRouting", teacher: "ok", outcome: "pass" });
		const valid2 = JSON.stringify({ question: "recallGate", private: true, outcome: "pass" });
		writeFileSync(join(corpusDir, "sample.jsonl"), `${valid1}\n${poison}\n${valid2}\n`, "utf8");

		const stats = await scanLocalCorpusStats(corpusDir);
		expect(stats).toEqual({
			total: 2,
			withTeacher: 1,
			withOutcome: 2,
			byQuestion: { turnRouting: 1, recallGate: 1 },
		});

		const dest = resolve(outDir, "export.jsonl");
		const ctx: NshHostContext = {
			backend: {},
			agentDir,
			defaultCwd: outDir,
			workspaceRoots: new Set([outDir]),
			emitEvent: () => undefined,
		};
		const exported = await exportFastBrainCorpus(ctx, { mode: "clean-open", destPath: dest });
		expect(exported.count).toBe(1);
		expect(exported.path ? resolve(exported.path) : "").toBe(resolve(dest));
		expect(JSON.parse(readFileSync(dest, "utf8").trim())).toEqual({
			question: "turnRouting",
			teacher: "ok",
			outcome: "pass",
		});
	});
});
