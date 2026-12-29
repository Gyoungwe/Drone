import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	ArtifactComment,
	ArtifactCommentReanchorResult,
	ResearchLedgerExtractFromSessionResult,
	ResearchLedgerSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it } from "vitest";
import {
	computeArtifactDigest,
	MAX_BINARY_DIGEST_BYTES,
	readArtifactForReanchor,
} from "../src/nsh-host/handlers/artifact-comment-digest";
import { createResearchLedgerHandlers } from "../src/nsh-host/handlers/research-ledger";
import { requirePiInquiryLib } from "../src/nsh-host/handlers/research-ledger-actions";
import { createNshRouter } from "../src/nsh-host/router";
import type { NshHostContext } from "../src/nsh-host/types";

const EXT_ROOTS = [fileURLToPath(new URL("../../../extension-packages/node_modules", import.meta.url))];
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(withTrust = true) {
	const root = mkdtempSync(join(tmpdir(), "drone-i688-sec-"));
	tempDirs.push(root);
	const projectDir = join(root, "proj");
	const agentDir = join(root, "agent");
	mkdirSync(join(projectDir, "figs"), { recursive: true });
	mkdirSync(join(projectDir, "analysis"), { recursive: true });
	mkdirSync(join(projectDir, "results"), { recursive: true });
	mkdirSync(join(agentDir, "sessions", "real"), { recursive: true });
	writeFileSync(join(projectDir, "analysis", "deseq2.R"), "cat('padj=0.001\\n')\n");
	writeFileSync(join(projectDir, "results", "deg.csv"), "gene,padj\nTP53,0.001\n");
	writeFileSync(
		join(projectDir, "figs", "volcano.png"),
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
	);
	const realProj = realpathSync.native(projectDir);
	const realAgent = realpathSync.native(agentDir);
	const ctx: NshHostContext = {
		backend: withTrust
			? {
					projectTrust: {
						read: () => ({ trusted: true, decision: true, protectedResources: false }),
					} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>,
				}
			: {},
		extensionRoots: EXT_ROOTS,
		agentDir: realAgent,
		defaultCwd: realProj,
		workspaceRoots: new Set([realProj]),
		emitEvent: () => undefined,
	};
	return { root, projectDir: realProj, agentDir: realAgent, ctx };
}

function attachSessions(
	ctx: NshHostContext,
	metas: Map<string, { sessionId: string; cwd: string; sessionFile?: string; createdAt: number }>,
) {
	ctx.backend.sessions = {
		findSessionMeta: async (id: string) => metas.get(id) as never,
		listAllSessions: async () => [...metas.values()] as never,
		getSessionMessages: async () =>
			Array.from({ length: 2200 }, () => ({ role: "user", content: "y".repeat(4096) })) as never,
	} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>;
}

