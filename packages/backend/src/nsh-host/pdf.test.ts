import { link, mkdtemp, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import { attachPdfRenderBridge, PDF_RENDER_TOPIC } from "../extensions/pdf-render-bridge";
import { createHostPdfRenderer } from "./daemon";
import { verifyWindowsStage, windowsShellPath } from "./private-dir";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const request = {
	path: "/example.pdf",
	pages: [1, 2],
	format: "png" as const,
	dpi: 100,
	quality: 0.85,
	maxEdgePx: 512,
	timeoutMs: 1000,
};

it("rejects oversized sources before issuing a native call", async () => {
	const dir = await mkdtemp(join(tmpdir(), "nsh-source-"));
	try {
		const path = join(dir, "oversized.pdf");
		await writeFile(path, "sample");
		await truncate(path, 64 * 1024 * 1024 + 1);
		const invoke = vi.fn();
		const answer = new Promise((resolve) => {
			attachPdfRenderBridge(
				{
					on(topic, handler) {
						if (topic === PDF_RENDER_TOPIC) handler({ ...request, v: 1, path, reply: resolve });
						return () => undefined;
					},
					emit: () => undefined,
				},
				dir,
				{ agentDir: () => dir, renderPdfPages: createHostPdfRenderer(() => invoke) },
			);
		});
		await expect(answer).resolves.toMatchObject({ ok: false, error: expect.stringContaining("64 MiB") });
		expect(invoke).not.toHaveBeenCalled();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it.each([
	"valid",
	"timeout",
	"symlink",
	"hardlink",
	"wrong path",
	"wrong size",
	"wrong page",
	"signature",
	"overflow",
	"missing",
])(
	"checks staged PDFs and cleans up on %s",
	async (mode) => {
		let dir = "";
		const render = createHostPdfRenderer(() => async (method, args, timeout) => {
			expect(method).toBe("os.renderPdfPages");
			expect(timeout).toBe(request.timeoutMs);
			expect(args).toEqual([{ ...request, outputDir: expect.any(String) }]);
			dir = (args[0] as { outputDir: string }).outputDir;
			expect(isAbsolute(dir)).toBe(true);
			if (process.platform !== "win32") expect((await stat(dir)).mode & 0o777).toBe(0o700);
			if (mode === "timeout") throw Error("timeout");
			const pages = [];
			for (const page of request.pages) {
				const path = join(dir, `page-${page}.png`);
				const target = join(dir, `target-${page}`);
				if (mode === "symlink" || mode === "hardlink") {
					await writeFile(target, png, { mode: 0o600 });
					await (mode === "symlink" ? symlink : link)(target, path);
				} else await writeFile(path, mode === "signature" ? Buffer.alloc(png.length) : png, { mode: 0o600 });
				pages.push({
					page: mode === "wrong page" ? 2 : page,
					mimeType: "image/png",
					width: 1,
					height: 1,
					path: mode === "wrong path" ? target : path,
					bytes: mode === "overflow" ? 4194305 : png.length + Number(mode === "wrong size"),
				});
			}
			return { totalPages: 2, pages: mode === "missing" ? [] : pages };
		});
		if (mode === "valid")
			expect((await render(request)).pages.map((p) => p.data)).toEqual([
				png.toString("base64"),
				png.toString("base64"),
			]);
		else await expect(render(request)).rejects.toThrow();
		expect(dir).toContain("drone-pdf-");
		await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
	},
	20000,
);

it("rejects redirected Windows system paths before spawning", () => {
	for (const root of [undefined, "relative", "D:\\alternate", "\\\\server\\share"]) {
		expect(() => windowsShellPath(root)).toThrow();
	}
	expect(windowsShellPath("C:\\WINDOWS")).toMatch(/^C:\\Windows\\System32\\/);
});

const user = "S-1-5-21-1-2-3-1001";
const directory = { count: 1, owner: user, sid: user, protected: true, type: 0, flags: 3, mask: 0x1f01ff };
const file = { ...directory, protected: false, flags: 16 };
const snapshot = { user, directory, files: [file] };

it("requires a protected single-user Windows ACL before rendering and inherited file access after", async () => {
	const read = vi
		.fn()
		.mockResolvedValueOnce({ ...snapshot, files: [] })
		.mockResolvedValueOnce(snapshot);
	await verifyWindowsStage("stage", true, [], read);
	await verifyWindowsStage("stage", false, [2], read);
	expect(read.mock.calls).toEqual([
		["stage", true, []],
		["stage", false, ["page-2.png"]],
	]);
});

it("allows an explicit file grant restricted to the same user", async () => {
	await verifyWindowsStage("stage", false, [1], async () => ({
		...snapshot,
		files: [{ ...file, flags: 0 }],
	}));
});

const administrators = "S-1-5-32-544";
const adminFile = { ...file, owner: administrators };

it("accepts inherited user-only access with the elevated token's default file owner", async () => {
	await verifyWindowsStage("stage", false, [1], async () => ({
		...snapshot,
		defaultOwner: administrators,
		files: [adminFile],
	}));
});

it.each([
	{ files: [adminFile] },
	{ defaultOwner: administrators, directory: { ...directory, owner: administrators } },
	{ defaultOwner: administrators, files: [{ ...adminFile, flags: 0 }] },
	{ defaultOwner: administrators, files: [{ ...adminFile, sid: administrators }] },
	{ defaultOwner: administrators, files: [{ ...adminFile, count: 2 }] },
	{ directory: null },
	{ directory: { ...directory, count: 0 } },
	{ directory: { ...directory, count: 2 } },
	{ directory: { ...directory, protected: false } },
	{ directory: { ...directory, flags: 19 } },
	{ directory: { ...directory, owner: "S-1-1-0" } },
	{ directory: { ...directory, sid: "S-1-1-0" } },
	{ directory: { ...directory, type: 1 } },
	{ directory: { ...directory, mask: 1 } },
	{ user: undefined },
	{ files: [] },
	{ files: [{ ...file, flags: 8 }] },
	{ files: [{ ...file, sid: "S-1-1-0" }] },
])("rejects unsafe Windows ACL readback %j", async (invalid) => {
	await expect(
		verifyWindowsStage("stage", false, [1], async () => ({ ...snapshot, ...invalid })),
	).rejects.toThrow();
});

it("validates page names before inspecting the staged files", async () => {
	const read = vi.fn();
	await expect(verifyWindowsStage("stage", false, [1.5], read)).rejects.toThrow("Invalid PDF page");
	expect(read).not.toHaveBeenCalled();
});

it("does not proceed on ACL readback failure", async () => {
	const read = vi.fn().mockRejectedValue(new Error("ACL unavailable"));
	await expect(verifyWindowsStage("stage", true, [], read)).rejects.toThrow("ACL unavailable");
	await expect(verifyWindowsStage("stage", false, [1], read)).rejects.toThrow("ACL unavailable");
});

it.runIf(process.platform !== "win32")(
	"returns native PNG directly without spawning sips when within maxEdgePx and byte budget",
	async () => {
		const render = createHostPdfRenderer(() => async (_, args) => {
			const path = join((args[0] as { outputDir: string }).outputDir, "page-1.png");
			await writeFile(path, png, { mode: 0o600 });
			return {
				totalPages: 1,
				pages: [{ page: 1, path, mimeType: "image/png", width: 1, height: 1, bytes: png.length }],
			};
		});
		const result = await render({ ...request, pages: [1], format: "jpeg", timeoutMs: 5000 });
		expect(result.pages[0]).toMatchObject({
			page: 1,
			mimeType: "image/png",
			bytes: png.length,
			data: png.toString("base64"),
		});
	},
);

it.runIf(process.platform === "win32")(
	"converts verified PNG bytes to JPEG on Windows",
	async () => {
		const render = createHostPdfRenderer(() => async (_, args) => {
			const path = join((args[0] as { outputDir: string }).outputDir, "page-1.png");
			await writeFile(path, png);
			return {
				totalPages: 1,
				pages: [{ page: 1, path, mimeType: "image/png", width: 1, height: 1, bytes: png.length }],
			};
		});
		const result = await render({ ...request, pages: [1], format: "jpeg", timeoutMs: 10000 });
		expect(Buffer.from(result.pages[0]?.data ?? "", "base64").readUInt16BE(0)).toBe(0xffd8);
	},
	30000,
);
