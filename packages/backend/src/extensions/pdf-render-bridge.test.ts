import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeHarnessExtension } from "./harness";
import { HostEventHub } from "./host-events";
import {
	attachPdfRenderBridge,
	PDF_RENDER_BRAND,
	PDF_RENDER_MAX_PAGE_BYTES,
	PDF_RENDER_TOPIC,
	type PdfPageRenderReply,
} from "./pdf-render-bridge";

const tempRoots: string[] = [];

afterEach(() => {
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	tempRoots.push(dir);
	return dir;
}

function createBus() {
	const handlers = new Map<string, Set<(data: unknown) => void>>();
	return {
		emit(channel: string, data: unknown) {
			for (const handler of handlers.get(channel) ?? []) handler(data);
		},
		on(channel: string, handler: (data: unknown) => void) {
			const set = handlers.get(channel) ?? new Set();
			set.add(handler);
			handlers.set(channel, set);
			return () => set.delete(handler);
		},
	};
}

function emitRender(bus: ReturnType<typeof createBus>, payload: Record<string, unknown>): unknown[] {
	const answers: unknown[] = [];
	bus.emit(
		PDF_RENDER_TOPIC,
		Object.freeze({ v: 1, ...payload, reply: (value: unknown) => answers.push(value) }),
	);
	return answers;
}

function startHarnessSession(
	deps: Parameters<typeof makeHarnessExtension>[0],
	kind: "main" | "bot",
	cwd: string,
) {
	const events = createBus();
	const lifecycle = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = {
		events,
		registerTool: () => undefined,
		on: (event: string, handler: (event: unknown, ctx: unknown) => void) => lifecycle.set(event, handler),
	};
	(makeHarnessExtension(deps, kind) as { factory: (api: never) => void }).factory(pi as never);
	lifecycle.get("session_start")?.(
		{},
		{ cwd, sessionManager: { getSessionId: () => "s1", getBranch: () => [] } },
	);
	return events;
}

const okImg = (page: number, label = "ok") => ({
	page,
	mimeType: "image/jpeg" as const,
	data: Buffer.from(label).toString("base64"),
	width: 900,
	height: 1200,
	bytes: Buffer.byteLength(label),
});

describe("pdf-render-bridge contract", () => {
	it("answers a valid request with a branded PdfPageRenderReply and deduplicates pages", async () => {
		const workspace = makeTempDir("drone-pdf-ws-");
		const pdfPath = join(workspace, "paper.pdf");
		writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
		const renderPdfPages = vi.fn(async (params) => ({
			totalPages: 12,
			pages: params.pages.map((page: number) => okImg(page, "fake-jpeg-bytes")),
		}));

		const bus = createBus();
		const detach = attachPdfRenderBridge(bus, workspace, {
			renderPdfPages,
			agentDir: () => makeTempDir("drone-pdf-agent-"),
		});
		const [promise] = emitRender(bus, {
			path: pdfPath,
			pages: [1, 3, 1],
			dpi: 150,
			maxEdgePx: 1568,
			format: "jpeg",
			quality: 0.85,
		});
		const reply = (await promise) as PdfPageRenderReply;
		expect(reply[PDF_RENDER_BRAND]).toBe(true);
		expect(reply.v).toBe(1);
		expect(reply.ok).toBe(true);
		expect(reply.totalPages).toBe(12);
		expect(reply.pages?.map((p) => p.page)).toEqual([1, 3]);
		expect(renderPdfPages).toHaveBeenCalledOnce();
		detach();
	});
});

describe("pdf-render-bridge security gates", () => {
	it("rejects >4 pages, out-of-range DPI, non-.pdf files, and path traversal", async () => {
		const workspace = makeTempDir("drone-pdf-ws-");
		const outside = makeTempDir("drone-pdf-outside-");
		const fakeAgent = makeTempDir("drone-pdf-agent-");
		const validPdf = join(workspace, "valid.pdf");
		const txtFile = join(workspace, "notes.txt");
		const outsidePdf = join(outside, "secret.pdf");
		const symlinkEscape = join(workspace, "escape.pdf");
		const authJson = join(fakeAgent, "auth.json");
		writeFileSync(validPdf, "%PDF-1.4\n");
		writeFileSync(txtFile, "not a pdf");
		writeFileSync(outsidePdf, "%PDF-1.4\n");
		writeFileSync(authJson, '{"token":"secret"}');
		symlinkSync(outsidePdf, symlinkEscape);

		const renderPdfPages = vi.fn(async () => ({ totalPages: 1, pages: [] }));
		const bus = createBus();
		attachPdfRenderBridge(bus, workspace, { renderPdfPages, agentDir: () => fakeAgent });

		const cases: Array<[string, Record<string, unknown>, RegExp]> = [
			["more than 4 pages", { path: validPdf, pages: [1, 2, 3, 4, 5], dpi: 150 }, /1\.\.4/],
			["DPI too high", { path: validPdf, pages: [1], dpi: 300 }, /dpi/i],
			["DPI too low", { path: validPdf, pages: [1], dpi: 36 }, /dpi/i],
			["non-.pdf file", { path: txtFile, pages: [1], dpi: 150 }, /\.pdf/i],
			["outside allowed root", { path: outsidePdf, pages: [1], dpi: 150 }, /outside allowed/i],
			["symlink escape", { path: symlinkEscape, pages: [1], dpi: 150 }, /outside allowed/i],
			["agent auth.json", { path: authJson, pages: [1], dpi: 150 }, /\.pdf/i],
		];

		for (const [name, payload, expectedError] of cases) {
			const [promise] = emitRender(bus, payload);
			const reply = (await promise) as PdfPageRenderReply;
			expect(reply[PDF_RENDER_BRAND], name).toBe(true);
			expect(reply.ok, name).toBe(false);
			expect(reply.error, name).toMatch(expectedError);
		}
		expect(renderPdfPages).not.toHaveBeenCalled();
	});

	it("rejects rendered page payloads exceeding 4 MiB", async () => {
		const workspace = makeTempDir("drone-pdf-ws-");
		const pdfPath = join(workspace, "huge-page.pdf");
		writeFileSync(pdfPath, "%PDF-1.4\n");
		const oversizedBase64 = Buffer.alloc(PDF_RENDER_MAX_PAGE_BYTES + 64, 0x41).toString("base64");
		const bus = createBus();
		attachPdfRenderBridge(bus, workspace, {
			agentDir: () => makeTempDir("drone-pdf-agent-"),
			renderPdfPages: async () => ({
				totalPages: 1,
				pages: [
					{
						page: 1,
						mimeType: "image/png",
						data: oversizedBase64,
						width: 2048,
						height: 2048,
						bytes: PDF_RENDER_MAX_PAGE_BYTES + 64,
					},
				],
			}),
		});

		const [promise] = emitRender(bus, { path: pdfPath, pages: [1], format: "png" });
		const reply = (await promise) as PdfPageRenderReply;
		expect(reply[PDF_RENDER_BRAND]).toBe(true);
		expect(reply.ok).toBe(false);
		expect(reply.error).toMatch(/4 MiB/);
	});
});

describe("pdf-render-bridge allowed roots and harness integration", () => {
	it("allows ~/.pi/agent/drone/ evidence cache while rejecting ~/.pi/agent/ siblings", async () => {
		const workspace = makeTempDir("drone-pdf-ws-");
		const fakeAgent = makeTempDir("drone-pdf-agent-");
		const droneEvidenceDir = join(fakeAgent, "drone", "evidence");
		mkdirSync(droneEvidenceDir, { recursive: true });
		const allowedPdf = join(droneEvidenceDir, "cached.pdf");
		const siblingPdf = join(fakeAgent, "private.pdf");
		writeFileSync(allowedPdf, "%PDF-1.4\n");
		writeFileSync(siblingPdf, "%PDF-1.4\n");

		const bus = createBus();
		attachPdfRenderBridge(bus, workspace, {
			agentDir: () => fakeAgent,
			renderPdfPages: async () => ({ totalPages: 1, pages: [okImg(1)] }),
		});

		const [okPromise] = emitRender(bus, { path: allowedPdf, pages: [1] });
		expect(((await okPromise) as PdfPageRenderReply).ok).toBe(true);

		const [deniedPromise] = emitRender(bus, { path: siblingPdf, pages: [1] });
		const denied = (await deniedPromise) as PdfPageRenderReply;
		expect(denied.ok).toBe(false);
		expect(denied.error).toMatch(/outside allowed/i);
	});

	it("leaves request unanswered when harness has no pdfRender callback (allows CLI fallback)", () => {
		const workspace = makeTempDir("drone-pdf-ws-");
		const events = startHarnessSession({ hostEvents: new HostEventHub() }, "main", workspace);
		expect(emitRender(events, { path: join(workspace, "paper.pdf"), pages: [1] })).toEqual([]);
	});

	it("attaches pdf-render-bridge in both main and bot harness sessions when configured", async () => {
		const workspace = makeTempDir("drone-pdf-ws-");
		const pdfPath = join(workspace, "bot-paper.pdf");
		writeFileSync(pdfPath, "%PDF-1.4\n");
		const pdfRender = {
			agentDir: () => makeTempDir("drone-pdf-agent-"),
			renderPdfPages: async () => ({ totalPages: 3, pages: [okImg(2, "bot-img")] }),
		};
		for (const kind of ["main", "bot"] as const) {
			const events = startHarnessSession({ hostEvents: new HostEventHub(), pdfRender }, kind, workspace);
			const [promise] = emitRender(events, { path: pdfPath, pages: [2] });
			const reply = (await promise) as PdfPageRenderReply;
			expect(reply[PDF_RENDER_BRAND]).toBe(true);
			expect(reply.ok).toBe(true);
			expect(reply.pages?.[0]?.page).toBe(2);
		}
	});
});
