import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArtifactAccessRegistry } from "./artifact-access";
import { auditHtmlAssetPolicy } from "./asset-policy";
import type { StructuredReviewPayload } from "./preload-bridge";
import { SidecarSecurityProxy } from "./security-proxy";
import { generateOpaqueInstanceId } from "./session-ticket";
import { CitationsViewerEngine } from "./viewers";

function rawHttpExchange(port: number, rawRequest: string): Promise<{ statusCode: number; raw: string }> {
	return new Promise((resolve, reject) => {
		const socket = createConnection({ host: "127.0.0.1", port }, () => socket.write(rawRequest));
		const chunks: Buffer[] = [];
		socket.on("data", (chunk) => chunks.push(chunk));
		socket.on("error", reject);
		socket.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			const match = /^HTTP\/1\.\d (\d{3})/u.exec(raw);
			resolve({ statusCode: match ? Number(match[1]) : 0, raw });
		});
	});
}

function sendHttp(
	port: number,
	opts: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{ host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path, headers: opts.headers },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
				res.on("end", () =>
					resolve({
						statusCode: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
					}),
				);
			},
		);
		req.on("error", reject);
		if (opts.body) req.write(opts.body);
		req.end();
	});
}

async function setupProxyFixture(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "drone-sidecar-proxy-"));
	const otherRoot = await mkdtemp(join(tmpdir(), "drone-sidecar-other-"));
	onTestFinished(async () => {
		await rm(root, { recursive: true, force: true });
		await rm(otherRoot, { recursive: true, force: true });
	});
	await writeFile(join(root, "manuscript.txt"), "Sample manuscript excerpt for citation audit.\n");
	await writeFile(join(otherRoot, "secret.txt"), "TOP SECRET");
	await symlink(join(otherRoot, "secret.txt"), join(root, "escape.txt"));

	const instanceId = generateOpaqueInstanceId();
	const artifactRegistry = new ArtifactAccessRegistry();
	const registered = await artifactRegistry.registerFile({ projectCwd: root, filePath: "manuscript.txt" });
	const engine = new CitationsViewerEngine({
		instanceId,
		pluginKey: "builtin:literature",
		viewId: "citations",
		projectCwd: root,
	});
	const reviews: StructuredReviewPayload[] = [];
	const proxy = new SidecarSecurityProxy({
		instanceId,
		viewId: "citations",
		projectCwd: root,
		artifactRegistry,
		getState: () => engine.getState(),
		onReviewMessage: (p) => reviews.push(p),
		subscribeEvents: (l) => engine.subscribe(l),
	});
	const started = await proxy.start();
	onTestFinished(() => proxy.stop());
	return { root, instanceId, artifactRegistry, registered, proxy, started, reviews };
}

async function createAuthenticatedSession(proxy: SidecarSecurityProxy, port: number, origin: string) {
	const host = `127.0.0.1:${port}`;
	const ticket = proxy.issueBootstrapTicket();
	const body = JSON.stringify({ ticket: ticket.ticket, csrfToken: ticket.csrfToken });
	const sessionRes = await sendHttp(port, {
		method: "POST",
		path: "/api/session",
		headers: { Host: host, Origin: origin, "X-Drone-CSRF": ticket.csrfToken },
		body,
	});
	const setCookie = String(sessionRes.headers["set-cookie"] ?? "");
	return { host, ticket, body, sessionRes, setCookie, cookie: setCookie.split(";")[0] ?? "" };
}

describe("SidecarSecurityProxy envelope guards", () => {
	it("blocks illegal Host, duplicate Host, Forwarded headers, /mcp, and symlink escapes", async ({
		onTestFinished,
	}) => {
		const { root, artifactRegistry, started } = await setupProxyFixture(onTestFinished);
		await expect(
			artifactRegistry.registerFile({ projectCwd: root, filePath: "escape.txt" }),
		).rejects.toThrow();

		const badHost = await rawHttpExchange(
			started.port,
			"GET /bootstrap HTTP/1.1\r\nHost: evil.attacker.test\r\nConnection: close\r\n\r\n",
		);
		expect(badHost.statusCode).toBe(403);

		const dupHost = await rawHttpExchange(
			started.port,
			`GET /bootstrap HTTP/1.1\r\nHost: 127.0.0.1:${started.port}\r\nHost: 127.0.0.1:${started.port}\r\nConnection: close\r\n\r\n`,
		);
		expect(dupHost.statusCode).toBe(403);

		const forwarded = await sendHttp(started.port, {
			path: "/bootstrap",
			headers: { Host: `127.0.0.1:${started.port}`, "X-Forwarded-For": "127.0.0.1" },
		});
		expect(forwarded.statusCode).toBe(403);

		const mcpBlocked = await sendHttp(started.port, {
			path: "/mcp",
			headers: { Host: `127.0.0.1:${started.port}` },
		});
		expect(mcpBlocked.statusCode).toBe(403);

		const dupOrigin = await rawHttpExchange(
			started.port,
			`POST /api/session HTTP/1.1\r\nHost: 127.0.0.1:${started.port}\r\nOrigin: ${started.origin}\r\nOrigin: https://evil.test\r\nConnection: close\r\n\r\n`,
		);
		expect(dupOrigin.statusCode).toBe(403);

		const protoRel = await rawHttpExchange(
			started.port,
			`GET //evil.test/bootstrap HTTP/1.1\r\nHost: 127.0.0.1:${started.port}\r\nConnection: close\r\n\r\n`,
		);
		expect(protoRel.statusCode).toBe(400);

		const crossSiteGet = await sendHttp(started.port, {
			path: "/bootstrap",
			headers: { Host: `127.0.0.1:${started.port}`, "Sec-Fetch-Site": "cross-site" },
		});
		expect(crossSiteGet.statusCode).toBe(403);
	});
});

