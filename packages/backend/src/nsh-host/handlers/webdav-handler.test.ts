import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { NshHostContext } from "../types";
import { webdavHandlers } from "./webdav-handler";

async function makeWebdavFixture(withBundledKnowledge: boolean) {
	const root = await mkdtemp(join(tmpdir(), "webdav-delegate-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	const extRoot = join(root, "ext-root");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
	if (withBundledKnowledge) {
		const pkgDir = join(extRoot, "@gyoungwe", "pi-knowledge");
		await mkdir(join(pkgDir, "dist"), { recursive: true });
		await writeFile(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: "@gyoungwe/pi-knowledge",
				version: "1.0.0",
				pi: { extensions: ["./dist/index.js"] },
			}),
		);
		await writeFile(join(pkgDir, "dist", "index.js"), "export default () => {};");
	}
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: withBundledKnowledge ? [extRoot] : [],
		emitEvent: () => undefined,
	};
	return { ctx };
}

it("delegates WebDAV probe to pi-knowledge knowledge_cloud_sync when installed", async () => {
	const { ctx } = await makeWebdavFixture(true);
	const fetchSpy = vi.fn(async () => new Response("", { status: 500 }));
	const callTool = vi.fn(async () => ({ status: "ok", folder: "Drone" }));
	const dispose = vi.fn(async () => undefined);
	const openHost = vi.fn(async () => ({ callTool, dispose, request: vi.fn() })) as unknown as NonNullable<
		Parameters<typeof webdavHandlers>[2]
	>["openHost"];

	const dav = webdavHandlers(ctx, fetchSpy as unknown as typeof fetch, { openHost });
	await dav["settings.saveWebdavCredentials"]?.({
		url: "https://dav.example.com/kb",
		username: "alice",
		password: "secret-password",
		enabled: true,
	});
	const res = await dav["settings.testWebdav"]?.();
	expect(res).toMatchObject({ ok: true, status: 207, message: "OK" });
	expect(callTool).toHaveBeenCalledWith("knowledge_cloud_sync", { action: "probe" }, ctx.defaultCwd);
	expect(dispose).toHaveBeenCalledTimes(1);
	expect(fetchSpy).not.toHaveBeenCalled();

	callTool.mockResolvedValueOnce({ status: "failed", reason: "auth_failed secret-password" } as unknown as {
		status: string;
		folder: string;
	});
	const failed = (await dav["settings.testWebdav"]?.()) as { ok: boolean; message: string };
	expect(failed.ok).toBe(false);
	expect(failed.message).not.toContain("secret-password");
});

it("falls back cleanly to thin PROPFIND when pi-knowledge returns not_configured", async () => {
	const { ctx } = await makeWebdavFixture(true);
	const fetchSpy = vi.fn(async () => new Response("", { status: 207 }));
	const callTool = vi.fn(async () => ({ status: "failed", reason: "not_configured" }));
	const dispose = vi.fn(async () => undefined);
	const openHost = vi.fn(async () => ({ callTool, dispose, request: vi.fn() })) as unknown as NonNullable<
		Parameters<typeof webdavHandlers>[2]
	>["openHost"];

	const dav = webdavHandlers(ctx, fetchSpy as unknown as typeof fetch, { openHost });
	await dav["settings.saveWebdavCredentials"]?.({
		url: "https://dav.example.com/kb",
		username: "alice",
		password: "pw",
		enabled: true,
	});
	expect(await dav["settings.testWebdav"]?.()).toMatchObject({ ok: true, status: 207 });
	expect(fetchSpy).toHaveBeenCalledTimes(1);
});

it("wires pi-knowledge:credential bridge in probeViaPiKnowledge and blocks DNS SSRF in fallback", async () => {
	const { ctx } = await makeWebdavFixture(true);
	let capturedFactories: unknown[] = [];
	const openHost = vi.fn(async (opts: { extensionFactories?: unknown[] }) => {
		capturedFactories = opts.extensionFactories ?? [];
		return {
			callTool: vi.fn(async () => ({ status: "failed", reason: "not_configured" })),
			dispose: vi.fn(async () => undefined),
			request: vi.fn(),
		};
	}) as unknown as NonNullable<Parameters<typeof webdavHandlers>[2]>["openHost"];
	const fetchSpy = vi.fn(async () => new Response("", { status: 207 }));
	const dav = webdavHandlers(ctx, fetchSpy as unknown as typeof fetch, {
		openHost,
		lookupImpl: async () => ["169.254.169.254"],
	});
	await dav["settings.saveWebdavCredentials"]?.({
		url: "https://dav.example.com/kb",
		username: "alice",
		password: "secret-password",
		enabled: true,
	});
	const res = (await dav["settings.testWebdav"]?.()) as { ok: boolean; message: string };
	expect(capturedFactories.length).toBe(1);
	expect(res.ok).toBe(false);
	expect(res.message).toContain("Blocked resolved WebDAV address");
	expect(fetchSpy).not.toHaveBeenCalled();
});
