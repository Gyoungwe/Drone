import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { auditHtmlAssetPolicy, generateCspNonce } from "../asset-policy";
import { SidecarSupervisor } from "../supervisor";
import { readOfflinePdfjsAsset, tryServeOfflinePdfjsRoute } from "./offline-pdfjs-assets";
import { renderViewerHtml } from "./viewer-html";

const EXTERNAL_CDN_RE =
	/https?:\/\/(?:cdn\.|fonts\.googleapis\.com|fonts\.gstatic\.com|esm\.sh|unpkg\.com|cdnjs\.cloudflare\.com)|pdfjs-dist@3\./iu;

async function authSession(supervisor: SidecarSupervisor, instanceId: string, bootstrapUrl: string) {
	const origin = new URL(bootstrapUrl).origin;
	const issued = supervisor.issueBootstrapTicket(instanceId);
	const res = await fetch(`${origin}/api/session`, {
		method: "POST",
		headers: {
			Origin: origin,
			"Sec-Fetch-Site": "same-origin",
			"Content-Type": "application/json",
			"X-Drone-CSRF": issued.csrfToken,
			"X-Drone-Instance": instanceId,
		},
		body: JSON.stringify({ ticket: issued.ticket, csrfToken: issued.csrfToken }),
	});
	expect(res.status).toBe(200);
	const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
	return {
		origin,
		csrf: issued.csrfToken,
		cookie,
		headers: {
			Origin: origin,
			"Sec-Fetch-Site": "same-origin",
			"Content-Type": "application/json",
			Cookie: cookie,
			"X-Drone-CSRF": issued.csrfToken,
			"X-Drone-Instance": instanceId,
		},
	};
}

