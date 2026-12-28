import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	DroneEvent,
	PluginsSidecarActionResult,
	PluginsSidecarStatusDto,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { describe, expect, it } from "vitest";
import { buildBuiltinPackManifest } from "../../plugins/command-index";
import { PluginRegistryStore } from "../../plugins/registry";
import { getSciencePack } from "../../plugins/science-packs";
import type { NshHostContext } from "../types";
import { createPluginSidecarHandlers } from "./plugins-sidecars";

function fetchLocal(urlStr: string, headers?: Record<string, string>, method = "GET", body?: string) {
	const u = new URL(urlStr);
	return new Promise<{
		statusCode: number;
		headers: Record<string, string | string[] | undefined>;
		body: string;
	}>((resolve, reject) => {
		const req = httpRequest(
			{
				host: u.hostname,
				port: Number(u.port),
				method,
				path: u.pathname + u.search,
				headers: { Host: u.host, ...headers },
			},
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
		if (body) req.write(body);
		req.end();
	});
}

async function setupSidecarBundle(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "drone-plugins-sidecars-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	const reg = new PluginRegistryStore(agentDir);
	const packs = ["literature", "compute"]
		.map((id) => getSciencePack(id))
		.filter((p): p is NonNullable<typeof p> => Boolean(p));
	reg.writeLocked({
		plugins: packs.map((pack, idx) => ({
			installId: `inst-${idx + 1}`,
			pluginKey: pack.pluginKey,
			sourceKey: pack.sourceKey,
			sourceKind: "builtin_pack" as const,
			revision: "r1",
			activeRevision: "r1",
			scope: "global" as const,
			enabled: true,
			disabledProjects: [],
			disabledSkillIds: [],
			installedAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			manifest: buildBuiltinPackManifest(pack),
		})),
		componentOwners: {},
	});
	const events: DroneEvent[] = [];
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([root]),
		emitEvent: (ev) => events.push(ev),
	};
	const bundle = createPluginSidecarHandlers(ctx);
	const call = (method: string, arg?: unknown) => {
		const fn = bundle.handlers[method];
		if (!fn) throw new Error(`Missing handler: ${method}`);
		return fn(arg);
	};
	onTestFinished(async () => {
		await bundle.supervisor.disposeAll();
		await rm(root, { recursive: true, force: true });
	});
	return { agentDir, cwd, events, bundle, call };
}

describe("plugins-sidecars Citations lifecycle", () => {
	it("runs Citations sidecar lifecycle, HTTP session handshake, review bridge, and cleanup", async ({
		onTestFinished,
	}) => {
		const { agentDir, cwd, events, bundle, call } = await setupSidecarBundle(onTestFinished);
		const citOpen = (await call("plugins.openSidecar", {
			pluginKey: "builtin:literature",
			viewId: "citations",
			cwd,
			sessionId: "sess-cit",
		})) as PluginsSidecarStatusDto;
		expect(citOpen.state).toBe("running");
		expect(citOpen.panelKey).toBe(`sidecar:${citOpen.instanceId}`);
		expect(citOpen.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/bootstrap$/u);

		const resolvedViews = await bundle.sidecarResolver.resolve("builtin:literature", cwd);
		expect(resolvedViews[0]).toMatchObject({ id: "citations", state: "running", panelKey: citOpen.panelKey });

		const loadRes = (await call("plugins.sidecarAction", {
			instanceId: citOpen.instanceId,
			action: "load_audit",
			payload: {
				title: "Paper Audit",
				claims: [{ id: "cl-1", claimText: "Effect is significant", verdict: "supported", locator: "p.7" }],
			},
		})) as PluginsSidecarActionResult;
		expect(loadRes.ok).toBe(true);

		const reviewRes = (await call("plugins.sidecarAction", {
			instanceId: citOpen.instanceId,
			action: "send_review",
			payload: { claimId: "cl-1" },
		})) as PluginsSidecarActionResult;
		expect(reviewRes.ok).toBe(true);
		expect(bundle.supervisor.getReviewMessages(citOpen.instanceId)).toHaveLength(1);

		const ticketAction = (await call("plugins.sidecarAction", {
			instanceId: citOpen.instanceId,
			action: "issue_ticket",
		})) as PluginsSidecarActionResult;
		const ticketData = ticketAction.data as { ticket: string; csrfToken: string };
		const origin = new URL(citOpen.url ?? "").origin;
		const sessHttp = await fetchLocal(
			`${origin}/api/session`,
			{ Origin: origin, "Content-Type": "application/json", "X-Drone-CSRF": ticketData.csrfToken },
			"POST",
			JSON.stringify({ ticket: ticketData.ticket, csrfToken: ticketData.csrfToken }),
		);
		expect(sessHttp.statusCode).toBe(200);
		const cookie = String(sessHttp.headers["set-cookie"] ?? "").split(";")[0] ?? "";
		const stateHttp = await fetchLocal(`${origin}/api/state`, { Cookie: cookie });
		expect(JSON.parse(stateHttp.body).title).toBe("Paper Audit");

		const citDataDir = join(agentDir, "drone", "sidecars", citOpen.instanceId);
		await call("plugins.stopSidecar", { instanceId: citOpen.instanceId });
		await expect(fetchLocal(`${origin}/bootstrap`)).rejects.toThrow();
		await expect(access(citDataDir)).rejects.toThrow();
		expect(events.filter((e) => e.type === "sidecar.statusChanged").length).toBeGreaterThanOrEqual(2);
	});
});

describe("plugins-sidecars Dataset lifecycle", () => {
	it("runs Dataset sidecar open_run, optimistic revision conflict, safe CSV export, and stop", async ({
		onTestFinished,
	}) => {
		const { cwd, call } = await setupSidecarBundle(onTestFinished);
		const dsOpen = (await call("plugins.openSidecar", {
			pluginKey: "builtin:compute",
			viewId: "dataset",
			cwd,
		})) as PluginsSidecarStatusDto;
		expect(dsOpen.state).toBe("running");

		await call("plugins.sidecarAction", {
			instanceId: dsOpen.instanceId,
			action: "open_run",
			payload: {
				runId: "r-1",
				columns: ["sample", "formula"],
				rows: [{ id: "1", values: { sample: "S1", formula: "=1+1" } }],
			},
		});
		const staleUpdate = (await call("plugins.sidecarAction", {
			instanceId: dsOpen.instanceId,
			action: "update_run",
			expectedRevision: 99,
			payload: { completed: 1 },
		})) as PluginsSidecarActionResult;
		expect(staleUpdate.ok).toBe(false);
		expect(staleUpdate.error).toContain("revision conflict");

		const csvRes = (await call("plugins.sidecarAction", {
			instanceId: dsOpen.instanceId,
			action: "export_csv",
		})) as PluginsSidecarActionResult;
		expect(csvRes.ok).toBe(true);
		expect((csvRes.data as { csv: string }).csv).toContain("'=1+1");

		await call("plugins.stopSidecar", { instanceId: dsOpen.instanceId });
		const statusAfter = (await call("plugins.sidecarStatus")) as readonly PluginsSidecarStatusDto[];
		expect(statusAfter).toHaveLength(0);
	});
});