describe("SidecarSecurityProxy session, CSP nonces, artifacts, and shutdown", () => {
	it("issues unique CSP nonces and rejects missing/null Origin and ticket replay", async ({
		onTestFinished,
	}) => {
		const { instanceId, proxy, started } = await setupProxyFixture(onTestFinished);
		const host = `127.0.0.1:${started.port}`;

		const boot1 = await sendHttp(started.port, { path: "/bootstrap", headers: { Host: host } });
		const boot2 = await sendHttp(started.port, { path: "/bootstrap", headers: { Host: host } });
		expect(boot1.statusCode).toBe(200);
		expect(boot1.headers["content-security-policy"]).not.toBe(boot2.headers["content-security-policy"]);
		expect(auditHtmlAssetPolicy(boot1.body)).toEqual([]);

		const ticket = proxy.issueBootstrapTicket();
		const body = JSON.stringify({ ticket: ticket.ticket, csrfToken: ticket.csrfToken });
		expect(
			(await sendHttp(started.port, { method: "POST", path: "/api/session", headers: { Host: host }, body }))
				.statusCode,
		).toBe(403);
		expect(
			(
				await sendHttp(started.port, {
					method: "POST",
					path: "/api/session",
					headers: { Host: host, Origin: "null" },
					body,
				})
			).statusCode,
		).toBe(403);

		const auth = await createAuthenticatedSession(proxy, started.port, started.origin);
		expect(auth.sessionRes.statusCode).toBe(200);
		expect(auth.setCookie).toContain(`drone_${instanceId}=`);
		expect(auth.setCookie).toContain("HttpOnly; SameSite=Strict; Path=/");

		const replay = await sendHttp(started.port, {
			method: "POST",
			path: "/api/session",
			headers: { Host: host, Origin: started.origin },
			body: auth.body,
		});
		expect(replay.statusCode).toBe(401);
	});
});

describe("SidecarSecurityProxy isolation, artifacts, and shutdown", () => {
	it("isolates cross-instance cookies, serves artifacts/review bridge, and releases port on stop", async ({
		onTestFinished,
	}) => {
		const { instanceId, registered, proxy, started, reviews } = await setupProxyFixture(onTestFinished);
		const { host, ticket, cookie } = await createAuthenticatedSession(proxy, started.port, started.origin);

		const otherCookie = `drone_${generateOpaqueInstanceId()}=${"a".repeat(64)}`;
		expect(
			(await sendHttp(started.port, { path: "/api/state", headers: { Host: host, Cookie: otherCookie } }))
				.statusCode,
		).toBe(401);

		const stateRes = await sendHttp(started.port, {
			path: "/api/state",
			headers: { Host: host, Cookie: cookie, "X-Drone-Instance": instanceId },
		});
		expect(stateRes.statusCode).toBe(200);
		expect(JSON.parse(stateRes.body).emptyPrompt).toBe("选择当前项目的核验记录");

		const artRes = await sendHttp(started.port, {
			path: `/api/artifacts/${registered.artifactId}`,
			headers: { Host: host, Cookie: cookie },
		});
		expect(artRes.statusCode).toBe(200);
		expect(artRes.body).toContain("Sample manuscript excerpt");

		const reviewRes = await sendHttp(started.port, {
			method: "POST",
			path: "/_sidecar/send-message",
			headers: {
				Host: host,
				Origin: started.origin,
				Cookie: cookie,
				"Content-Type": "application/json",
				"X-Drone-CSRF": ticket.csrfToken,
			},
			body: JSON.stringify({ reviewSnippet: "Verify p.14 claim", locator: "p.14", viewId: "citations" }),
		});
		expect(reviewRes.statusCode).toBe(200);
		expect(reviews).toHaveLength(1);

		await proxy.stop();
		await expect(sendHttp(started.port, { path: "/bootstrap", headers: { Host: host } })).rejects.toThrow();
	});
});

it("rejects wrong X-Drone-Instance, cross-site Sec-Fetch-Site on POST, and malformed artifact percent-encoding", async ({
	onTestFinished,
}) => {
	const { proxy, started } = await setupProxyFixture(onTestFinished);
	const { host, ticket, cookie } = await createAuthenticatedSession(proxy, started.port, started.origin);
	const postBody = JSON.stringify({ reviewSnippet: "Test", locator: "p.1" });
	const badInst = await sendHttp(started.port, {
		method: "POST",
		path: "/_sidecar/send-message",
		headers: {
			Host: host,
			Origin: started.origin,
			Cookie: cookie,
			"X-Drone-CSRF": ticket.csrfToken,
			"X-Drone-Instance": generateOpaqueInstanceId(),
		},
		body: postBody,
	});
	expect(badInst.statusCode).toBe(403);
	const badSite = await sendHttp(started.port, {
		method: "POST",
		path: "/_sidecar/send-message",
		headers: {
			Host: host,
			Origin: started.origin,
			Cookie: cookie,
			"X-Drone-CSRF": ticket.csrfToken,
			"Sec-Fetch-Site": "same-site",
		},
		body: postBody,
	});
	expect(badSite.statusCode).toBe(403);
	const badArt = await sendHttp(started.port, {
		path: "/api/artifacts/%E0%A4%A",
		headers: { Host: host, Cookie: cookie },
	});
	expect(badArt.statusCode).toBe(400);
});