async function seedCitationsFixture(root: string) {
	await writeFile(
		join(root, "extraction.json"),
		JSON.stringify({
			references: [
				{ id: "ref1", title: "Urban Sleep", authors: ["Doe J"], year: 2024, doi: "10.1/a" },
				{ id: "ref2", title: "Missing Fulltext", authors: ["Lee K"], year: 2023 },
			],
			citations: [
				{
					reference_ids: ["ref1"],
					snippets: ["Sleep improved by 18%."],
					attributed_points: [{ text: "Sleep improves by 18%", snippet_index: 0 }],
				},
			],
		}),
	);
	await writeFile(
		join(root, "verification.json"),
		JSON.stringify([
			{
				ref_id: "ref1",
				status: "CORRECT",
				matched_source: "CrossRef",
				matched_fields: { title: "Urban Sleep" },
			},
			{ ref_id: "ref2", status: "MAJOR_INCONSISTENCY", discrepancies: ["Missing DOI"] },
		]),
	);
	await writeFile(join(root, "manuscript.pdf"), "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
}

async function seedDatasetFixture(root: string) {
	await writeFile(join(root, "p1.pdf"), "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
	await writeFile(join(root, "p2.xml"), "<article><p>EGFR IC50 = 3.2 nM</p></article>");
	await writeFile(join(root, "s1.csv"), "Gene,IC50\nTP53,45\nBRCA1,12.5\n");
	await writeFile(
		join(root, "curated.json"),
		JSON.stringify({
			status: "OK",
			answer: [
				{
					gene: "BRCA1",
					ic50: 12.5,
					provenance: {
						file_path: "p1.pdf",
						page_number: 2,
						target_text: "BRCA1 IC50 was 12.5 nM",
						box: [0.1, 0.2, 0.5, 0.25],
						figure_box: [0.15, 0.4, 0.85, 0.7],
						fields: { ic50: { page_number: 2, box: [0.3, 0.2, 0.45, 0.24] } },
					},
				},
				{ gene: "EGFR", ic50: 3.2, provenance: { file_path: "p2.xml", target_text: "EGFR IC50 = 3.2 nM" } },
				{
					gene: "TP53",
					ic50: 45,
					provenance: {
						file_path: "s1.csv",
						table_locator: { sheet_name: "Sheet1", row_index: 2, cell_coordinates: "B2" },
					},
				},
				{ gene: "MYC", ic50: 99 },
			],
		}),
	);
}

it("renders Citations and Dataset HTML with 0 external CDNs, 0 pdfjs-dist@3, and full UI tabs/hooks", () => {
	const nonce = generateCspNonce();
	const citHtml = renderViewerHtml({ viewId: "citations", instanceId: "inst-cit", nonce, csrfToken: "c1" });
	const dsHtml = renderViewerHtml({ viewId: "dataset", instanceId: "inst-ds", nonce, csrfToken: "c2" });

	for (const html of [citHtml, dsHtml]) {
		expect(html).not.toMatch(EXTERNAL_CDN_RE);
		expect(html).not.toContain("pdfjs-dist");
		expect(auditHtmlAssetPolicy(html)).toEqual([]);
		expect(html).toContain("/_assets/pdfjs/pdf.min.mjs");
		expect(html).toContain("/_assets/pdfjs/pdf.worker.min.mjs");
		expect(html).toContain(`nonce="${nonce}"`);
	}
	for (const token of [
		"BIBLIOGRAPHY",
		"CLAIMS",
		"cit-diff-tbl",
		"cit-rev-btn",
		"/api/upload-reference-pdf",
		"cit-pdf-scroll",
		"cit-bbox-box",
	]) {
		expect(citHtml).toContain(token);
	}
	for (const token of [
		"Data Table",
		"Pipeline",
		"Papers",
		"/api/export.xlsx",
		"ds-prov-card",
		"ds-bbox-box",
		"ds-fig-box",
		"ds-xml-pre",
		"ds-cell-hit",
		"Verify sources",
	]) {
		expect(dsHtml).toContain(token);
	}
});

it("serves verified local pdfjs-dist v6+ assets and blocks path traversal and symlinks", async ({
	onTestFinished,
}) => {
	const main = await readOfflinePdfjsAsset("pdf.min.mjs");
	const worker = await readOfflinePdfjsAsset("pdf.worker.min.mjs");
	expect(main.mimeType).toBe("application/javascript; charset=utf-8");
	expect(worker.mimeType).toBe("application/javascript; charset=utf-8");
	expect(main.version.startsWith("6.")).toBe(true);
	expect(main.content.length).toBeGreaterThan(100_000);
	expect(worker.content.length).toBeGreaterThan(100_000);

	for (const badPath of [
		"/_assets/pdfjs/../package.json",
		"/_assets/pdfjs/%2e%2e%2fpackage.json",
		"/_assets/pdfjs/%20pdf.min.mjs",
		"/_assets/pdfjs/sub/pdf.min.mjs",
		"/_assets/pdfjs/..%5cpdf.min.mjs",
		"/_assets/pdfjs/unknown.mjs",
	]) {
		await expect(tryServeOfflinePdfjsRoute(badPath)).rejects.toThrow();
	}

	const dir = await mkdtemp(join(tmpdir(), "drone-pdfjs-sym-"));
	const other = await mkdtemp(join(tmpdir(), "drone-pdfjs-out-"));
	onTestFinished(async () => {
		await rm(dir, { recursive: true, force: true });
		await rm(other, { recursive: true, force: true });
	});
	await writeFile(join(other, "evil.mjs"), "alert(1)");
	await symlink(join(other, "evil.mjs"), join(dir, "pdf.min.mjs"));
	await expect(readOfflinePdfjsAsset("pdf.min.mjs", dir)).rejects.toThrow();
});

it("Citations Viewer: serves /_assets/pdfjs/*, persists tab/reviewed, and resolves manuscript PDF", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-cit-w2b-a-"));
	const supervisor = new SidecarSupervisor({ baseDataDir: join(root, ".sidecars") });
	onTestFinished(async () => {
		await supervisor.disposeAll();
		await rm(root, { recursive: true, force: true });
	});
	await seedCitationsFixture(root);
	const opened = await supervisor.open({ pluginKey: "builtin:literature", viewId: "citations", cwd: root });
	const loadPayload = {
		extractionPath: "extraction.json",
		verificationPath: "verification.json",
		manuscriptPath: "manuscript.pdf",
	};
	expect(
		(await supervisor.action({ instanceId: opened.instanceId, action: "load_audit", payload: loadPayload }))
			.ok,
	).toBe(true);
	const session = await authSession(supervisor, opened.instanceId, opened.url ?? "");

	expect((await fetch(`${session.origin}/_assets/pdfjs/pdf.min.mjs`)).status).toBe(401);
	expect(
		(
			await fetch(`${session.origin}/_assets/pdfjs/%2e%2e%2fpackage.json`, {
				headers: { Cookie: session.cookie },
			})
		).status,
	).toBe(403);
	const pdfjsRes = await fetch(`${session.origin}/_assets/pdfjs/pdf.min.mjs`, {
		headers: { Cookie: session.cookie },
	});
	expect(pdfjsRes.status).toBe(200);
	expect(pdfjsRes.headers.get("content-type")).toContain("application/javascript");
	expect(pdfjsRes.headers.get("content-security-policy")).toContain("default-src 'none'");

	const postMut = async (body: Record<string, unknown>) =>
		(
			await fetch(`${session.origin}/api/mutate`, {
				method: "POST",
				headers: session.headers,
				body: JSON.stringify(body),
			})
		).json();
	expect(
		((await postMut({ action: "set_tab", tab: "CLAIMS" })) as { data: { activeTab: string } }).data.activeTab,
	).toBe("CLAIMS");
	const rev = (await postMut({ action: "set_reviewed", kind: "reference", key: "ref1", reviewed: true })) as {
		data: { reviewed: { references: Record<string, { finding: string }> } };
	};
	expect(rev.data.reviewed.references.ref1?.finding).toContain("Urban Sleep");
	const pdfArt = (await postMut({ action: "resolve_pdf", kind: "manuscript" })) as {
		data: { isPdf: boolean; artifactUrl: string };
	};
	expect(pdfArt.data.isPdf).toBe(true);
	const artFetch = await fetch(`${session.origin}${pdfArt.data.artifactUrl}`, {
		headers: { Cookie: session.cookie },
	});
	expect(artFetch.status).toBe(200);
	expect(await artFetch.text()).toContain("%PDF-1.7");
});

it("Citations Viewer: validates reference PDF upload magic/refId and never auto-sends review", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-cit-w2b-b-"));
	const supervisor = new SidecarSupervisor({ baseDataDir: join(root, ".sidecars") });
	onTestFinished(async () => {
		await supervisor.disposeAll();
		await rm(root, { recursive: true, force: true });
	});
	await seedCitationsFixture(root);
	const opened = await supervisor.open({ pluginKey: "builtin:literature", viewId: "citations", cwd: root });
	await supervisor.action({
		instanceId: opened.instanceId,
		action: "load_audit",
		payload: { extractionPath: "extraction.json" },
	});
	const session = await authSession(supervisor, opened.instanceId, opened.url ?? "");
	const upload = (refId: string, bytes: string) =>
		fetch(`${session.origin}/api/upload-reference-pdf`, {
			method: "POST",
			headers: session.headers,
			body: JSON.stringify({ refId, dataBase64: Buffer.from(bytes).toString("base64") }),
		});

	expect((await upload("ref2", "NOT_A_PDF")).status).toBe(400);
	expect((await upload("../escape", "%PDF-1.7\n")).status).toBe(400);
	// Reject prototype pollution body on /api/mutate and invalid base64 on upload
	expect(
		(
			await fetch(`${session.origin}/api/mutate`, {
				method: "POST",
				headers: session.headers,
				body: '{"__proto__":{"polluted":true},"action":"set_tab","tab":"CLAIMS"}',
			})
		).status,
	).toBe(400);
	expect(
		(
			await fetch(`${session.origin}/api/upload-reference-pdf`, {
				method: "POST",
				headers: session.headers,
				body: JSON.stringify({ refId: "ref2", dataBase64: "!!!not-base64!!!" }),
			})
		).status,
	).toBe(400);
	const okUp = await upload("ref2", "%PDF-1.7\n%ok\n");
	expect(okUp.status).toBe(200);
	const upJson = (await okUp.json()) as { data: { trigger: string; artifactUrl: string } };
	expect(upJson.data.trigger).toBe("Citation Audit Trigger");
	expect(upJson.data.artifactUrl).toMatch(/^\/api\/artifacts\/art_/u);
	expect(supervisor.getReviewMessages(opened.instanceId)).toHaveLength(0);
});

