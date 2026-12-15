import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalLayaStatusView, NshHostContext } from "../types";
import {
	checkLocalLayaUpdate,
	clearLocalLayaDigestCache,
	enrichLocalLayaStatus,
	hotSwapLocalLayaDir,
	updateLocalLayaModel,
} from "./task-assistance-update";

const tempDirs: string[] = [];

afterEach(async () => {
	clearLocalLayaDigestCache();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

const sha256 = (content: string) => createHash("sha256").update(content).digest("hex");

function baseStatus(modelDir: string, overrides: Partial<LocalLayaStatusView> = {}): LocalLayaStatusView {
	return {
		installed: true,
		runtimeReady: true,
		platformSupported: true,
		modelId: "laya-v1",
		modelSource: "builtin-hf",
		modelDir,
		diskBytes: 1024,
		state: "ready-idle",
		...overrides,
	};
}

function makeLayaCtx(
	root: string,
	getStatus: () => Promise<LocalLayaStatusView>,
	importLocalModelDir: (dir: string) => Promise<LocalLayaStatusView>,
	dispose = vi.fn(async () => undefined),
): NshHostContext {
	return {
		agentDir: root,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		backend: {
			localLaya: {
				getStatus: vi.fn(getStatus),
				install: vi.fn(),
				cancel: vi.fn(),
				uninstall: vi.fn(),
				importLocalModelDir: vi.fn(importLocalModelDir),
				onProgress: vi.fn(() => () => undefined),
				dispose,
			},
		},
		emitEvent: vi.fn(),
	};
}

describe("enrichLocalLayaStatus and checkLocalLayaUpdate", () => {
	it("enriches status with source, installedVersion, and cached ONNX sha256 short hash", async () => {
		const dir = await mkdtemp(join(tmpdir(), "laya-enrich-"));
		tempDirs.push(dir);
		const onnxBytes = "fake-onnx-weights-v1";
		await writeFile(join(dir, "model.onnx"), onnxBytes, "utf8");
		await writeFile(join(dir, "manifest.json"), JSON.stringify({ version: "1.2.0" }), "utf8");

		const enriched = await enrichLocalLayaStatus(baseStatus(dir));
		expect(enriched.source).toBe("huggingface");
		expect(enriched.installedVersion).toBe("1.2.0");
		expect(enriched.installedSha256Short).toBe(sha256(onnxBytes).slice(0, 8));
	});

	it("checks HF manifest and detects available update", async () => {
		const root = await mkdtemp(join(tmpdir(), "laya-check-"));
		tempDirs.push(root);
		const modelDir = join(root, "model");
		await mkdir(modelDir, { recursive: true });
		await writeFile(join(modelDir, "model.onnx"), "old-weights", "utf8");
		await writeFile(join(modelDir, "manifest.json"), JSON.stringify({ version: "1.0.0" }), "utf8");
		const newSha = sha256("new-weights");
		const fetchMock = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						version: "2.0.0",
						sha256: newSha,
						releaseNotes: "Improved accuracy",
						files: [{ path: "model.onnx", sha256: newSha }],
					}),
					{ status: 200 },
				),
		) as unknown as typeof fetch;

		const ctx = makeLayaCtx(
			root,
			async () => baseStatus(modelDir),
			async (d) => baseStatus(d),
		);
		const res = await checkLocalLayaUpdate(ctx, {
			fetchOpts: { fetchImpl: fetchMock, lookupImpl: async () => ["52.200.1.1"] },
		});
		expect(res.updateAvailable).toBe(true);
		expect(res.currentVersion).toBe("1.0.0");
		expect(res.latestVersion).toBe("2.0.0");
		expect(res.latestSha256Short).toBe(newSha.slice(0, 8));
		expect(res.releaseNotes).toBe("Improved accuracy");
	});
});

describe("updateLocalLayaModel and hotSwapLocalLayaDir", () => {
	it("verifies sha256, atomically swaps weights, and rolls back on failure", async () => {
		const root = await mkdtemp(join(tmpdir(), "laya-update-"));
		tempDirs.push(root);
		const modelDir = join(root, "model");
		await mkdir(modelDir, { recursive: true });
		await writeFile(join(modelDir, "model.onnx"), "old-weights-v1", "utf8");
		await writeFile(join(modelDir, "manifest.json"), JSON.stringify({ version: "1.0.0" }), "utf8");
		const newContent = "new-weights-v2";
		const newSha = sha256(newContent);
		let corrupt = true;
		let failActivate = false;
		const fetchMock = vi.fn(async (input: string | URL | Request) =>
			String(input).endsWith("manifest.json")
				? new Response(
						JSON.stringify({
							version: "2.0.0",
							sha256: newSha,
							files: [{ path: "model.onnx", sha256: newSha }],
						}),
						{ status: 200 },
					)
				: new Response(corrupt ? "tampered-bytes" : newContent, { status: 200 }),
		) as unknown as typeof fetch;

		const ctx = makeLayaCtx(
			root,
			async () => baseStatus(modelDir),
			async (dir) => {
				if (failActivate) throw new Error("Subprocess boot failed");
				return baseStatus(dir, { modelSource: "custom-local" });
			},
		);
		const opts = { fetchOpts: { fetchImpl: fetchMock, lookupImpl: async () => ["52.200.1.1"] } };
		await expect(updateLocalLayaModel(ctx, opts)).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });
		expect(await readFile(join(modelDir, "model.onnx"), "utf8")).toBe("old-weights-v1");

		corrupt = false;
		failActivate = true;
		await expect(updateLocalLayaModel(ctx, opts)).rejects.toThrow("Subprocess boot failed");
		expect(await readFile(join(modelDir, "model.onnx"), "utf8")).toBe("old-weights-v1");

		failActivate = false;
		const updated = await updateLocalLayaModel(ctx, opts);
		expect(updated.source).toBe("huggingface");
		expect(updated.installedVersion).toBe("2.0.0");
		expect(updated.installedSha256Short).toBe(newSha.slice(0, 8));
		expect(await readFile(join(modelDir, "model.onnx"), "utf8")).toBe(newContent);
	});
});

