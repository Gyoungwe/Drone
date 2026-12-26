import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import type { SlideDeckRecord } from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it } from "vitest";
import type { NshHostContext } from "../types";
import {
	buildSvgToPptxArgs,
	exportDeckToNativePptx,
	normalizeExportOutputName,
	readZipEntries,
} from "./slides-export";
import { getSlidesRuntimePaths } from "./slides-runtime";
import { patchSlideSvg } from "./slides-svg-patch";

function makeCtx(agentDir: string, deckDir: string): NshHostContext {
	return {
		backend: {},
		agentDir,
		defaultCwd: deckDir,
		workspaceRoots: new Set([deckDir]),
		emitEvent: () => undefined,
	};
}

function makeDeck(deckDir: string): SlideDeckRecord {
	return {
		id: "deck-export-1",
		slug: "bio-talk",
		title: "Bio Talk",
		bindingMode: "standalone",
		workspaceCwd: deckDir,
		deckDir,
		sessionId: "s-1",
		aspectRatio: "16:9",
		generationMode: "quick",
		createdAt: Date.now(),
		updatedAt: Date.now(),
	};
}

it("assembles CLI args safely, detects roundtrip, and returns clear errors when runtime is missing", async ({
	onTestFinished,
}) => {
	const root = await realpath(await mkdtemp(resolve(tmpdir(), "drone-slides-exp-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const deckDir = join(root, "deck");
	await mkdir(join(deckDir, "svg_output"), { recursive: true });

	expect(normalizeExportOutputName(undefined, "bio-talk")).toBe("bio-talk.pptx");
	expect(normalizeExportOutputName("Final Deck v2", "bio-talk")).toBe("Final-Deck-v2.pptx");
	expect(() => normalizeExportOutputName("../escape.pptx", "bio-talk")).toThrow(/Invalid export outputName/);

	expect(
		buildSvgToPptxArgs({
			scriptPath: "/s/svg_to_pptx.py",
			deckDir: "/d",
			outputPath: "/d/exports/out.pptx",
			mode: "native",
			nativeChartsAndTables: true,
			pptxStructure: "flat",
		}),
	).toEqual([
		"/s/svg_to_pptx.py",
		"/d",
		"-o",
		"/d/exports/out.pptx",
		"--native-charts-and-tables",
		"--pptx-structure",
		"flat",
	]);

	// Missing runtime returns RUNTIME_NOT_INSTALLED
	await expect(
		exportDeckToNativePptx(makeCtx(agentDir, deckDir), makeDeck(deckDir), {}),
	).rejects.toMatchObject({
		code: "RUNTIME_NOT_INSTALLED",
	});

	// With mocked script + venv, detects analysis/roundtrip_manifest.json automatically
	const paths = getSlidesRuntimePaths(agentDir);
	await mkdir(join(paths.skillDir, "scripts"), { recursive: true });
	await writeFile(join(paths.skillDir, "scripts", "svg_to_pptx.py"), "# stub\n");
	await mkdir(resolve(paths.venvPython, ".."), { recursive: true });
	await writeFile(paths.venvPython, "#!/bin/sh\n");
	await mkdir(join(deckDir, "analysis"), { recursive: true });
	await writeFile(join(deckDir, "analysis", "roundtrip_manifest.json"), "{}");

	let capturedArgs: readonly string[] = [];
	const res = await exportDeckToNativePptx(
		makeCtx(agentDir, deckDir),
		makeDeck(deckDir),
		{},
		{
			execImpl: async (_file, args) => {
				capturedArgs = args;
				const outIdx = args.indexOf("-o");
				const outFile = args[outIdx + 1] ?? "";
				await writeFile(outFile, Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]));
				return { exitCode: 0, stdout: "Warning: minor font fallback\n", stderr: "" };
			},
		},
	);
	expect(capturedArgs).toContain("--roundtrip");
	expect(capturedArgs).toContain("--native-charts-and-tables");
	expect(res.mode).toBe("roundtrip");
	expect(res.relativePath).toBe("exports/bio-talk.pptx");
	expect(res.warnings).toEqual(["Warning: minor font fallback"]);
});

it("P2-2: readZipEntries enforces entryFilter and maxEntryBytes against oversized ZIP entries", async () => {
	const { deflateRawSync } = await import("node:zlib");
	const makeStoredZip = (files: ReadonlyArray<readonly [string, Buffer, boolean]>) => {
		const locals: Buffer[] = [];
		const centrals: Buffer[] = [];
		let offset = 0;
		for (const [name, raw, deflate] of files) {
			const nameBuf = Buffer.from(name, "utf8");
			const payload = deflate ? deflateRawSync(raw) : raw;
			const lh = Buffer.alloc(30 + nameBuf.length);
			lh.writeUInt32LE(0x04034b50, 0);
			lh.writeUInt16LE(deflate ? 8 : 0, 8);
			lh.writeUInt32LE(payload.length, 18);
			lh.writeUInt32LE(raw.length, 22);
			lh.writeUInt16LE(nameBuf.length, 26);
			nameBuf.copy(lh, 30);
			locals.push(lh, payload);
			const cd = Buffer.alloc(46 + nameBuf.length);
			cd.writeUInt32LE(0x02014b50, 0);
			cd.writeUInt16LE(deflate ? 8 : 0, 10);
			cd.writeUInt32LE(payload.length, 20);
			cd.writeUInt32LE(raw.length, 24);
			cd.writeUInt16LE(nameBuf.length, 28);
			cd.writeUInt32LE(offset, 42);
			nameBuf.copy(cd, 46);
			centrals.push(cd);
			offset += lh.length + payload.length;
		}
		const cdBuf = Buffer.concat(centrals);
		const eocd = Buffer.alloc(22);
		eocd.writeUInt32LE(0x06054b50, 0);
		eocd.writeUInt32LE(cdBuf.length, 12);
		eocd.writeUInt32LE(offset, 16);
		return Buffer.concat([...locals, cdBuf, eocd]);
	};

	const zipBuf = makeStoredZip([
		["ppt/slides/slide1.xml", Buffer.from("<a:tbl/>"), true],
		["ppt/media/huge.png", Buffer.alloc(4096, 0x41), true],
		["ppt/slides/slide2.xml", Buffer.alloc(8192, 0x42), true],
	]);

	const filtered = readZipEntries(zipBuf, {
		entryFilter: /^ppt\/slides\/slide\d+\.xml$/iu,
		maxEntryBytes: 1024,
	});
	expect(filtered.has("ppt/slides/slide1.xml")).toBe(true);
	expect(filtered.has("ppt/media/huge.png")).toBe(false);
	// slide2.xml exceeds maxEntryBytes (1024) and is safely skipped without crashing
	expect(filtered.has("ppt/slides/slide2.xml")).toBe(false);
});

const REAL_AGENT_DIR =
	process.env.DRONE_REAL_PPT_MASTER_AGENT_DIR ?? join(userInfo().homedir, ".pi", "agent");
const REAL_PATHS = getSlidesRuntimePaths(REAL_AGENT_DIR);
const HAS_REAL_RUNTIME =
	existsSync(join(REAL_PATHS.skillDir, "scripts", "svg_to_pptx.py")) && existsSync(REAL_PATHS.venvPython);

it.skipIf(!HAS_REAL_RUNTIME)(
	"exports real native PPTX with <p:txBody>, <a:tbl>, <c:chart>, and <m:oMath> via local ppt-master venv",
	async ({ onTestFinished }) => {
		const root = await realpath(await mkdtemp(resolve(tmpdir(), "drone-slides-real-pptx-")));
		onTestFinished(() => rm(root, { recursive: true, force: true }));
		const deckDir = join(root, "deck");
		await mkdir(join(deckDir, "svg_output"), { recursive: true });

		const baseSvg = [
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" width="1280" height="720">',
			'  <rect id="bg" x="0" y="0" width="1280" height="720" fill="#FFFFFF"/>',
			'  <text id="slide-title" x="60" y="80" font-size="36" font-weight="bold" fill="#173B57">Native Export Verification</text>',
			"</svg>",
		].join("\n");

		const patched = patchSlideSvg(baseSvg, [
			{
				op: "insert",
				kind: "table",
				elementId: "native-tbl",
				bbox: { x: 60, y: 120, w: 520, h: 200 },
				nativeJson: {
					columns: ["Gene", "Fold Change"],
					rows: [
						["TP53", "2.4x"],
						["BRCA1", "1.8x"],
					],
				},
			},
			{
				op: "insert",
				kind: "chart",
				elementId: "native-cht",
				bbox: { x: 640, y: 120, w: 560, h: 320 },
				nativeJson: {
					type: "column",
					title: "Expression Levels",
					categories: ["Ctrl", "Treat"],
					series: [{ name: "Cohort A", values: [14, 28] }],
				},
			},
			{
				op: "insert",
				kind: "formula",
				elementId: "native-eq",
				bbox: { x: 60, y: 400, w: 520, h: 120 },
				nativeJson: {
					latex: "\\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}",
					display: "block",
					font_size: 36,
					color: "#173B57",
					align: "center",
				},
			},
		]);

		await writeFile(join(deckDir, "svg_output", "slide_01_native.svg"), patched.svg, "utf8");

		const result = await exportDeckToNativePptx(makeCtx(REAL_AGENT_DIR, deckDir), makeDeck(deckDir), {
			mode: "native",
			nativeChartsAndTables: true,
		});

		expect(result.ok).toBe(true);
		expect(result.fileSizeBytes).toBeGreaterThan(1000);
		expect(result.nativeObjects.tables).toBeGreaterThanOrEqual(1);
		expect(result.nativeObjects.charts).toBeGreaterThanOrEqual(1);
		expect(result.nativeObjects.formulas).toBeGreaterThanOrEqual(1);

		const zip = readZipEntries(await import("node:fs").then((m) => m.readFileSync(result.outputPath)));
		const slideXml = zip.get("ppt/slides/slide1.xml")?.toString("utf8") ?? "";
		expect(slideXml).toContain("<p:txBody>");
		expect(slideXml).toContain("<a:tbl");
		expect(slideXml).toContain("<c:chart");
		expect(slideXml).toContain("<m:oMath");
	},
	60_000,
);
