import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createNshRouter } from "../router";
import type { LiteratureAnnotation, LiteratureRecord, NshHostContext } from "../types";
import {
	annotationFilePath,
	literatureAnnotationsDir,
	MAX_ANNOTATIONS_PER_PAPER,
} from "./literature-annotations";

async function createFixture() {
	const root = await mkdtemp(join(tmpdir(), "lit-ann-"));
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	return { root, agentDir, ctx, router: createNshRouter(ctx) };
}

it("supports CRUD, persistence across router restarts, and 0600 file permissions", async () => {
	const { ctx, router } = await createFixture();
	const paperId = "a".repeat(64);
	expect(await router.invoke("literature.listAnnotations", [paperId])).toEqual([]);

	const created = (await router.invoke("literature.saveAnnotation", [
		paperId,
		{ page: 2, kind: "highlight", color: "yellow", quote: "BH FDR < 0.05", note: "Key threshold" },
	])) as LiteratureAnnotation;
	expect(created).toMatchObject({
		paperId,
		page: 2,
		kind: "highlight",
		color: "yellow",
		quote: "BH FDR < 0.05",
		note: "Key threshold",
	});
	expect(created.id).toBeTruthy();

	const bookmark = (await router.invoke("literature.saveAnnotation", [
		paperId,
		{ page: 5, kind: "bookmark", color: "blue", quote: "" },
	])) as LiteratureAnnotation;
	expect(bookmark.kind).toBe("bookmark");

	// Update existing annotation by id
	const updated = (await router.invoke("literature.saveAnnotation", [
		paperId,
		{ id: created.id, kind: "underline", color: "green", note: "Updated note" },
	])) as LiteratureAnnotation;
	expect(updated).toMatchObject({
		id: created.id,
		paperId,
		page: 2,
		kind: "underline",
		color: "green",
		quote: "BH FDR < 0.05",
		note: "Updated note",
		createdAt: created.createdAt,
	});
	expect(updated.updatedAt).toBeGreaterThanOrEqual(created.updatedAt);

	// Persisted with 0600 permissions and readable by a fresh router
	const file = annotationFilePath(ctx, paperId);
	expect(existsSync(file)).toBe(true);
	if (process.platform !== "win32") {
		expect((await stat(file)).mode & 0o777).toBe(0o600);
	}
	const reopened = createNshRouter(ctx);
	const listed = (await reopened.invoke("literature.listAnnotations", [paperId])) as LiteratureAnnotation[];
	expect(listed).toHaveLength(2);
	expect(listed[0]?.note).toBe("Updated note");

	// Delete annotation
	expect(await reopened.invoke("literature.deleteAnnotation", [paperId, created.id])).toEqual({
		deleted: true,
		id: created.id,
	});
	expect(await reopened.invoke("literature.deleteAnnotation", [paperId, "missing-id"])).toEqual({
		deleted: false,
		id: "missing-id",
	});
	expect(
		(await reopened.invoke("literature.listAnnotations", [paperId])) as LiteratureAnnotation[],
	).toHaveLength(1);
});

it("cascades annotation file removal when literature.remove deletes the paper", async () => {
	const { agentDir, ctx, router } = await createFixture();
	const paperId = "b".repeat(64);
	const record: LiteratureRecord = {
		id: paperId,
		title: "Cascade Test Paper",
		authors: "Alice",
		journal: "Nature",
		year: 2026,
		doi: "10.1000/test",
		verification: "verified",
		abstractEn: "",
		abstractZh: "",
		previewKind: "html",
		previewPath: "https://doi.org/10.1000/test",
	};
	const stateDir = join(agentDir, "drone", "nsh");
	await mkdir(stateDir, { recursive: true });
	await writeFile(join(stateDir, "literature.json"), JSON.stringify([record], null, 2));

	await router.invoke("literature.saveAnnotation", [
		paperId,
		{ page: 1, kind: "note", color: "pink", quote: "Important finding", note: "Re-verify" },
	]);
	const file = annotationFilePath(ctx, paperId);
	expect(existsSync(file)).toBe(true);

	expect(await router.invoke("literature.remove", [paperId])).toEqual({ removed: true, id: paperId });
	expect(existsSync(file)).toBe(false);
});

it("enforces path traversal isolation, symlink rejection, and 500-annotation limit", async () => {
	const { root, ctx, router } = await createFixture();
	await expect(router.invoke("literature.listAnnotations", ["bad\0id"])).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});

	// Traversal-like paperId is hashed inside managed directory, never escapes
	const traversalId = "../../etc/passwd";
	await router.invoke("literature.saveAnnotation", [
		traversalId,
		{ page: 1, kind: "highlight", color: "yellow", quote: "Safe hashed storage" },
	]);
	const safeFile = annotationFilePath(ctx, traversalId);
	expect(safeFile.startsWith(literatureAnnotationsDir(ctx))).toBe(true);
	expect(existsSync(safeFile)).toBe(true);

	// 500-annotation limit enforcement
	const limitId = "c".repeat(64);
	const seed: LiteratureAnnotation[] = Array.from({ length: MAX_ANNOTATIONS_PER_PAPER }, (_, i) => ({
		id: `ann-${i}`,
		paperId: limitId,
		page: 1,
		kind: "highlight",
		color: "yellow",
		quote: `Quote ${i}`,
		createdAt: 1,
		updatedAt: 1,
	}));
	await writeFile(annotationFilePath(ctx, limitId), JSON.stringify(seed));
	await expect(
		router.invoke("literature.saveAnnotation", [
			limitId,
			{ page: 1, kind: "highlight", color: "yellow", quote: "Overflow" },
		]),
	).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });

	// Symlink directory attack rejected
	const outside = join(root, "outside");
	await mkdir(outside, { recursive: true });
	const annDir = literatureAnnotationsDir(ctx);
	await rm(annDir, { recursive: true, force: true });
	await symlink(outside, annDir);
	await expect(router.invoke("literature.listAnnotations", [limitId])).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
});
