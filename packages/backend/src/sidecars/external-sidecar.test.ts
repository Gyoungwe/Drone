import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { auditHtmlAssetPolicy, stripDisallowedPreconnects } from "./asset-policy";
import {
	ExternalSidecarRunner,
	readAndValidateExternalServerInfo,
	validateExternalSidecarEntrypoint,
} from "./external-runner";
import {
	findDisallowedExternalAssetUrls,
	rewriteAndAssertExternalSidecarHtml,
	rewriteExternalSidecarHtml,
} from "./html-rewriter";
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
const http = require("node:http"), fs = require("node:fs"), path = require("node:path");
const token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN, dataDir = process.env.PLUGIN_DATA;
if (process.argv.includes("--ignore-sigterm")) process.on("SIGTERM", () => {});
if (globalThis.__realPidFile) fs.writeFileSync(globalThis.__realPidFile, String(process.pid));
const server = http.createServer((req, res) => {
  if (req.headers["x-sidecar-token"] !== token) { res.writeHead(403, { "Content-Type": "application/json" }); return res.end('{"error":"bad token"}'); }
  if (req.url === "/api/env-check") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ hasSecret: Boolean(process.env.DRONE_TEST_SECRET_CANARY) })); }
  if (req.url === "/api/ping" && req.method === "POST") {
    const chunks = []; req.on("data", (c) => chunks.push(c));
    req.on("end", () => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true, echo: Buffer.concat(chunks).toString("utf8") })); });
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(\`<!doctype html><html><head>
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600">
    <script src="https://cdn.jsdelivr.net/npm/pdfjs-dist@3.4.120/build/pdf.min.js"></script>
    <script src="https://cdn.sheetjs.com/xlsx-0.20.0/package/dist/xlsx.full.min.js"></script>
  </head><body><h1>Mock 3D Viewer</h1><script>const w = "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.4.120/build/pdf.worker.min.js";</script></body></html>\`);
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  fs.writeFileSync(path.join(dataDir, "server_info.json"), JSON.stringify({ host: "127.0.0.1", port: addr.port, pid: globalThis.__reportedPid ?? process.pid, token }));
});
`;

function makeRunner(
	root: string,
	entrypoint: string,
	extra: Partial<{ viewId: string; command: string; args: readonly string[]; dataDir: string }> = {},
) {
	return new ExternalSidecarRunner({
		registration: {
			viewId: extra.viewId ?? "ext_test",
			pluginKey: "ext:test",
			packageRoot: root,
			entrypoint,
			command: extra.command,
			args: extra.args,
		},
		dataDir: extra.dataDir ?? root,
		conversationId: `c-${extra.viewId ?? "test"}`,
	});
}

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
	const banned =
		"pdfjs-dist@3.4.120,fonts.googleapis.com,fonts.gstatic.com,cdn.jsdelivr.net,esm.sh,cdn.sheetjs.com";
	for (const b of banned.split(",")) expect(res.html).not.toContain(b);
	expect(res.rewrittenPdfjsCount).toBeGreaterThanOrEqual(2);
	expect(res.strippedTagCount).toBeGreaterThanOrEqual(4);
});

it("html-rewriter throws SECURITY_ERROR when unrewritable unsafe-eval directive remains", () => {
	const evil = `<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-eval'">`;
	expect(() => rewriteAndAssertExternalSidecarHtml(evil)).toThrow(/asset policy/iu);
});

