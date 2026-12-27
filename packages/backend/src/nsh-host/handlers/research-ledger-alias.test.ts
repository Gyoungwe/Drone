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

function makeAliasSecurityFixture() {
	const root = mkdtempSync(join(tmpdir(), "drone-ledger-alias-sec-"));
	tempDirs.push(root);
	const projectDir = join(root, "study-alias");
	const siblingDir = join(root, "study-alias-evil");
	const outsideDir = join(root, "outside-secret");
	mkdirSync(join(projectDir, ".pi", "drone", "inquiry"), { recursive: true });
	mkdirSync(join(projectDir, "exports"), { recursive: true });
	mkdirSync(join(projectDir, "otherDir"), { recursive: true });
	mkdirSync(siblingDir, { recursive: true });
	mkdirSync(outsideDir, { recursive: true });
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
	const readmePath = join(realProjectDir, "README.md");
	const originalReadme = "# Protected README\n";
	writeFileSync(readmePath, originalReadme, "utf8");
	const dirLinkType = process.platform === "win32" ? "junction" : undefined;
	const aliasRoot = join(root, "alias-parent");
	const outsideSubLink = join(root, "outside-sub-link");
	symlinkSync(realProjectDir, aliasRoot, dirLinkType);
	symlinkSync(join(realProjectDir, "otherDir"), join(realProjectDir, "exports-link"), dirLinkType);
	symlinkSync(realProjectDir, join(realProjectDir, "self-link"), dirLinkType);
	symlinkSync(outsideDir, join(realProjectDir, "escape-link"), dirLinkType);
	symlinkSync(join(realProjectDir, "exports"), outsideSubLink, dirLinkType);
	const ctx: NshHostContext = {
		backend: {},
		agentDir: join(realProjectDir, ".agent"),
		defaultCwd: realProjectDir,
		workspaceRoots: new Set([realProjectDir]),
		emitEvent: () => undefined,
	};
	return {
		handlers: createResearchLedgerHandlers(ctx),
		realProjectDir,
		aliasRoot,
		siblingDir,
		outsideSubLink,
		readmePath,
		originalReadme,
	};
}

it("still blocks in-project symlinks, self-links, and escapes when accessed through an ancestor alias", async () => {
	const { handlers, realProjectDir, aliasRoot, readmePath, originalReadme } = makeAliasSecurityFixture();
	let fileSymlinkCreated = true;
	try {
		symlinkSync(readmePath, join(realProjectDir, "exports", "out.zip"));
	} catch (err) {
		if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
			fileSymlinkCreated = false;
		} else {
			throw err;
		}
	}
	if (fileSymlinkCreated) {
		await expect(
			handlers["researchLedger.exportBundle"]?.({
				projectDir: realProjectDir,
				outputPath: join(aliasRoot, "exports", "out.zip"),
				includeScripts: false,
				includeFigures: false,
			}),
		).rejects.toMatchObject({ code: "INVALID_PATH" });
		expect(readFileSync(readmePath, "utf8")).toBe(originalReadme);
	}
	for (const outputPath of [
		join(aliasRoot, "exports-link", "bundle.zip"),
		join(aliasRoot, "self-link", "bundle.zip"),
		join(aliasRoot, "escape-link", "new-sub", "bundle.zip"),
	]) {
		await expect(
			handlers["researchLedger.exportBundle"]?.({
				projectDir: realProjectDir,
				outputPath,
				includeScripts: false,
				includeFigures: false,
			}),
		).rejects.toMatchObject({ code: "INVALID_PATH" });
	}
});

it("rejects prefix collisions, root-equal alias paths, and outside symlinks into project subdirs", async () => {
	const { handlers, realProjectDir, aliasRoot, siblingDir, outsideSubLink } = makeAliasSecurityFixture();
	for (const outputPath of [join(siblingDir, "bundle.zip"), aliasRoot, join(outsideSubLink, "bundle.zip")]) {
		await expect(
			handlers["researchLedger.exportBundle"]?.({
				projectDir: realProjectDir,
				outputPath,
				includeScripts: false,
				includeFigures: false,
			}),
		).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	}
});
