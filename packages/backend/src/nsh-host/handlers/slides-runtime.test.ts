import { existsSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import type { DroneEvent, NshHostContext } from "../types";
import { createSlidesRuntimeHandlers, getSlidesRuntimePaths, type SlidesExecFn } from "./slides-runtime";
import { extractPptMasterTarGz, filterRequirementsTxt, SLIDE_VENV_DENYLIST } from "./slides-runtime-install";

const COMMIT_V8 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const COMMIT_V9 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ZIP_PPTX_BYTES = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("mock-pptx")]);
const publicDns = async () => ["93.184.216.34"];

interface TarEntrySpec {
	readonly path: string;
	readonly content?: string | Buffer;
	readonly type?: "0" | "1" | "2" | "5";
	readonly linkname?: string;
}

function buildTarGz(entries: readonly TarEntrySpec[]): Buffer {
	const chunks: Buffer[] = [];
	for (const entry of entries) {
		const header = Buffer.alloc(512, 0);
		const body =
			entry.content === undefined
				? Buffer.alloc(0)
				: Buffer.isBuffer(entry.content)
					? entry.content
					: Buffer.from(entry.content, "utf8");
		header.write(entry.path, 0, Math.min(100, Buffer.byteLength(entry.path)), "utf8");
		header.write("0000644\0", 100, 8, "ascii");
		header.write("0000000\0", 108, 8, "ascii");
		header.write("0000000\0", 116, 8, "ascii");
		header.write(`${body.byteLength.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
		header.write("00000000000\0", 136, 12, "ascii");
		header.fill(0x20, 148, 156);
		header.write(entry.type ?? "0", 156, 1, "ascii");
		if (entry.linkname) header.write(entry.linkname, 157, 100, "utf8");
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		let sum = 0;
		for (const byte of header) sum += byte;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		chunks.push(header);
		if (body.byteLength > 0) {
			chunks.push(body);
			const rem = body.byteLength % 512;
			if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
		}
	}
	chunks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(chunks));
}

function makePptMasterTarGz(opts: {
	version: string;
	sponsors?: string;
	requirements?: string;
	extraScript?: string;
}): Buffer {
	const prefix = `hugohe3-ppt-master-${opts.version}/skills/ppt-master`;
	const entries: TarEntrySpec[] = [
		{
			path: `${prefix}/SKILL.md`,
			content: `---\nname: ppt-master\nversion: ${opts.version}\n---\n# PPT Master\n`,
		},
		{ path: `${prefix}/LICENSE`, content: "MIT License\n" },
		{ path: `${prefix}/SPONSORS.md`, content: opts.sponsors ?? "VALID-SPONSORS\n" },
		{ path: `${prefix}/SPONSORS_CN.md`, content: "赞助商\n" },
		{
			path: `${prefix}/requirements.txt`,
			content: opts.requirements ?? "python-pptx>=1.0.2\nPyMuPDF>=1.24.0\nPillow>=10.0.0\n",
		},
		{ path: `${prefix}/scripts/attribution_guard.py`, content: "# guard script\n" },
		{ path: `${prefix}/templates/default.svg`, content: "<svg/>" },
	];
	if (opts.extraScript)
		entries.push({ path: `${prefix}/scripts/${opts.extraScript}`, content: "print('v9')\n" });
	return buildTarGz(entries);
}

async function makeTestEnv(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(resolve(tmpdir(), "drone-slides-rt-"));
	const agentDir = resolve(root, "agent");
	await mkdir(agentDir, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const events: DroneEvent[] = [];
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: (ev) => events.push(ev),
	};
	return { root, agentDir, ctx, events };
}

function makeFetchForTarball(commitSha: string, tarball: Buffer): typeof fetch {
	return vi.fn(async (rawUrl: string | URL | Request) => {
		const url = String(rawUrl);
		if (url.includes("/commits/")) return new Response(JSON.stringify({ sha: commitSha }), { status: 200 });
		if (url.includes("/tarball/")) return new Response(new Uint8Array(tarball), { status: 200 });
		return new Response("Not found", { status: 404 });
	}) as unknown as typeof fetch;
}

