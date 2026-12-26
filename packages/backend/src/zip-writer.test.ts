import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertValidZipEntryName, assertZipUint32, createZipArchive } from "./zip-writer";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function extractAndVerifyZip(zipPath: string, outDir: string): void {
	if (process.platform === "win32") {
		mkdirSync(outDir, { recursive: true });
		execFileSync(
			"pwsh",
			[
				"-NoProfile",
				"-Command",
				"$ErrorActionPreference = 'Stop'; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:ZIP_SRC, $env:ZIP_OUT, [System.Text.Encoding]::UTF8, $true)",
			],
			{ encoding: "utf8", env: { ...process.env, ZIP_SRC: zipPath, ZIP_OUT: outDir } },
		);
		return;
	}
	const testOut = execFileSync("unzip", ["-t", zipPath], { encoding: "utf8" });
	expect(testOut).toContain("No errors detected");
	execFileSync("unzip", ["-q", "-o", zipPath, "-d", outDir], { encoding: "utf8" });
}

describe("zip-writer", () => {
	it("produces a valid PKZIP 2.0 archive verified by system unzip -t / Expand-Archive", () => {
		const dir = mkdtempSync(join(tmpdir(), "drone-zip-"));
		tempDirs.push(dir);
		const longText = "Null-First scientific rigor verification line.\n".repeat(120);
		const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
		const archive = createZipArchive([
			{ name: "REPORT.md", data: longText },
			{ name: "scripts/分析_script.py", data: "print('ok')\n" },
			{ name: "figures/plot.png", data: binary },
			{ name: "empty.txt", data: "" },
		]);

		const zipPath = join(dir, "bundle.zip");
		const outDir = join(dir, "out");
		writeFileSync(zipPath, archive);
		extractAndVerifyZip(zipPath, outDir);

		expect(readFileSync(join(outDir, "REPORT.md"), "utf8")).toBe(longText);
		expect(readFileSync(join(outDir, "scripts/分析_script.py"), "utf8")).toBe("print('ok')\n");
		expect(readFileSync(join(outDir, "figures/plot.png")).equals(binary)).toBe(true);
		expect(readFileSync(join(outDir, "empty.txt"), "utf8")).toBe("");
	});

	it("rejects dangerous or duplicate archive member names", () => {
		for (const bad of ["", "/etc/passwd", "../escape.txt", "a/../b", "a\\b.txt", "C:foo.txt", "bad\nname"]) {
			expect(() => assertValidZipEntryName(bad)).toThrow();
		}
		expect(() =>
			createZipArchive([
				{ name: "REPORT.md", data: "a" },
				{ name: "REPORT.md", data: "b" },
			]),
		).toThrow(/Duplicate/);
	});

	it("fails closed when sizes or offsets exceed PKZIP 2.0 32-bit unsigned bounds", () => {
		expect(() => assertZipUint32(0, "offset")).not.toThrow();
		expect(() => assertZipUint32(0xffffffff, "max")).not.toThrow();
		expect(() => assertZipUint32(0x100000000, "overflow")).toThrow(RangeError);
		expect(() => assertZipUint32(-1, "negative")).toThrow(RangeError);
	});
});
