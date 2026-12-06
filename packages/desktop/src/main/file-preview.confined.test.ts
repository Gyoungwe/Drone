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
});