function makeMockExec(opts: {
	readonly agentDir: string;
	readonly fitzFailCount?: number;
	readonly hasLibreOffice?: boolean;
}) {
	const paths = getSlidesRuntimePaths(opts.agentDir);
	let remainingFitzFails = opts.fitzFailCount ?? 0;
	const calls: Array<{ file: string; args: readonly string[] }> = [];
	const execImpl: SlidesExecFn = async (file, args, execOpts) => {
		calls.push({ file, args });
		if (file === "uv" && args[0] === "--version") return { exitCode: 0, stdout: "uv 0.6.0\n", stderr: "" };
		if (file === "soffice") {
			return opts.hasLibreOffice
				? { exitCode: 0, stdout: "LibreOffice 24.8\n", stderr: "" }
				: { exitCode: 1, stdout: "", stderr: "missing" };
		}
		if (file === "pdftoppm") return { exitCode: 0, stdout: "", stderr: "pdftoppm version 24.04\n" };
		if (file === "uv" && args[0] === "venv") {
			await mkdir(resolve(paths.venvPython, ".."), { recursive: true });
			await writeFile(paths.venvPython, "#!/bin/sh\n", "utf8");
			return { exitCode: 0, stdout: "", stderr: "" };
		}
		if (file === "uv" && args[0] === "pip" && args[1] === "install")
			return { exitCode: 0, stdout: "ok", stderr: "" };
		if (file === "uv" && args[0] === "pip" && args[1] === "uninstall") {
			remainingFitzFails = Math.max(0, remainingFitzFails - 1);
			return { exitCode: 0, stdout: "uninstalled", stderr: "" };
		}
		if (args[0] === "-c" && args[1]?.includes("find_spec('fitz')")) {
			return { exitCode: remainingFitzFails > 0 ? 1 : 0, stdout: "", stderr: "" };
		}
		if (args[0]?.endsWith("attribution_guard.py")) {
			const sponsorsPath = resolve(execOpts?.cwd ?? paths.skillDir, "SPONSORS.md");
			const text = existsSync(sponsorsPath) ? await readFile(sponsorsPath, "utf8") : "";
			return text.includes("VALID-SPONSORS")
				? { exitCode: 0, stdout: "ok", stderr: "" }
				: { exitCode: 78, stdout: "", stderr: "tampered" };
		}
		return { exitCode: 1, stdout: "", stderr: `unexpected: ${file}` };
	};
	return { execImpl, calls };
}

it("G1-AGPL: filters all denylisted packages and auto-uninstalls transitive fitz", async ({
	onTestFinished,
}) => {
	const rawReq = [
		"# core deps",
		"python-pptx>=1.0.2",
		"PyMuPDF[extra]>=1.24.0 ; python_version >= '3.10'",
		"FITZ==0.0.1.dev2",
		"PyMuPDF_Fonts>=1.0",
		"pymupdfb==1.24.0",
		"RapidOCR>=1.0",
		"rapidocr_onnxruntime>=1.3.0",
		"Flask[async]>=3.0",
		"Werkzeug>=3.0",
		"Pillow>=10.0.0",
	].join("\n");
	const filtered = filterRequirementsTxt(rawReq);
	expect(filtered.keptLines).toEqual(["python-pptx>=1.0.2", "Pillow>=10.0.0"]);
	expect(filtered.removedPackages).toEqual([...SLIDE_VENV_DENYLIST].sort());
	expect(filtered.filteredText.toLowerCase()).not.toMatch(/pymupdf|fitz|rapidocr|flask|werkzeug/u);

	const { agentDir, ctx } = await makeTestEnv(onTestFinished);
	const { execImpl, calls } = makeMockExec({ agentDir, fitzFailCount: 1 });
	const handlers = createSlidesRuntimeHandlers(ctx, {
		execImpl,
		fetchOpts: {
			fetchImpl: makeFetchForTarball(COMMIT_V8, makePptMasterTarGz({ version: "8.2.0" })),
			lookupImpl: publicDns,
		},
	});
	const status = await handlers.installRuntime();
	expect(status.installed).toBe(true);
	expect(status.venvReady).toBe(true);
	expect(status.agplClean).toBe(true);
	expect(calls.some((c) => c.file === "uv" && c.args[0] === "pip" && c.args[1] === "uninstall")).toBe(true);
});