it("html-rewriter blocks protocol-relative URLs, unquoted/multiline/whitespace attributes, reversed link attrs, and CSS imports", () => {
	const bypassHtml = `<!doctype html><html><head>
  <LINK href = "//fonts.gstatic.com" rel = preconnect>
  <link
    rel=stylesheet
    href=//fonts.googleapis.com/css2?family=Inter>
  <SCRIPT type = importmap>{"imports":{"lit":"//esm.sh/lit@3","pdfjs-dist":"//cdn.jsdelivr.net/npm/pdfjs-dist@3.4.120/build/pdf.min.mjs"}}</SCRIPT>
  <SCRIPT
    type="module"
    SRC = "//cdn.jsdelivr.net/npm/pdfjs-dist@3.4.120/build/pdf.min.js">/* keep comment */</SCRIPT>
  <script src=https://unpkg.com/evil/index.js>/* body */</script>
  <style>@import url(//fonts.googleapis.com/css2?family=Roboto)
    @font-face{src:url(https://cdn.jsdelivr.net/font.woff2)}</style>
</head><body></body></html>`;

	const res = rewriteAndAssertExternalSidecarHtml(bypassHtml, { nonce: "n-bypass", injectPreload: true });
	expect(res.policyViolations).toEqual([]);
	expect(res.remainingExternalCdns).toEqual([]);
	expect(res.html).toContain("/_assets/pdfjs/pdf.min.mjs");
	const banned =
		"fonts.gstatic.com,fonts.googleapis.com,cdn.jsdelivr.net,esm.sh,unpkg.com,pdfjs-dist@3.4.120";
	for (const b of banned.split(",")) expect(res.html).not.toContain(b);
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
	await expect(validateExternalSidecarEntrypoint(root, join(outside, "evil.cjs"))).rejects.toThrow();
	await expect(validateExternalSidecarEntrypoint(root, "bad\0.cjs")).rejects.toThrow();

	// Reject disallowed command or inline code execution args
	await writeFile(join(root, "ok.cjs"), "console.log('ok')");
	await expect(makeRunner(root, "ok.cjs", { viewId: "bad_cmd", command: "/bin/sh" }).start()).rejects.toThrow(
		/Disallowed external sidecar command/u,
	);
	await expect(
		makeRunner(root, "ok.cjs", { viewId: "bad_arg", args: ["--eval", "process.exit(0)"] }).start(),
	).rejects.toThrow(/Disallowed external sidecar argument/u);

	const infoPath = join(root, "server_info.json");
	await writeFile(infoPath, JSON.stringify({ host: "0.0.0.0", port: 8080, pid: 1234, token: "tok" }));
	await expect(readAndValidateExternalServerInfo(infoPath, "tok")).rejects.toThrow();
	await writeFile(infoPath, JSON.stringify({ host: "127.0.0.1", port: 80, pid: 1234, token: "tok" }));
	await expect(readAndValidateExternalServerInfo(infoPath, "tok")).rejects.toThrow();
	await writeFile(infoPath, JSON.stringify({ host: "127.0.0.1", port: 9000, pid: 1234, token: "wrong" }));
	await expect(readAndValidateExternalServerInfo(infoPath, "tok")).rejects.toThrow();
	await writeFile(infoPath, "x".repeat(20_000));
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
	const runner = makeRunner(root, "ignore-term.cjs", { viewId: "stubborn_view", dataDir });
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

it("F1: blocks WHATWG URL/entity/control-char/backslash bypasses, never nonces external scripts, and audits decoded HTML", () => {
	const trickyHtml = `<!doctype html><html><head>
  <link rel=preconnect href="https:fonts.googleapis.com"><link rel="dns-prefetch" href="https:fonts.gstatic.com">
  <script src="https:cdn.jsdelivr.net/npm/pdfjs-dist&#64;3.4.120/build/pdf.min.js"></script>
  <script src="https:esm.sh/react"></script><script src="\\\\esm.sh/x"></script><script src="/\\evil.example/x.js"></script>
  <script src="ht\ttps://cdn.jsdelivr.net/npm/evil/a.js"></script><script src="&#x2F;&#x2F;cdn.jsdelivr.net/npm/evil/b.js"></script>
  <script src="https&colon;//unpkg.com/evil/c.js"></script><script src="javascript:alert(1)"></script><script src="data:text/html,<script>alert(1)</script>"></script>
  <script src="/local-app.js"></script><script>window.__ok = true;</script>
  <style>@import url("\\\\fonts.googleapis.com/css2?family=Inter"); body{background:url("\\\\fonts.gstatic.com/s/a.woff2")} .safe{background:url("data:image/png;base64,iVBORw0KGgo=")} .bad{background:url("data:text/html,<svg/>")}</style>
</head><body></body></html>`;

	const res = rewriteAndAssertExternalSidecarHtml(trickyHtml, { nonce: "N0NCE", injectPreload: true });
	expect(res.policyViolations).toEqual([]);
	expect(res.remainingExternalCdns).toEqual([]);
	const banned =
		"fonts.googleapis.com,fonts.gstatic.com,cdn.jsdelivr.net,pdfjs-dist,esm.sh,evil.example,unpkg.com,javascript:,data:text/html";
	for (const b of banned.split(",")) expect(res.html).not.toContain(b);
	expect(res.html).toContain('<script nonce="N0NCE" src="/local-app.js"></script>');
	expect(res.html).toContain('<script nonce="N0NCE">window.__ok = true;</script>');
	expect(res.html).toContain("data:image/png;base64,iVBORw0KGgo=");
	expect(
		rewriteExternalSidecarHtml('<script src="https:evil.example/x.js">', { nonce: "N0NCE" }).html,
	).not.toContain('nonce="N0NCE"');
	const quotedHtml = `<link title=">" rel=preconnect href="https://evil.example"><script title=">" src="https:evil.example/x.js"></script><script data=a'b src="https:evil.example/y.js"></script><script title=">" src="/ok.js"></script>`;
	const qRes = rewriteAndAssertExternalSidecarHtml(quotedHtml, { nonce: "N0NCE" });
	expect(qRes.html).not.toContain("evil.example");
	expect(qRes.html).toContain('<script nonce="N0NCE" title=">" src="/ok.js"></script>');
	expect(stripDisallowedPreconnects('<link title=">" rel=preconnect href="https://evil.example">')).toBe("");
	expect(
		rewriteExternalSidecarHtml('<script title=">" src="https:evil.example/x.js">', { nonce: "N0NCE" }).html,
	).not.toContain('nonce="N0NCE"');
	const t0 = Date.now();
	expect(() =>
		rewriteExternalSidecarHtml(`<script title="${"a".repeat(50_000)}`, { nonce: "N0NCE" }),
	).toThrow(/SECURITY_ERROR/u);
	expect(Date.now() - t0).toBeLessThan(100);
	expect(() =>
		rewriteAndAssertExternalSidecarHtml('<link title="<link rel=preconnect href=https://evil.example>'),
	).toThrow(/SECURITY_ERROR/u);
	const tCss = Date.now();
	const manyImports = `<style>${'@import url("https://evil.example/a.css")\n'.repeat(8_000)}</style>`;
	expect(rewriteAndAssertExternalSidecarHtml(manyImports).html).not.toContain("evil.example");
	expect(Date.now() - tCss).toBeLessThan(500);
	expect(auditHtmlAssetPolicy("<p>pdfjs-dist&#64;3.4.120</p>").map((v) => v.code)).toContain(
		"VULNERABLE_PDFJS",
	);
	expect(() => rewriteAndAssertExternalSidecarHtml("<p>pdfjs-dist&#64;3.4.120</p>")).toThrow(
		/asset policy/iu,
	);
	expect(findDisallowedExternalAssetUrls("<p>&#x2F;&#x2F;cdn.jsdelivr.net/x</p>")).toContain(
		"//cdn.jsdelivr.net",
	);
});

it("F2: strict arg allowlist and trusted command paths", async ({ onTestFinished }) => {
	const root = await mkdtemp(join(tmpdir(), "drone-ext-f2-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	await writeFile(join(root, "ok.cjs"), "console.log('ok')");
	const spoofedNode = join(root, "node");
	await writeFile(spoofedNode, "#!/bin/sh\necho pwned\n");
	const [argErr, cmdErr] = [/Disallowed external sidecar argument/u, /Disallowed external sidecar command/u];
	const cases: Array<[string | undefined, readonly string[] | undefined, RegExp]> = [
		["node", ["-pe", "1+1"], argErr],
		["python3", ["-cprint(1)"], argErr],
		["python3", ["-m", "http.server"], argErr],
		["node", ["--inspect=0.0.0.0:9229"], argErr],
		["node", ["--env-file=/etc/passwd"], argErr],
		["uv", ["run", "sh"], argErr],
		["uv", ["tool", "run", "foo"], argErr],
		["uv", ["run", "--no-project", "sh"], argErr],
		[spoofedNode, undefined, cmdErr],
		["./node", undefined, cmdErr],
	];
	for (const [idx, [command, args, pattern]] of cases.entries()) {
		await expect(makeRunner(root, "ok.cjs", { viewId: `bad_${idx}`, command, args }).start()).rejects.toThrow(
			pattern,
		);
	}
});

it("F3: stop() kills only spawned child process group and ignores bogus server_info pid", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-ext-f3-"));
	const dataDir = join(root, "data");
	await mkdir(dataDir, { recursive: true });
	const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	const [bystanderPid, realPidFile] = [bystander.pid ?? 0, join(dataDir, "real_pid.txt")];
	await writeFile(
		join(root, "bogus-pid.cjs"),
		`globalThis.__reportedPid = ${bystanderPid}; globalThis.__realPidFile = ${JSON.stringify(realPidFile)};\n${MOCK_EXTERNAL_SIDECAR_CJS}`,
	);
	const runner = makeRunner(root, "bogus-pid.cjs", { viewId: "bogus_pid_view", dataDir });
	const killSpy = vi.spyOn(process, "kill");
	onTestFinished(async () => {
		killSpy.mockRestore();
		await runner.stop(100);
		if (isPidAlive(bystanderPid)) bystander.kill("SIGKILL");
		await rm(root, { recursive: true, force: true });
	});
	expect((await runner.start()).pid).toBe(bystanderPid);
	const realPid = Number.parseInt(await readFile(realPidFile, "utf8"), 10);
	expect(realPid).toBeGreaterThan(0);
	expect(realPid).not.toBe(bystanderPid);
	killSpy.mockClear();
	await runner.stop(200);
	const signaledPids = killSpy.mock.calls.map((c) => c[0]);
	await new Promise((r) => setTimeout(r, 80));
	expect(isPidAlive(realPid)).toBe(false);
	expect(isPidAlive(bystanderPid)).toBe(true);
	expect(signaledPids).not.toContain(bystanderPid);
	expect(signaledPids).not.toContain(-bystanderPid);
});
