import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createNshRouter } from "../router";
import type { LiteratureAnnotation, LiteratureRecord, NshHostContext } from "../types";
import {
	annotationFilePath,
	computeSortIndex,
	literatureAnnotationsDir,
	MAX_ANNOTATION_RECTS,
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

it("supports v2 CRUD, rects, 5 colors, sortIndex order, 0600 perms, restart reload, and does not touch literature.json", async () => {
	const { agentDir, ctx, router } = await createFixture();
	const paperId = "a".repeat(64);
	const stateDir = join(agentDir, "drone", "nsh");
	await mkdir(stateDir, { recursive: true });
	const libPath = join(stateDir, "literature.json");
	const initialLib = JSON.stringify([{ id: paperId, title: "Paper A" }], null, 2);
	await writeFile(libPath, initialLib);
	expect(await router.invoke("literature.annotations.list", [paperId])).toEqual([]);

	const area = (await router.invoke("literature.annotations.create", [
		paperId,
		{
			page: 3,
			kind: "area",
			color: "purple",
			rects: [{ x: 0.123456, y: 0.412, w: 0.877, h: 0.25 }],
			quote: "",
			comment: "Fig 2B volcano plot",
		},
	])) as LiteratureAnnotation;
	expect(area).toMatchObject({
		color: "purple",
		rects: [{ x: 0.1235, y: 0.412, w: 0.8765, h: 0.25 }],
		sortIndex: "00003|04120|01235",
		comment: "Fig 2B volcano plot",
		note: "Fig 2B volcano plot",
	});

	const hl = (await router.invoke("literature.annotations.create", [
		paperId,
		{
			page: 2,
			kind: "highlight",
			color: "yellow",
			rects: [
				{ x: 0.1, y: 0.5, w: 0.4, h: 0.03 },
				{ x: 0.1, y: 0.2, w: 0.6, h: 0.03 },
			],
			quote: "BH FDR < 0.05",
			comment: "Key threshold",
		},
	])) as LiteratureAnnotation;
	const pin = (await router.invoke("literature.annotations.create", [
		paperId,
		{ page: 2, kind: "note", color: "pink", rects: [{ x: 0.5, y: 0.1, w: 0, h: 0 }], comment: "Check" },
	])) as LiteratureAnnotation;
	const updated = (await router.invoke("literature.annotations.update", [
		paperId,
		hl.id,
		{ color: "green", comment: "Updated threshold" },
	])) as LiteratureAnnotation;
	expect(updated).toMatchObject({
		id: hl.id,
		color: "green",
		comment: "Updated threshold",
		note: "Updated threshold",
	});
	expect(updated.updatedAt).toBeGreaterThanOrEqual(hl.updatedAt);

	const file = annotationFilePath(ctx, paperId);
	expect(existsSync(file)).toBe(true);
	if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
	expect(await readFile(libPath, "utf8")).toBe(initialLib);

	const reopened = createNshRouter(ctx);
	const listed = (await reopened.invoke("literature.annotations.list", [paperId])) as LiteratureAnnotation[];
	expect(listed.map((a) => a.id)).toEqual([pin.id, hl.id, area.id]);
	expect(listed[2]?.rects).toEqual([{ x: 0.1235, y: 0.412, w: 0.8765, h: 0.25 }]);
	expect(listed[1]?.comment).toBe("Updated threshold");
});

it("supports v2 and legacy delete aliases", async () => {
	const { ctx, router } = await createFixture();
	const paperId = "a".repeat(64);
	const first = (await router.invoke("literature.annotations.create", [
		paperId,
		{ page: 1, kind: "highlight", color: "yellow", quote: "First" },
	])) as LiteratureAnnotation;
	await router.invoke("literature.annotations.create", [
		paperId,
		{ page: 2, kind: "bookmark", color: "blue", quote: "" },
	]);
	const reopened = createNshRouter(ctx);
	expect(await reopened.invoke("literature.annotations.delete", [paperId, first.id])).toEqual({
		deleted: true,
		id: first.id,
	});
	expect(await reopened.invoke("literature.deleteAnnotation", [paperId, "missing-id"])).toEqual({
		deleted: false,
		id: "missing-id",
	});
	expect(
		(await reopened.invoke("literature.listAnnotations", [paperId])) as LiteratureAnnotation[],
	).toHaveLength(1);
});

it("keeps legacy saveAnnotation alias compatible and transparently reads v1 JSON without rects/sortIndex", async () => {
	const { ctx, router } = await createFixture();
	const paperId = "d".repeat(64);
	await mkdir(literatureAnnotationsDir(ctx), { recursive: true });
	const v1Data = [
		{
			id: "v1-late",
			paperId,
			page: 4,
			kind: "highlight",
			color: "blue",
			quote: "Legacy quote",
			note: "Legacy note only",
			createdAt: 100,
			updatedAt: 100,
		},
		{
			id: "v1-early",
			paperId,
			page: 1,
			kind: "bookmark",
			color: "yellow",
			quote: "",
			createdAt: 200,
			updatedAt: 200,
		},
	];
	await writeFile(annotationFilePath(ctx, paperId), JSON.stringify(v1Data));

	const listed = (await router.invoke("literature.annotations.list", [paperId])) as LiteratureAnnotation[];
	expect(listed.map((a) => a.id)).toEqual(["v1-early", "v1-late"]);
	expect(listed[1]).toMatchObject({
		sortIndex: computeSortIndex(4),
		comment: "Legacy note only",
		note: "Legacy note only",
	});

	// Legacy saveAnnotation with existing id updates; without id creates
	const updated = (await router.invoke("literature.saveAnnotation", [
		paperId,
		{ id: "v1-late", color: "purple", note: "Migrated note" },
	])) as LiteratureAnnotation;
	expect(updated).toMatchObject({
		id: "v1-late",
		color: "purple",
		comment: "Migrated note",
		note: "Migrated note",
	});

	const created = (await router.invoke("literature.saveAnnotation", [
		paperId,
		{ page: 2, kind: "highlight", color: "green", quote: "New via legacy" },
	])) as LiteratureAnnotation;
	expect(created.sortIndex).toBe("00002|00000|00000");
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

	await router.invoke("literature.annotations.create", [
		paperId,
		{ page: 1, kind: "note", color: "pink", quote: "Important finding", comment: "Re-verify" },
	]);
	const file = annotationFilePath(ctx, paperId);
	expect(existsSync(file)).toBe(true);

	expect(await router.invoke("literature.remove", [paperId])).toEqual({ removed: true, id: paperId });
	expect(existsSync(file)).toBe(false);
});

it("fails closed on invalid paperId, out-of-bounds rects, and 500-annotation limit", async () => {
	const { ctx, router } = await createFixture();
	const validId = "c".repeat(64);

	for (const badId of [
		"",
		"   ",
		"bad\0id",
		"../../etc/passwd",
		"paper..id",
		"a/b",
		"a\\b",
		"x".repeat(257),
	]) {
		await expect(router.invoke("literature.annotations.list", [badId])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}

	const invalidRectPayloads = [
		{ page: 1, kind: "highlight", color: "yellow", quote: "q", rects: [{ x: -0.01, y: 0, w: 0.2, h: 0.1 }] },
		{ page: 1, kind: "highlight", color: "yellow", quote: "q", rects: [{ x: 0.2, y: 1.01, w: 0.2, h: 0.1 }] },
		{
			page: 1,
			kind: "highlight",
			color: "yellow",
			quote: "q",
			rects: [{ x: 0.6, y: 0.1, w: 0.402, h: 0.1 }],
		},
		{
			page: 1,
			kind: "highlight",
			color: "yellow",
			quote: "q",
			rects: [{ x: 0.1, y: 0.6, w: 0.1, h: 0.402 }],
		},
		{
			page: 1,
			kind: "highlight",
			color: "yellow",
			quote: "q",
			rects: Array.from({ length: MAX_ANNOTATION_RECTS + 1 }, () => ({ x: 0.1, y: 0.1, w: 0.1, h: 0.02 })),
		},
		{ page: 1, kind: "area", color: "blue", quote: "" },
		{ page: 1, kind: "area", color: "blue", quote: "", rects: [] },
		{ page: 1, kind: "area", color: "blue", quote: "", rects: [{ x: 0.2, y: 0.2, w: 0, h: 0.1 }] },
		{ page: 1, kind: "highlight", color: "orange", quote: "bad color" },
	];
	for (const payload of invalidRectPayloads) {
		await expect(router.invoke("literature.annotations.create", [validId, payload])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}

	// 500-annotation limit enforcement
	await mkdir(literatureAnnotationsDir(ctx), { recursive: true });
	const seed: LiteratureAnnotation[] = Array.from({ length: MAX_ANNOTATIONS_PER_PAPER }, (_, i) => ({
		id: `ann-${i}`,
		paperId: validId,
		page: 1,
		kind: "highlight",
		color: "yellow",
		sortIndex: "00001|00000|00000",
		quote: `Quote ${i}`,
		createdAt: 1,
		updatedAt: 1,
	}));
	await writeFile(annotationFilePath(ctx, validId), JSON.stringify(seed));
	await expect(
		router.invoke("literature.annotations.create", [
			validId,
			{ page: 1, kind: "highlight", color: "yellow", quote: "Overflow" },
		]),
	).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
});

it("rejects symlink file and symlink directory attacks", async () => {
	const { root, ctx, router } = await createFixture();
	const validId = "c".repeat(64);
	await mkdir(literatureAnnotationsDir(ctx), { recursive: true });
	const outside = join(root, "outside");
	await mkdir(outside, { recursive: true });
	const outsideFile = join(outside, "evil.json");
	await writeFile(outsideFile, "[]");
	const symlinkPaperId = "e".repeat(64);
	let fileSymlinkCreated = true;
	try {
		await symlink(outsideFile, annotationFilePath(ctx, symlinkPaperId));
	} catch (err) {
		if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
			fileSymlinkCreated = false;
		} else {
			throw err;
		}
	}
	if (fileSymlinkCreated) {
		await expect(router.invoke("literature.annotations.list", [symlinkPaperId])).rejects.toMatchObject({
			code: "INVALID_PATH",
		});
	}
	const annDir = literatureAnnotationsDir(ctx);
	await rm(annDir, { recursive: true, force: true });
	await symlink(outside, annDir, process.platform === "win32" ? "junction" : undefined);
	await expect(router.invoke("literature.annotations.list", [validId])).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
});