it("G2-GUARD: installs verbatim with 0o600 lock and rolls back on attribution_guard exit 78", async ({
	onTestFinished,
}) => {
	const { agentDir, ctx } = await makeTestEnv(onTestFinished);
	const paths = getSlidesRuntimePaths(agentDir);
	const { execImpl } = makeMockExec({ agentDir, hasLibreOffice: true });
	const v8Handlers = createSlidesRuntimeHandlers(ctx, {
		execImpl,
		fetchOpts: {
			fetchImpl: makeFetchForTarball(COMMIT_V8, makePptMasterTarGz({ version: "8.2.0" })),
			lookupImpl: publicDns,
		},
	});
	const installed = await v8Handlers.installRuntime();
	expect(installed.guardStatus).toBe("ok");
	expect(installed.skillVersion).toBe("8.2.0");
	expect(installed.libreOffice.available).toBe(true);
	expect(existsSync(resolve(paths.skillDir, ".drone-source.json"))).toBe(false);
	if (process.platform !== "win32") {
		expect(lstatSync(paths.lockPath).mode & 0o777).toBe(0o600);
		expect(lstatSync(paths.filteredReqPath).mode & 0o777).toBe(0o600);
	}
	const tamperedHandlers = createSlidesRuntimeHandlers(ctx, {
		execImpl,
		fetchOpts: {
			fetchImpl: makeFetchForTarball(
				COMMIT_V9,
				makePptMasterTarGz({ version: "9.0.0", sponsors: "TAMPERED" }),
			),
			lookupImpl: publicDns,
		},
	});
	await expect(tamperedHandlers.upgradeRuntime()).rejects.toMatchObject({
		code: "ATTRIBUTION_GUARD_FAILED",
	});
	const afterRollback = await v8Handlers.getRuntimeStatus();
	expect(afterRollback.skillVersion).toBe("8.2.0");
	expect(afterRollback.guardStatus).toBe("ok");
	expect(await readFile(resolve(paths.skillDir, "SPONSORS.md"), "utf8")).toBe("VALID-SPONSORS\n");
});

it("G3-UPGRADE: preserves user templates byte-for-byte and skips pip install when filtered req unchanged", async ({
	onTestFinished,
}) => {
	const { root, agentDir, ctx } = await makeTestEnv(onTestFinished);
	const paths = getSlidesRuntimePaths(agentDir);
	const { execImpl, calls } = makeMockExec({ agentDir });
	const srcTemplate = resolve(root, "Lab Deck.pptx");
	await writeFile(srcTemplate, ZIP_PPTX_BYTES);

	const v8Handlers = createSlidesRuntimeHandlers(ctx, {
		execImpl,
		fetchOpts: {
			fetchImpl: makeFetchForTarball(COMMIT_V8, makePptMasterTarGz({ version: "8.2.0" })),
			lookupImpl: publicDns,
		},
	});
	await v8Handlers.installRuntime();
	const tpl = await v8Handlers.importTemplate({ sourcePath: srcTemplate });
	expect(tpl.name).toBe("lab-deck.pptx");
	expect(await v8Handlers.listTemplates()).toHaveLength(1);
	expect(calls.filter((c) => c.file === "uv" && c.args[1] === "install")).toHaveLength(1);

	const v9Handlers = createSlidesRuntimeHandlers(ctx, {
		execImpl,
		fetchOpts: {
			fetchImpl: makeFetchForTarball(
				COMMIT_V9,
				makePptMasterTarGz({ version: "9.0.0", extraScript: "v9_pipeline.py" }),
			),
			lookupImpl: publicDns,
		},
	});
	const upgraded = await v9Handlers.upgradeRuntime();
	expect(upgraded.skillVersion).toBe("9.0.0");
	expect(upgraded.installedCommit).toBe(COMMIT_V9);
	expect(existsSync(resolve(paths.skillDir, "scripts", "v9_pipeline.py"))).toBe(true);
	expect(calls.filter((c) => c.file === "uv" && c.args[1] === "install")).toHaveLength(1);
	expect((await readFile(resolve(paths.templatesDir, "lab-deck.pptx"))).equals(ZIP_PPTX_BYTES)).toBe(true);
});

