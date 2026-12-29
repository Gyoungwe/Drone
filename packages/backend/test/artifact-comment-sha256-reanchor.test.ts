import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import {
	computeArtifactDigest,
	MAX_BINARY_DIGEST_BYTES,
	readArtifactForReanchor,
} from "../src/nsh-host/handlers/artifact-comment-digest";
import { reanchorComments } from "../src/nsh-host/handlers/artifact-comment-reanchor";
import { artifactCommentFilePath } from "../src/nsh-host/handlers/artifact-comments";
import { createNshRouter } from "../src/nsh-host/router";
import type { ArtifactComment, NshHostContext } from "../src/nsh-host/types";

const tempDirs: string[] = [];

async function makeTempEnv() {
	const root = await mkdtemp(join(tmpdir(), "drone-i622-sha256-"));
	tempDirs.push(root);
	const workspace = join(root, "project");
	const agentDir = join(root, "agent");
	await Promise.all([workspace, agentDir].map((dir) => mkdir(dir, { recursive: true })));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: workspace,
		workspaceRoots: new Set([workspace]),
		emitEvent: () => undefined,
	};
	return { root, workspace, agentDir, ctx };
}

function makePngWithPadding(width: number, height: number, minBytes: number, fillByte: number): Buffer {
	const stride = 4 * 3;
	const raw = Buffer.alloc(4 * (stride + 1), fillByte);
	for (let y = 0; y < 4; y += 1) raw[y * (stride + 1)] = 0;
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crcTable[n] = c >>> 0;
	}
	const crc = (buf: Buffer) => {
		let c = 0xffffffff;
		for (let i = 0; i < buf.length; i += 1) c = (crcTable[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (type: string, data: Buffer) => {
		const t = Buffer.from(type, "ascii");
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length, 0);
		const cb = Buffer.alloc(4);
		cb.writeUInt32BE(crc(Buffer.concat([t, data])), 0);
		return Buffer.concat([len, t, data, cb]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const padLen = Math.max(0, minBytes);
	const padData = Buffer.alloc(padLen, fillByte);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		...(padLen > 0 ? [chunk("tEXt", padData)] : []),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

const sha256Buf = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function setupLargePngFixture() {
	const env = await makeTempEnv();
	const router = createNshRouter(env.ctx);
	const figPath = join(env.workspace, "fig1.png");
	const targetBytes = Math.round(3.5 * 1024 * 1024);
	const pngV1 = makePngWithPadding(1600, 1200, targetBytes, 0x41);
	const pngV2 = makePngWithPadding(2400, 1800, targetBytes + 4096, 0x42);
	expect(pngV1.length).toBeGreaterThanOrEqual(targetBytes);
	await writeFile(figPath, pngV1);
	const saved = (await router.invoke("comments.save", [
		{
			projectCwd: env.workspace,
			relativePath: "fig1.png",
			anchor: { kind: "image_region", x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
			body: "Check cluster A boundary.",
		},
	])) as ArtifactComment;
	return {
		...env,
		router,
		figPath,
		pngV1,
		pngV2,
		shaV1: sha256Buf(pngV1),
		shaV2: sha256Buf(pngV2),
		saved,
	};
}

it("T6: 3.5 MiB PNG streaming SHA-256 + dims, overwrite -> outdated (preserves original hash + persists), rollback -> draft", async () => {
	const { workspace, router, figPath, pngV1, pngV2, shaV1, shaV2, saved } = await setupLargePngFixture();
	expect(saved.status).toBe("draft");
	expect(saved.anchor.fileSha256).toBe(shaV1);
	expect(saved.anchor.imageWidth).toBe(1600);
	expect(saved.anchor.imageHeight).toBe(1200);
	expect(saved.anchor.artifactDigest).toMatchObject({
		sha256: shaV1,
		bytes: pngV1.length,
		imageWidth: 1600,
		imageHeight: 1200,
	});

	await writeFile(figPath, pngV2);
	const afterOverwrite = (await router.invoke("comments.list", [
		{ projectCwd: workspace, relativePath: "fig1.png" },
	])) as ArtifactComment[];
	expect(afterOverwrite).toHaveLength(1);
	expect(afterOverwrite[0]).toMatchObject({
		id: saved.id,
		status: "outdated",
		outdatedReason: "artifact_digest_changed",
		outdatedDetectedSha256: shaV2,
	});
	expect(afterOverwrite[0]?.anchor.fileSha256).toBe(shaV1);
	expect(afterOverwrite[0]?.anchor.artifactDigest?.sha256).toBe(shaV1);
	expect(afterOverwrite[0]?.anchor.imageWidth).toBe(1600);

	const persisted = (await router.invoke("comments.list", [
		{ projectCwd: workspace, relativePath: "fig1.png", reanchor: false },
	])) as ArtifactComment[];
	expect(persisted[0]?.status).toBe("outdated");
	expect(persisted[0]?.outdatedReason).toBe("artifact_digest_changed");
	expect(persisted[0]?.outdatedDetectedSha256).toBe(shaV2);

	await writeFile(figPath, pngV1);
	const afterRollback = (await router.invoke("comments.list", [
		{ projectCwd: workspace, relativePath: "fig1.png" },
	])) as ArtifactComment[];
	expect(afterRollback[0]?.status).toBe("draft");
	expect(afterRollback[0]?.outdatedReason).toBeUndefined();
	expect(afterRollback[0]?.outdatedDetectedSha256).toBeUndefined();
});

it("T6: re-anchoring outdated 3.5 MiB PNG comment via comments.save updates SHA-256 + dims and restores draft", async () => {
	const { workspace, router, figPath, pngV2, shaV2, saved } = await setupLargePngFixture();
	await writeFile(figPath, pngV2);
	await router.invoke("comments.list", [{ projectCwd: workspace, relativePath: "fig1.png" }]);
	const reanchored = (await router.invoke("comments.save", [
		{
			id: saved.id,
			projectCwd: workspace,
			relativePath: "fig1.png",
			anchor: { kind: "image_region", x: 0.25, y: 0.25, width: 0.35, height: 0.35 },
			body: saved.body,
		},
	])) as ArtifactComment;
	expect(reanchored.status).toBe("draft");
	expect(reanchored.anchor.fileSha256).toBe(shaV2);
	expect(reanchored.anchor.imageWidth).toBe(2400);
	expect(reanchored.anchor.imageHeight).toBe(1800);
	expect(reanchored.anchor.artifactDigest).toMatchObject({
		sha256: shaV2,
		bytes: pngV2.length,
		imageWidth: 2400,
		imageHeight: 1800,
	});
	expect(reanchored.outdatedReason).toBeUndefined();
	expect(reanchored.outdatedDetectedSha256).toBeUndefined();
	expect(reanchored.archivedHistory).toBeUndefined();
});

it("T6: comments.resolve supports archiveHistory and clears it when reopened", async () => {
	const { workspace, ctx } = await makeTempEnv();
	const router = createNshRouter(ctx);
	const figPath = join(workspace, "fig2.png");
	await writeFile(figPath, makePngWithPadding(400, 300, 1024, 0x51));
	const saved = (await router.invoke("comments.save", [
		{
			projectCwd: workspace,
			relativePath: "fig2.png",
			anchor: { kind: "image_pin", x: 0.5, y: 0.5 },
			body: "Old peak.",
		},
	])) as ArtifactComment;

	await writeFile(figPath, makePngWithPadding(400, 300, 1024, 0x52));
	await router.invoke("comments.list", [{ projectCwd: workspace, relativePath: "fig2.png" }]);

	const archived = (await router.invoke("comments.resolve", [
		{
			projectCwd: workspace,
			relativePath: "fig2.png",
			id: saved.id,
			resolved: true,
			archiveHistory: true,
		},
	])) as ArtifactComment;
	expect(archived.status).toBe("resolved");
	expect(archived.archivedHistory).toBe(true);

	const reopened = (await router.invoke("comments.resolve", [
		{ projectCwd: workspace, relativePath: "fig2.png", id: saved.id, resolved: false },
	])) as ArtifactComment;
	expect(reopened.status).toBe("draft");
	expect(reopened.archivedHistory).toBeUndefined();
});

it("T6: legacy comment without fileSha256 is backfilled without false outdated, and >2 MiB HTML web_element falls back to streaming SHA-256", async () => {
	const { workspace, ctx } = await makeTempEnv();
	const router = createNshRouter(ctx);
	const htmlPath = join(workspace, "report.html");
	const htmlV1 = Buffer.from(`<html><body><div id="k">${"a".repeat(2_300_000)}</div></body></html>`, "utf8");
	const htmlV2 = Buffer.from(`<html><body><div id="k">${"b".repeat(2_300_000)}</div></body></html>`, "utf8");
	await writeFile(htmlPath, htmlV1);

	const saved = (await router.invoke("comments.save", [
		{
			projectCwd: workspace,
			relativePath: "report.html",
			anchor: { kind: "web_element", selector: "#k", tagName: "div" },
			body: "Check table.",
		},
	])) as ArtifactComment;
	expect(saved.anchor.fileSha256).toBe(sha256Buf(htmlV1));
	expect(saved.anchor.artifactDigest?.bytes).toBe(htmlV1.length);

	// Rewrite store to simulate a legacy comment without fileSha256 or artifactDigest
	const storePath = artifactCommentFilePath(ctx, saved.projectCwd, "report.html");
	const legacy: ArtifactComment = {
		...saved,
		anchor: { kind: "web_element", selector: "#k", tagName: "div" },
	};
	await writeFile(storePath, `${JSON.stringify([legacy], null, 2)}\n`, "utf8");

	const backfilled = (await router.invoke("comments.list", [
		{ projectCwd: workspace, relativePath: "report.html" },
	])) as ArtifactComment[];
	expect(backfilled[0]?.status).toBe("draft");
	expect(backfilled[0]?.anchor.fileSha256).toBe(sha256Buf(htmlV1));
	expect(backfilled[0]?.anchor.artifactDigest?.sha256).toBe(sha256Buf(htmlV1));
	expect(JSON.parse(await readFile(storePath, "utf8"))[0].anchor.fileSha256).toBe(sha256Buf(htmlV1));

	// Now overwrite >2 MiB HTML -> marks outdated via streaming SHA-256
	await writeFile(htmlPath, htmlV2);
	const outdated = (await router.invoke("comments.list", [
		{ projectCwd: workspace, relativePath: "report.html" },
	])) as ArtifactComment[];
	expect(outdated[0]?.status).toBe("outdated");
	expect(outdated[0]?.outdatedReason).toBe("artifact_digest_changed");
	expect(outdated[0]?.outdatedDetectedSha256).toBe(sha256Buf(htmlV2));
	expect(outdated[0]?.anchor.fileSha256).toBe(sha256Buf(htmlV1));
});

it("T6: sets outdatedReason text_anchor_lost on quote loss and rejects symlinks in digest helper", async () => {
	const comment: ArtifactComment = {
		id: "q-1",
		projectCwd: "/proj",
		relativePath: "notes.md",
		anchor: {
			kind: "quote",
			startLine: 1,
			endLine: 1,
			exact: "Original statistical finding p < 0.001.",
			fileSha256: "0".repeat(64),
		},
		body: "Verify p-value.",
		status: "draft",
		createdAt: 1000,
		updatedAt: 1000,
	};
	const res = reanchorComments("Completely unrelated content.\n", "1".repeat(64), [comment], 2000);
	expect(res.outdatedCount).toBe(1);
	expect(res.comments[0]?.status).toBe("outdated");
	expect(res.comments[0]?.outdatedReason).toBe("text_anchor_lost");

	const { workspace } = await makeTempEnv();
	const realFile = join(workspace, "real.png");
	const linkFile = join(workspace, "link.png");
	await writeFile(realFile, makePngWithPadding(10, 10, 128, 0x30));
	await symlink(realFile, linkFile);
	expect(MAX_BINARY_DIGEST_BYTES).toBe(50 * 1024 * 1024);
	expect(await computeArtifactDigest(linkFile)).toBeNull();
	await expect(readArtifactForReanchor(linkFile, true)).rejects.toMatchObject({ code: "INVALID_FILE" });
});
