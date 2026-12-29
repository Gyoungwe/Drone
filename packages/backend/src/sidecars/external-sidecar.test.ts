import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { auditHtmlAssetPolicy } from "./asset-policy";
import {
	ExternalSidecarRunner,
	readAndValidateExternalServerInfo,
	validateExternalSidecarEntrypoint,
} from "./external-runner";
import { findDisallowedExternalAssetUrls, rewriteAndAssertExternalSidecarHtml } from "./html-rewriter";
import { SidecarSupervisor } from "./supervisor";

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

const MOCK_EXTERNAL_SIDECAR_CJS = `
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
const dataDir = process.env.PLUGIN_DATA;
if (process.argv.includes("--ignore-sigterm")) process.on("SIGTERM", () => {});
const server = http.createServer((req, res) => {
  if (req.headers["x-sidecar-token"] !== token) {
    res.writeHead(403, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "bad token" }));
  }
  if (req.url === "/api/env-check") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ hasSecret: Boolean(process.env.DRONE_TEST_SECRET_CANARY) }));
  }
  if (req.url === "/api/ping" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, echo: Buffer.concat(chunks).toString("utf8") }));
    });
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(\`<!doctype html><html><head>
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600">
    <script src="https://cdn.jsdelivr.net/npm/pdfjs-dist@3.4.120/build/pdf.min.js"></script>
    <script src="https://cdn.sheetjs.com/xlsx-0.20.0/package/dist/xlsx.full.min.js"></script>
  </head><body>
    <h1>Mock 3D Viewer</h1>
    <script>const w = "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.4.120/build/pdf.worker.min.js";</script>
  </body></html>\`);
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  fs.writeFileSync(
    path.join(dataDir, "server_info.json"),
    JSON.stringify({ host: "127.0.0.1", port: addr.port, pid: process.pid, token })
  );
});
`;