describe("updateLocalLayaModel external custom-local isolation", () => {
	it("preserves external custom-local directory and reloads previous model on activation failure", async () => {
		const root = await mkdtemp(join(tmpdir(), "laya-agent-"));
		const customExternal = await mkdtemp(join(tmpdir(), "laya-user-custom-"));
		tempDirs.push(root, customExternal);
		await writeFile(join(customExternal, "model.onnx"), "user-custom-weights", "utf8");
		await writeFile(join(customExternal, "notes.txt"), "keep my training notes", "utf8");
		const newContent = "hf-public-weights-v3";
		const newSha = sha256(newContent);
		const fetchMock = vi.fn(async (input: string | URL | Request) =>
			String(input).endsWith("manifest.json")
				? new Response(
						JSON.stringify({
							version: "3.0.0",
							sha256: newSha,
							files: [{ path: "model.onnx", sha256: newSha }],
						}),
						{ status: 200 },
					)
				: new Response(newContent, { status: 200 }),
		) as unknown as typeof fetch;

		let shouldFail = true;
		const ctx = makeLayaCtx(
			root,
			async () => baseStatus(customExternal, { modelSource: "custom-local", state: "running" }),
			async (dir) => {
				if (dir !== customExternal && shouldFail) throw new Error("Boot failed on HF");
				return baseStatus(dir, { modelSource: dir === customExternal ? "custom-local" : "builtin-hf" });
			},
		);
		const opts = { fetchOpts: { fetchImpl: fetchMock, lookupImpl: async () => ["52.200.1.1"] } };
		await expect(updateLocalLayaModel(ctx, opts)).rejects.toThrow("Boot failed on HF");
		// Previous model was re-imported on rollback AND user's custom folder was never touched
		expect(ctx.backend.localLaya?.importLocalModelDir).toHaveBeenLastCalledWith(customExternal);
		expect(await readFile(join(customExternal, "notes.txt"), "utf8")).toBe("keep my training notes");

		shouldFail = false;
		const updated = await updateLocalLayaModel(ctx, opts);
		expect(updated.modelDir).toBe(join(root, "drone", "laya", "model"));
		expect(await readFile(join(customExternal, "model.onnx"), "utf8")).toBe("user-custom-weights");
		expect(await readFile(join(customExternal, "notes.txt"), "utf8")).toBe("keep my training notes");
	});
});

describe("hotSwapLocalLayaDir", () => {
	it("hot-swaps custom local dir in running state and rolls back on failure", async () => {
		const root = await mkdtemp(join(tmpdir(), "laya-hotswap-"));
		tempDirs.push(root);
		const oldDir = join(root, "old-model");
		const newDir = join(root, "new-model");
		await mkdir(oldDir, { recursive: true });
		await mkdir(newDir, { recursive: true });
		await writeFile(join(oldDir, "model.onnx"), "old-custom", "utf8");
		await writeFile(join(newDir, "model.onnx"), "new-custom", "utf8");

		let shouldFailNew = true;
		const dispose = vi.fn(async () => undefined);
		const ctx = makeLayaCtx(
			root,
			async () => baseStatus(oldDir, { modelSource: "custom-local", state: "running" }),
			async (dir) => {
				if (dir === newDir && shouldFailNew) throw new Error("Incompatible ONNX opset");
				return baseStatus(dir, { modelSource: "custom-local", state: "running" });
			},
			dispose,
		);
		await expect(hotSwapLocalLayaDir(ctx, newDir)).rejects.toThrow("Incompatible ONNX opset");
		expect(ctx.backend.localLaya?.importLocalModelDir).toHaveBeenLastCalledWith(oldDir);

		shouldFailNew = false;
		const swapped = await hotSwapLocalLayaDir(ctx, newDir);
		expect(swapped.modelDir).toBe(newDir);
		expect(swapped.source).toBe("local");
		expect(swapped.installedSha256Short).toBe(sha256("new-custom").slice(0, 8));
		expect(dispose).toHaveBeenCalledTimes(2);
	});
});