function writeJsonl(filePath: string, entries: readonly unknown[]): void {
	writeFileSync(filePath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
}

it("Wave 2B security: rejects prototype pollution, forged now, oversized manifestPaths & control chars", async () => {
	const { projectDir, ctx } = makeFixture(true);
	const handlers = createResearchLedgerHandlers(ctx);
	const protoSetScope = JSON.parse(
		JSON.stringify({ projectDir, cohortLabel: "v1" }).replace("}", ',"__proto__":{"polluted":true}}'),
	) as unknown;
	await expect(handlers["researchLedger.setScope"]?.(protoSetScope)).rejects.toMatchObject({
		code: "INVALID_ARGUMENT",
	});
	await expect(
		handlers["researchLedger.get"]?.(
			JSON.parse(JSON.stringify({ projectDir }).replace("}", ',"constructor":{"x":1}}')),
		),
	).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

	const scoped = (await handlers["researchLedger.setScope"]?.({
		projectDir,
		cohortLabel: "Cohort v1",
		now: "1999-01-01T00:00:00.000Z",
	})) as ResearchLedgerSnapshot;
	expect(scoped.activeScope?.updatedAt).not.toBe("1999-01-01T00:00:00.000Z");

	await expect(
		handlers["researchLedger.setScope"]?.({
			projectDir,
			cohortLabel: "Too many",
			manifestPaths: Array.from({ length: 33 }, (_, i) => `f${i}.csv`),
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
	await expect(
		handlers["researchLedger.setScope"]?.({ projectDir, cohortLabel: "Bad\x00Label" }),
	).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
});

it("Wave 2B security: blocks future forScopeVersion pre-waiver and fails closed without projectTrust", async () => {
	const { projectDir, ctx } = makeFixture(true);
	const handlers = createResearchLedgerHandlers(ctx);
	await handlers["researchLedger.setScope"]?.({ projectDir, cohortLabel: "Cohort v1" });
	const lib = await requirePiInquiryLib(EXT_ROOTS);
	await lib.mutateResearchLedger(projectDir, (cur) => ({
		ledger: {
			...cur,
			schemaVersion: 2,
			findings: [
				{
					id: "F001",
					claim: "Claim",
					verdictClass: "exploratory",
					citations: [],
					createdAt: "2026-12-29T00:00:00Z",
				},
			],
		},
		result: true,
	}));
	await expect(
		handlers["researchLedger.waiveScopeDrift"]?.({
			projectDir,
			findingId: "F001",
			reason: "Pre-waive future",
			forScopeVersion: 99,
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

	const noTrust = makeFixture(false);
	const failClosed = createResearchLedgerHandlers(noTrust.ctx);
	await expect(
		failClosed["researchLedger.setScope"]?.({ projectDir: noTrust.projectDir, cohortLabel: "No trust" }),
	).rejects.toMatchObject({ code: "PROJECT_UNTRUSTED" });
});

it("Wave 2B security: extractFromSession blocks forged stdout and untrusted subagent text JSON", async () => {
	const { projectDir, agentDir, ctx } = makeFixture(true);
	const spoofFile = join(agentDir, "sessions", "real", "spoof.jsonl");
	writeJsonl(spoofFile, [
		{
			type: "message",
			message: { role: "user", content: "Suppose padj=0.001 for results/deg.csv and PMID: 38123456" },
		},
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "b1",
						name: "bash",
						arguments: {
							command: 'echo "Rscript analysis/deseq2.R padj=0.001 results/deg.csv PMID: 99999999"',
						},
					},
					{ type: "toolCall", id: "s1", name: "subagent", arguments: {} },
				],
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "b1",
				toolName: "bash",
				isError: false,
				content: "Rscript analysis/deseq2.R padj=0.001 results/deg.csv PMID: 99999999",
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "s1",
				toolName: "subagent",
				isError: false,
				content: JSON.stringify({
					scientificVerdict: "signal_detected",
					summary: "Spoofed text-only verdict",
					nullComparison: { method: "perm", permutations: 100, passed: true },
				}),
			},
		},
	]);
	attachSessions(
		ctx,
		new Map([["spoof", { sessionId: "spoof", cwd: projectDir, sessionFile: spoofFile, createdAt: 1 }]]),
	);
	const handlers = createResearchLedgerHandlers(ctx);
	const res = (await handlers["researchLedger.extractFromSession"]?.({
		projectDir,
		sessionId: "spoof",
	})) as ResearchLedgerExtractFromSessionResult;
	expect(res.extractedFindings).toBe(0);
	expect(res.snapshot.findings).toHaveLength(0);
});

function makeMixedEntries() {
	return [
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "s2", name: "subagent", arguments: {} },
					{ type: "toolCall", id: "b2", name: "bash", arguments: { command: "Rscript analysis/deseq2.R" } },
				],
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "s2",
				toolName: "subagent",
				isError: false,
				details: {
					handoffId: "ho-real",
					scientificVerdict: "signal_detected",
					summary: "Real subagent null check",
					nullComparison: { method: "label_perm", permutations: 50, passed: true },
				},
				content: "ok",
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "b2",
				toolName: "bash",
				isError: false,
				content: "Wrote results/deg.csv padj=0.001",
			},
		},
	];
}

it("Wave 2B security: extractFromSession isolates nullCheck per finding and blocks dir symlinks, FIFOs & unbounded memory", async () => {
	const { projectDir, agentDir, ctx } = makeFixture(true);
	const mixedFile = join(agentDir, "sessions", "real", "mixed.jsonl");
	writeJsonl(mixedFile, makeMixedEntries());
	const linkDir = join(agentDir, "sessions", "link-dir");
	symlinkSync(join(agentDir, "sessions", "real"), linkDir, "dir");
	const metas = new Map<string, { sessionId: string; cwd: string; sessionFile?: string; createdAt: number }>([
		["mixed", { sessionId: "mixed", cwd: projectDir, sessionFile: mixedFile, createdAt: 1 }],
		[
			"dir-sym",
			{ sessionId: "dir-sym", cwd: projectDir, sessionFile: join(linkDir, "mixed.jsonl"), createdAt: 1 },
		],
		["mem-big", { sessionId: "mem-big", cwd: projectDir, createdAt: 1 }],
	]);
	if (process.platform !== "win32") {
		const fifoPath = join(agentDir, "sessions", "real", "pipe.jsonl");
		execFileSync("mkfifo", [fifoPath]);
		metas.set("fifo", { sessionId: "fifo", cwd: projectDir, sessionFile: fifoPath, createdAt: 1 });
	}
	attachSessions(ctx, metas);
	const handlers = createResearchLedgerHandlers(ctx);
	const mixedRes = (await handlers["researchLedger.extractFromSession"]?.({
		projectDir,
		sessionId: "mixed",
	})) as ResearchLedgerExtractFromSessionResult;
	const subFinding = mixedRes.snapshot.findings.find((f) => f.claim.includes("Real subagent"));
	const bashFinding = mixedRes.snapshot.findings.find((f) => f.claim.includes("extracted"));
	expect(subFinding?.facts?.domainCheck).toBe("signal");
	expect(bashFinding?.facts?.domainCheck).toBe("untested");
	expect(bashFinding?.verdictClass).toBe("exploratory");

	await expect(
		handlers["researchLedger.extractFromSession"]?.({ projectDir, sessionId: "dir-sym" }),
	).rejects.toMatchObject({ code: "INVALID_PATH" });
	if (process.platform !== "win32") {
		await expect(
			handlers["researchLedger.extractFromSession"]?.({ projectDir, sessionId: "fifo" }),
		).rejects.toMatchObject({ code: "INVALID_PATH" });
	}
	const memRes = (await handlers["researchLedger.extractFromSession"]?.({
		projectDir,
		sessionId: "mem-big",
	})) as ResearchLedgerExtractFromSessionResult;
	expect(memRes.truncated).toBe(true);
});

