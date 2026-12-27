import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ResearchLedgerExportBundleResult,
	ResearchLedgerSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it } from "vitest";
import type { NshHostContext } from "../types";
import { createResearchLedgerHandlers } from "./research-ledger";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("accepts aliased ancestor paths (e.g. macOS /tmp -> /private/tmp) when exporting to a new subpath", async () => {
	const root = mkdtempSync(join(tmpdir(), "drone-ledger-alias-"));
	tempDirs.push(root);
	const projectDir = join(root, "study-alias");
	mkdirSync(join(projectDir, ".pi", "drone", "inquiry"), { recursive: true });
	const realProjectDir = realpathSync.native(projectDir);
	const snapshot: ResearchLedgerSnapshot = {
		schemaVersion: 1,
		projectDir: realProjectDir,
		currentVerdict: "not_tested",
		hypotheses: [],
		findings: [],
		nullChecks: [],
		auditMeta: { createdAt: "2026-12-26T00:00:00Z", updatedAt: "2026-12-26T00:00:00Z" },
	};
	writeFileSync(
		join(realProjectDir, ".pi", "drone", "inquiry", "research-ledger.json"),
		JSON.stringify(snapshot),
		"utf8",
	);
	const aliasRoot = join(root, "alias-parent");
	symlinkSync(realProjectDir, aliasRoot, process.platform === "win32" ? "junction" : undefined);

	const ctx: NshHostContext = {
		backend: {},
		agentDir: join(realProjectDir, ".agent"),
		defaultCwd: realProjectDir,
		workspaceRoots: new Set([realProjectDir]),
		emitEvent: () => undefined,
	};
	const handlers = createResearchLedgerHandlers(ctx);
	const aliasedOutput = join(aliasRoot, "nested-new-dir", "bundle.zip");

	const exported = (await handlers["researchLedger.exportBundle"]?.({
		projectDir: realProjectDir,
		outputPath: aliasedOutput,
		includeScripts: false,
		includeFigures: false,
	})) as ResearchLedgerExportBundleResult;

	expect(exported.zipPath).toBe(join(realProjectDir, "nested-new-dir", "bundle.zip"));
	expect(createHash("sha256").update(readFileSync(exported.zipPath)).digest("hex")).toBe(exported.sha256);
});