it("rejects tar symlinks, hardlinks, traversal, absolute paths, and size/count limits", () => {
	const base = { path: "repo/skills/ppt-master/SKILL.md", content: "# ok" };
	expect(() =>
		extractPptMasterTarGz(
			buildTarGz([base, { path: "repo/skills/ppt-master/link", type: "2", linkname: "/etc/passwd" }]),
		),
	).toThrow(/symlink/iu);
	expect(() =>
		extractPptMasterTarGz(
			buildTarGz([base, { path: "repo/skills/ppt-master/hard", type: "1", linkname: "SKILL.md" }]),
		),
	).toThrow(/hardlink/iu);
	expect(() =>
		extractPptMasterTarGz(buildTarGz([base, { path: "repo/skills/ppt-master/../evil.txt", content: "x" }])),
	).toThrow(/traversal/iu);
	expect(() => extractPptMasterTarGz(buildTarGz([base, { path: "/etc/passwd", content: "x" }]))).toThrow(
		/absolute/iu,
	);
	expect(() =>
		extractPptMasterTarGz(
			buildTarGz([
				base,
				{ path: "repo/skills/ppt-master/a.txt", content: "1" },
				{ path: "repo/skills/ppt-master/b.txt", content: "2" },
			]),
			{ maxFiles: 2 },
		),
	).toThrow(/max file count/iu);
	expect(() =>
		extractPptMasterTarGz(
			buildTarGz([base, { path: "repo/skills/ppt-master/big.bin", content: Buffer.alloc(64) }]),
			{ maxFileBytes: 32 },
		),
	).toThrow(/max file size/iu);
});

it("rejects invalid template magic/symlinks and keeps getRuntimeStatus read-only", async ({
	onTestFinished,
}) => {
	const { root, agentDir, ctx } = await makeTestEnv(onTestFinished);
	const paths = getSlidesRuntimePaths(agentDir);
	const { execImpl } = makeMockExec({ agentDir });
	const handlers = createSlidesRuntimeHandlers(ctx, { execImpl });

	const status = await handlers.getRuntimeStatus();
	expect(status.installed).toBe(false);
	expect(status.guardStatus).toBe("not_installed");
	expect(existsSync(paths.privateDir)).toBe(false);

	const badMagic = resolve(root, "fake.pptx");
	await writeFile(badMagic, "NOT-A-ZIP");
	await expect(handlers.importTemplate({ sourcePath: badMagic })).rejects.toMatchObject({
		code: "INVALID_FILE",
	});

	const realGood = resolve(root, "good.pptx");
	const symGood = resolve(root, "sym.pptx");
	await writeFile(realGood, ZIP_PPTX_BYTES);
	if (process.platform !== "win32") {
		await symlink(realGood, symGood);
		await expect(handlers.importTemplate({ sourcePath: symGood })).rejects.toMatchObject({
			code: "INVALID_PATH",
		});
	}
});