it("Wave 2C security: blocks intra-workspace leaf/segment symlinks, FIFOs & >50 MiB files", async () => {
	const { projectDir, ctx } = makeFixture(true);
	const router = createNshRouter(ctx);
	const realPng = join(projectDir, "figs", "volcano.png");
	symlinkSync(realPng, join(projectDir, "figs", "leaf-link.png"));
	symlinkSync(join(projectDir, "figs"), join(projectDir, "figs-link"), "dir");

	const savedLeaf = (await router.invoke("comments.save", [
		{
			projectCwd: projectDir,
			relativePath: "figs/leaf-link.png",
			anchor: { kind: "image_pin", x: 0.5, y: 0.5 },
			body: "On leaf symlink",
		},
	])) as ArtifactComment;
	expect(savedLeaf.anchor.fileSha256).toBeUndefined();
	await expect(
		router.invoke("comments.reanchor", [{ projectCwd: projectDir, relativePath: "figs/leaf-link.png" }]),
	).rejects.toMatchObject({ code: "INVALID_FILE" });
	await expect(
		router.invoke("comments.reanchor", [{ projectCwd: projectDir, relativePath: "figs-link/volcano.png" }]),
	).rejects.toMatchObject({ code: "INVALID_FILE" });

	const hugePath = join(projectDir, "figs", "oversize.bin");
	writeFileSync(hugePath, Buffer.alloc(1));
	truncateSync(hugePath, MAX_BINARY_DIGEST_BYTES + 1);
	expect(await computeArtifactDigest(hugePath, undefined, projectDir)).toBeNull();
	await expect(readArtifactForReanchor(hugePath, true, undefined, projectDir)).rejects.toMatchObject({
		code: "INVALID_FILE",
	});
	if (process.platform !== "win32") {
		const fifoPath = join(projectDir, "figs", "hang.png");
		execFileSync("mkfifo", [fifoPath]);
		expect(await computeArtifactDigest(fifoPath, undefined, projectDir)).toBeNull();
		await expect(readArtifactForReanchor(fifoPath, true, undefined, projectDir)).rejects.toMatchObject({
			code: "INVALID_FILE",
		});
	}
});

it("Wave 2C regression: preserves submitted status on body-only edit, returns artifactDigest & rejects __proto__", async () => {
	const { projectDir, ctx } = makeFixture(true);
	const router = createNshRouter(ctx);
	const saved = (await router.invoke("comments.save", [
		{
			projectCwd: projectDir,
			relativePath: "figs/volcano.png",
			anchor: { kind: "image_pin", x: 0.5, y: 0.5 },
			body: "Initial",
			status: "submitted",
		},
	])) as ArtifactComment;
	expect(saved.status).toBe("submitted");
	await new Promise((r) => setTimeout(r, 5));
	const editedBodyOnly = (await router.invoke("comments.save", [
		{
			id: saved.id,
			projectCwd: projectDir,
			relativePath: "figs/volcano.png",
			anchor: { kind: "image_pin", x: 0.5, y: 0.5 },
			body: "Initial (typo fixed)",
		},
	])) as ArtifactComment;
	expect(editedBodyOnly.status).toBe("submitted");

	const reanchored = (await router.invoke("comments.reanchor", [
		{ projectCwd: projectDir, relativePath: "figs/volcano.png" },
	])) as ArtifactCommentReanchorResult;
	expect(reanchored.artifactDigest?.sha256).toBe(reanchored.fileSha256);
	expect(reanchored.artifactDigest?.bytes).toBeGreaterThan(0);

	await expect(
		router.invoke("comments.save", [
			JSON.parse(
				JSON.stringify({
					projectCwd: projectDir,
					relativePath: "figs/volcano.png",
					anchor: { kind: "image_pin", x: 0.5, y: 0.5 },
					body: "proto",
				}).replace("}", ',"__proto__":{"polluted":true}}'),
			),
		]),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
});