async function exchangeCookie(supervisor: SidecarSupervisor, instanceId: string, bootstrapUrl: string) {
	const origin = new URL(bootstrapUrl).origin;
	const issued = supervisor.issueBootstrapTicket(instanceId);
	const sessRes = await fetch(`${origin}/api/session`, {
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
	const cookie = sessRes.headers.get("set-cookie")?.split(";")[0] ?? "";
	return { origin, csrf: issued.csrfToken, cookie };
}

it("html-rewriter strips external CDNs/fonts, rewrites pdfjs-dist@3.4.120 to /_assets/pdfjs/, injects nonce & preload", () => {
	const dirtyHtml = `<!doctype html><html><head>
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter" />
  <script type="importmap">{"imports":{"lit":"https://esm.sh/lit@3","pdfjs-dist":"https://esm.sh/pdfjs-dist@3.4.120/build/pdf.min.mjs"}}</script>
  <script src="https://cdn.jsdelivr.net/npm/pdfjs-dist@3.4.120/build/pdf.min.js"></script>
  <script src="https://cdn.sheetjs.com/xlsx-0.20.0/package/dist/xlsx.full.min.js"></script>
  <style>@import url("https://fonts.googleapis.com/css2?family=Roboto"); body{background:url("https://fonts.gstatic.com/s/a.woff2")}</style>
</head><body>
  <script>pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.4.120/build/pdf.worker.min.js";</script>
</body></html>`;

	const res = rewriteAndAssertExternalSidecarHtml(dirtyHtml, { nonce: "nonce-abc-123", injectPreload: true });
	expect(res.policyViolations).toEqual([]);
	expect(res.remainingExternalCdns).toEqual([]);
	expect(auditHtmlAssetPolicy(res.html)).toEqual([]);
	expect(findDisallowedExternalAssetUrls(res.html)).toEqual([]);
	expect(res.html).toContain("/_assets/pdfjs/pdf.min.mjs");
	expect(res.html).toContain("/_assets/pdfjs/pdf.worker.min.mjs");
	expect(res.html).toContain('<script src="/preload.js" nonce="nonce-abc-123"></script>');
	for (const banned of [
		"pdfjs-dist@3.4.120",
		"fonts.googleapis.com",
		"fonts.gstatic.com",
		"cdn.jsdelivr.net",
		"esm.sh",
		"cdn.sheetjs.com",
	]) {
		expect(res.html).not.toContain(banned);
	}
	expect(res.rewrittenPdfjsCount).toBeGreaterThanOrEqual(2);
	expect(res.strippedTagCount).toBeGreaterThanOrEqual(4);
});

it("html-rewriter throws SECURITY_ERROR when unrewritable unsafe-eval directive remains", () => {
	const evil = `<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-eval'">`;
	expect(() => rewriteAndAssertExternalSidecarHtml(evil)).toThrow(/asset policy/iu);
});

it("rejects illegal external entrypoints (traversal, symlink, missing, dir) and tampered server_info.json", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-ext-sec-"));
	const outside = await mkdtemp(join(tmpdir(), "drone-ext-out-"));
	onTestFinished(async () => {
		await rm(root, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
	});
	await writeFile(join(outside, "evil.cjs"), "console.log('evil')");
	await symlink(join(outside, "evil.cjs"), join(root, "sym.cjs"));
	await mkdir(join(root, "subdir"));

	await expect(validateExternalSidecarEntrypoint(root, "../evil.cjs")).rejects.toThrow();
	await expect(validateExternalSidecarEntrypoint(root, "sym.cjs")).rejects.toThrow();
	await expect(validateExternalSidecarEntrypoint(root, "missing.cjs")).rejects.toThrow();
	await expect(validateExternalSidecarEntrypoint(root, "subdir")).rejects.toThrow();

	const infoPath = join(root, "server_info.json");
	await writeFile(infoPath, JSON.stringify({ host: "0.0.0.0", port: 8080, pid: 1234, token: "tok" }));
	await expect(readAndValidateExternalServerInfo(infoPath, "tok")).rejects.toThrow();
	await writeFile(infoPath, JSON.stringify({ host: "127.0.0.1", port: 80, pid: 1234, token: "tok" }));
	await expect(readAndValidateExternalServerInfo(infoPath, "tok")).rejects.toThrow();
	await writeFile(infoPath, JSON.stringify({ host: "127.0.0.1", port: 9000, pid: 1234, token: "wrong" }));
	await expect(readAndValidateExternalServerInfo(infoPath, "tok")).rejects.toThrow();
});

it("launches external sidecar via supervisor, proxies & rewrites HTML, isolates env, and cleans up", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-ext-run-"));
	const pkgDir = join(root, "pkg");
	await mkdir(pkgDir, { recursive: true });
	await writeFile(join(pkgDir, "server.cjs"), MOCK_EXTERNAL_SIDECAR_CJS);

	const prevSecret = process.env.DRONE_TEST_SECRET_CANARY;
	process.env.DRONE_TEST_SECRET_CANARY = "super-secret-do-not-leak";
	const supervisor = new SidecarSupervisor({
		baseDataDir: join(root, "data"),
		externalSidecars: [
			{
				viewId: "mol3d_external",
				pluginKey: "ext:structural",
				name: "3D Molecule",
				packageRoot: pkgDir,
				entrypoint: "server.cjs",
			},
		],
	});
	onTestFinished(async () => {
		if (prevSecret === undefined) delete process.env.DRONE_TEST_SECRET_CANARY;
		else process.env.DRONE_TEST_SECRET_CANARY = prevSecret;
		await supervisor.disposeAll();
		await rm(root, { recursive: true, force: true });
	});

	await expect(supervisor.open({ pluginKey: "ext:unknown", viewId: "not_registered" })).rejects.toThrow(
		/Unsupported/iu,
	);
	const opened = await supervisor.open({ pluginKey: "ext:structural", viewId: "mol3d_external", cwd: root });
	expect(opened.state).toBe("running");
	expect(supervisor.resolveViewsForPlugin("ext:structural", root)).toContainEqual(
		expect.objectContaining({ id: "mol3d_external", state: "running" }),
	);
	const { origin, csrf, cookie } = await exchangeCookie(supervisor, opened.instanceId, opened.url ?? "");

	const html = await (await fetch(`${origin}/`, { headers: { Cookie: cookie } })).text();
	expect(auditHtmlAssetPolicy(html)).toEqual([]);
	expect(findDisallowedExternalAssetUrls(html)).toEqual([]);
	expect(html).toContain("/_assets/pdfjs/pdf.min.mjs");
	expect(html).toContain("/_assets/pdfjs/pdf.worker.min.mjs");
	expect(html).toContain("/preload.js");
	expect(html).not.toContain("pdfjs-dist@3.4.120");
	expect(html).not.toContain("fonts.gstatic.com");
	expect(html).not.toContain("cdn.sheetjs.com");

	expect(await (await fetch(`${origin}/api/env-check`, { headers: { Cookie: cookie } })).json()).toEqual({
		hasSecret: false,
	});
	expect(
		(await fetch(`${origin}/_assets/pdfjs/pdf.worker.min.mjs`, { headers: { Cookie: cookie } })).status,
	).toBe(200);
	const pingRes = await fetch(`${origin}/api/ping`, {
		method: "POST",
		headers: {
			Origin: origin,
			"Sec-Fetch-Site": "same-origin",
			"Content-Type": "application/json",
			Cookie: cookie,
			"X-Drone-CSRF": csrf,
			"X-Drone-Instance": opened.instanceId,
		},
		body: JSON.stringify({ hello: "world" }),
	});
	expect(pingRes.status).toBe(200);
	expect(await pingRes.json()).toMatchObject({ ok: true });
	await supervisor.stop({ instanceId: opened.instanceId });
	expect(supervisor.status()).toHaveLength(0);
});

it("escalates to SIGKILL when an external sidecar ignores SIGTERM", async ({ onTestFinished }) => {
	const root = await mkdtemp(join(tmpdir(), "drone-ext-kill-"));
	const dataDir = join(root, "data");
	await mkdir(dataDir, { recursive: true });
	await writeFile(
		join(root, "ignore-term.cjs"),
		`process.argv.push("--ignore-sigterm");\n${MOCK_EXTERNAL_SIDECAR_CJS}`,
	);
	const runner = new ExternalSidecarRunner({
		registration: {
			viewId: "stubborn_view",
			pluginKey: "ext:test",
			packageRoot: root,
			entrypoint: "ignore-term.cjs",
		},
		dataDir,
		conversationId: "conv-hard-kill",
	});
	onTestFinished(async () => {
		await runner.stop(100);
		await rm(root, { recursive: true, force: true });
	});

	const info = await runner.start();
	expect(isPidAlive(info.pid)).toBe(true);
	await runner.stop(150);
	await new Promise((r) => setTimeout(r, 80));
	expect(isPidAlive(info.pid)).toBe(false);
});
