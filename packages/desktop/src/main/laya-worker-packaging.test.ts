import { execFileSync } from "node:child_process";
import { cpSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const DESKTOP_ROOT = resolve(import.meta.dirname, "../..");
type ExtraResource = { from: string; to: string; filter?: string[] };
const extraResources = (): ExtraResource[] =>
	(
		parse(readFileSync(join(DESKTOP_ROOT, "electron-builder.yml"), "utf8")) as {
			extraResources: ExtraResource[];
		}
	).extraResources;

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Copies every `laya-worker*` extraResources entry like electron-builder, into an isolated Resources dir. */
function stagePackagedResources(entries: readonly ExtraResource[]): string {
	const resources = mkdtempSync(join(tmpdir(), "laya-packaged-"));
	tempDirs.push(resources);
	for (const entry of entries.filter((e) => e.to.startsWith("laya-worker"))) {
		const from = resolve(DESKTOP_ROOT, entry.from);
		const files = entry.filter ? globSync(entry.filter, { cwd: from }) : globSync("**/*", { cwd: from });
		for (const rel of files) {
			const target = join(resources, entry.to, rel);
			mkdirSync(dirname(target), { recursive: true });
			cpSync(join(from, rel), target, { recursive: true });
		}
	}
	return resources;
}

/** Loads the tokenizer the way the packaged worker does: plugin-runtime Node, no repo node_modules on the path. */
function loadTokenizerFromPackagedWorker(resources: string): string {
	const worker = join(resources, "laya-worker", "laya-local-worker.mjs");
	const script = `const m = await import(${JSON.stringify(pathToFileURL(worker).href)}); console.log(typeof m.loadTokenizerClass(undefined, undefined));`;
	const env = { ...process.env, NODE_PATH: "" };
	return execFileSync(process.execPath, ["--input-type=module", "-e", script], {
		cwd: resources,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	})
		.toString()
		.trim();
}

describe("Local Laya worker packaging", () => {
	it("ships @huggingface/tokenizers next to the extraResources worker (ORT tarball does not include it)", () => {
		const resources = stagePackagedResources(extraResources());
		expect(loadTokenizerFromPackagedWorker(resources)).toBe("function");
	});

	it("would fail to load the tokenizer without that extraResources entry", () => {
		const onlyWorker = extraResources().filter((e) => e.to === "laya-worker");
		const resources = stagePackagedResources(onlyWorker);
		expect(() => loadTokenizerFromPackagedWorker(resources)).toThrow(/tokenizers/);
	});
});
