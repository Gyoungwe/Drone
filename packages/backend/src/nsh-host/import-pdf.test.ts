import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importPdfs } from "./handlers/import-pdf";

it("rejects an entire PDF batch before parsing on size, count or category overflow", async () => {
	const folder = await mkdtemp(join(tmpdir(), "pdf-limits-"));
	const ctx = {
		backend: {},
		defaultCwd: folder,
		agentDir: join(folder, "agent"),
		workspaceRoots: new Set([folder]),
		emitEvent: () => undefined,
	};
	const batch = (category?: string) => importPdfs(ctx, { paths: [folder], category }, async () => []);
	try {
		await expect(batch("a".repeat(129))).rejects.toMatchObject({ code: "IMPORT_CATEGORY_LIMIT" });
		for (let i = 0; i < 257; i++) await writeFile(join(folder, `${i}.pdf`), "");
		await expect(batch()).rejects.toMatchObject({ code: "IMPORT_COUNT_LIMIT" });
		await rm(join(folder, "256.pdf"));
		for (let i = 0; i < 4; i++) await truncate(join(folder, `${i}.pdf`), 64 * 1024 * 1024);
		await truncate(join(folder, "4.pdf"), 1);
		await expect(batch("a".repeat(128))).rejects.toMatchObject({ code: "IMPORT_BYTES_LIMIT" });
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
});
