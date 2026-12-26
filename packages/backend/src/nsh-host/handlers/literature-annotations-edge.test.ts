import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createNshRouter } from "../router";
import type { LiteratureAnnotation, LiteratureRecord, NshHostContext } from "../types";
import { annotationFilePath, literatureAnnotationsDir } from "./literature-annotations";

async function createFixture() {
	const root = await mkdtemp(join(tmpdir(), "lit-ann-edge-"));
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
	return { agentDir, ctx, router: createNshRouter(ctx) };
}

it("handles concurrent saveAnnotation upserts atomically and supports spread note/comment updates", async () => {
	const { router } = await createFixture();
	const paperId = "a".repeat(64);
	const [r1, r2] = (await Promise.all([
		router.invoke("literature.saveAnnotation", [
			paperId,
			{ id: "shared-id", page: 1, kind: "highlight", color: "yellow", quote: "Q", note: "v1" },
		]),
		router.invoke("literature.saveAnnotation", [
			paperId,
			{ id: "shared-id", page: 1, kind: "highlight", color: "green", quote: "Q", note: "v2" },
		]),
	])) as [LiteratureAnnotation, LiteratureAnnotation];
	expect(r1.id).toBe("shared-id");
	expect(r2.id).toBe("shared-id");
	const afterUpsert = (await router.invoke("literature.annotations.list", [
		paperId,
	])) as LiteratureAnnotation[];
	expect(afterUpsert).toHaveLength(1);

	const current = afterUpsert[0] as LiteratureAnnotation;
	const updatedNote = (await router.invoke("literature.saveAnnotation", [
		paperId,
		{ ...current, note: "legacy-updated" },
	])) as LiteratureAnnotation;
	expect(updatedNote).toMatchObject({ comment: "legacy-updated", note: "legacy-updated" });

	const clearedViaNote = (await router.invoke("literature.saveAnnotation", [
		paperId,
		{ ...updatedNote, note: "" },
	])) as LiteratureAnnotation;
	expect(clearedViaNote.comment).toBeUndefined();
	expect(clearedViaNote.note).toBeUndefined();

	const readded = (await router.invoke("literature.annotations.update", [
		paperId,
		"shared-id",
		{ comment: "fresh" },
	])) as LiteratureAnnotation;
	expect(readded.note).toBe("fresh");
	const clearedViaComment = (await router.invoke("literature.annotations.update", [
		paperId,
		"shared-id",
		{ comment: "" },
	])) as LiteratureAnnotation;
	expect(clearedViaComment.comment).toBeUndefined();
	expect(clearedViaComment.note).toBeUndefined();
});

it("wraps corrupted stored rects as INVALID_DATA and preserves shared-sha annotations while still referenced", async () => {
	const { agentDir, ctx, router } = await createFixture();
	const corruptId = "e".repeat(64);
	await mkdir(literatureAnnotationsDir(ctx), { recursive: true });
	await writeFile(
		annotationFilePath(ctx, corruptId),
		JSON.stringify([
			{
				id: "bad",
				paperId: corruptId,
				page: 1,
				kind: "highlight",
				color: "yellow",
				quote: "q",
				rects: [null],
			},
		]),
	);
	await expect(router.invoke("literature.annotations.list", [corruptId])).rejects.toMatchObject({
		code: "INVALID_DATA",
	});

	const sharedSha = "f".repeat(64);
	const makeRec = (id: string): LiteratureRecord => ({
		id,
		sha256: sharedSha,
		title: `Paper ${id}`,
		authors: "Alice",
		journal: "Nature",
		year: 2026,
		doi: "",
		verification: "verified",
		abstractEn: "",
		abstractZh: "",
		previewKind: "html",
		previewPath: "https://example.com",
	});
	const stateDir = join(agentDir, "drone", "nsh");
	await mkdir(stateDir, { recursive: true });
	await writeFile(join(stateDir, "literature.json"), JSON.stringify([makeRec("rec-1"), makeRec("rec-2")]));
	await router.invoke("literature.annotations.create", [
		sharedSha,
		{ page: 1, kind: "highlight", color: "yellow", quote: "Shared" },
	]);
	const shaFile = annotationFilePath(ctx, sharedSha);
	await router.invoke("literature.remove", ["rec-1"]);
	expect(existsSync(shaFile)).toBe(true);
	await router.invoke("literature.remove", ["rec-2"]);
	expect(existsSync(shaFile)).toBe(false);
});
