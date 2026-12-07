import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { previewLocalFile } from "./file-preview";

// T665 review: a bot can create a file whose *name* carries encoded slashes (`%2F…secret.txt`).
// When the caller asks to stay inside the working directory, the target must still land inside it
// after percent-decoding and symlink resolution; otherwise the preview is refused.

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function layout() {
	const base = await realpath(await mkdtemp(join(tmpdir(), "drone-confined-preview-")));
	roots.push(base);
	const project = join(base, "project");
	const outside = join(base, "outside");
	await mkdir(project);
	await mkdir(outside);
	const secret = join(outside, "secret.txt");
	await writeFile(secret, "SECRET-OUTSIDE");
	await writeFile(join(project, "notes.txt"), "inside");
	return { project, outside, secret };
}

describe("confined previews stay inside the working directory", () => {
	it("refuses an encoded-slash name that decodes to a path outside, even when the decoy exists", async () => {
		const { project, secret } = await layout();
		const encoded = "..%2Foutside%2Fsecret.txt";
		await writeFile(join(project, encoded), "decoy");
		await expect(previewLocalFile(encoded, project, true)).rejects.toThrow("outside the project root");
		if (process.platform !== "win32") {
			const absEncoded = secret.replaceAll("/", "%2F");
			await writeFile(join(project, absEncoded), "decoy-abs");
			await expect(previewLocalFile(absEncoded, project, true)).rejects.toThrow("outside the project root");
		} else {
			const winEncoded = secret.replaceAll(":", "%3A").replaceAll("\\", "%5C");
			await expect(previewLocalFile(winEncoded, project, true)).rejects.toThrow("outside the project root");
		}
		// Escaping `%` keeps the literal name: the decoy inside is what gets read.
		const literal = await previewLocalFile(encoded.replaceAll("%", "%25"), project, true);
		expect(literal.text).toBe("decoy");
	});

	it("refuses `..` in plain and percent-encoded spellings", async () => {
		const { project } = await layout();
		for (const target of [
			"../outside/secret.txt",
			"%2e%2e/outside/secret.txt",
			"./sub/../../outside/secret.txt",
		])
			await expect(previewLocalFile(target, project, true)).rejects.toThrow("outside the project root");
	});

	it("refuses a symlink inside the directory that points outside", async () => {
		const { project, outside, secret } = await layout();
		await symlink(secret, join(project, "link.txt"));
		await symlink(outside, join(project, "linkdir"));
		await expect(previewLocalFile("link.txt", project, true)).rejects.toThrow("outside the project root");
		await expect(previewLocalFile("linkdir/secret.txt", project, true)).rejects.toThrow(
			"outside the project root",
		);
	});

	it("refuses absolute paths and file URLs outside, and still opens files inside", async () => {
		const { project, secret } = await layout();
		await expect(previewLocalFile(secret, project, true)).rejects.toThrow("outside the project root");
		await expect(previewLocalFile(pathToFileURL(secret).href, project, true)).rejects.toThrow(
			"outside the project root",
		);
		expect((await previewLocalFile(join(project, "notes.txt"), project, true)).text).toBe("inside");
		expect((await previewLocalFile("notes.txt", project, true)).text).toBe("inside");
	});

	it("returns empty text for missing optional confined files while still reading existing ones", async () => {
		const { project } = await layout();
		const rel = ".pi/drone/inquiry/provenance-graph.jsonl";

		// 1. Missing optional provenance graph returns empty preview without throwing ENOENT.
		const missing = await previewLocalFile(rel, project, true, true);
		expect(missing.kind).toBe("text");
		expect(missing.text).toBe("");
		expect(missing.size).toBe(0);

		// 2. Existing provenance graph returns its real JSONL content.
		await mkdir(join(project, ".pi", "drone", "inquiry"), { recursive: true });
		const line = '{"id":"c-1","claim":{"text":"p < 0.01"}}\n';
		await writeFile(join(project, rel), line);
		const present = await previewLocalFile(rel, project, true, true);
		expect(present.text).toBe(line);

		// 3. Default allowMissing=false still rejects missing confined files.
		await expect(previewLocalFile("never-created.jsonl", project, true)).rejects.toThrow();
	});
});

describe("confined allowMissing=true rejects traversal and symlink escapes", () => {
	it("rejects traversal, absolute outside paths, and outside-pointing symlinks (existing or dangling)", async () => {
		const { project, outside } = await layout();
		await expect(previewLocalFile("../outside.txt", project, true, true)).rejects.toThrow(
			"outside the project root",
		);
		await expect(previewLocalFile("../outside/missing.jsonl", project, true, true)).rejects.toThrow(
			"outside the project root",
		);
		await expect(previewLocalFile(join(outside, "missing.jsonl"), project, true, true)).rejects.toThrow(
			"outside the project root",
		);
		await symlink(outside, join(project, "escape-dir"));
		await expect(previewLocalFile("escape-dir/missing.jsonl", project, true, true)).rejects.toThrow(
			"outside the project root",
		);
		await symlink(join(outside, "dangling-target.jsonl"), join(project, "dangling-file.jsonl"));
		await expect(previewLocalFile("dangling-file.jsonl", project, true, true)).rejects.toThrow(
			"outside the project root",
		);
		await symlink(join(outside, "dangling-dir-target"), join(project, "dangling-dir"));
		await expect(previewLocalFile("dangling-dir/missing.jsonl", project, true, true)).rejects.toThrow(
			"outside the project root",
		);
	});
});