it("Dataset Viewer: inspects PDF [0,1] bbox + figure box, XML, CSV table_locator, unverified row, and serves .xlsx", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-ds-w2b-"));
	const supervisor = new SidecarSupervisor({ baseDataDir: join(root, ".sidecars") });
	onTestFinished(async () => {
		await supervisor.disposeAll();
		await rm(root, { recursive: true, force: true });
	});
	await seedDatasetFixture(root);
	const opened = await supervisor.open({ pluginKey: "builtin:compute", viewId: "dataset", cwd: root });
	expect(
		(
			await supervisor.action({
				instanceId: opened.instanceId,
				action: "open_run",
				payload: { dataFile: "curated.json" },
			})
		).ok,
	).toBe(true);
	const session = await authSession(supervisor, opened.instanceId, opened.url ?? "");

	type ProvDto = {
		kind: string;
		verified: boolean;
		boxes: number[][];
		figureBoxes: number[][];
		artifactUrl?: string;
		xmlContent?: string;
		tableLocator?: { cell_coordinates?: string };
		tablePreview?: { rows: Array<{ cells: string[] }> };
	};
	const inspect = async (rowId: string, field?: string): Promise<ProvDto> => {
		const res = await fetch(`${session.origin}/api/mutate`, {
			method: "POST",
			headers: session.headers,
			body: JSON.stringify({ action: "inspect_provenance", rowId, field }),
		});
		expect(res.status).toBe(200);
		return ((await res.json()) as { data: ProvDto }).data;
	};

	const pdfProv = await inspect("row-1", "ic50");
	expect(pdfProv).toMatchObject({ kind: "pdf", verified: true });
	const protoProv = await inspect("row-1", "toString");
	expect((protoProv as { value?: unknown }).value).toBeUndefined();
	expect(pdfProv.boxes).toContainEqual([0.3, 0.2, 0.45, 0.24]);
	expect(pdfProv.figureBoxes).toContainEqual([0.15, 0.4, 0.85, 0.7]);
	expect(
		(await fetch(`${session.origin}${pdfProv.artifactUrl ?? ""}`, { headers: { Cookie: session.cookie } }))
			.status,
	).toBe(200);

	const xmlProv = await inspect("row-2");
	expect(xmlProv.kind).toBe("xml");
	expect(xmlProv.xmlContent).toContain("<article>");
	expect((await inspect("row-3")).tableLocator?.cell_coordinates).toBe("B2");
	expect((await inspect("row-3")).tablePreview?.rows[0]?.cells).toEqual(["TP53", "45"]);
	expect((await inspect("row-4")).verified).toBe(false);

	const xlsxRes = await fetch(`${session.origin}/api/export.xlsx`, { headers: { Cookie: session.cookie } });
	expect(xlsxRes.status).toBe(200);
	expect(xlsxRes.headers.get("content-type")).toBe(
		"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	);
	const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
	expect(xlsxBuf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);
	const rpcXlsx = await supervisor.action({ instanceId: opened.instanceId, action: "export_xlsx" });
	expect((rpcXlsx.data as { bytes: number }).bytes).toBe(xlsxBuf.length);
});
