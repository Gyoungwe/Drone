import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { KnowledgeSkeletonResult } from "@drone/shared";
import { describe, expect, it, vi } from "vitest";
import type { BundledExtensionPackage } from "./bundled";
import { KnowledgeReader } from "./knowledge-reader";

const PKG: BundledExtensionPackage = {
	name: "@gyoungwe/pi-knowledge",
	key: "pi-knowledge",
	version: "1.2.0",
	root: "/pkg",
	entries: ["/pkg/dist/index.mjs", "/pkg/dist/index.readonly.mjs"],
	skills: [],
};

function reader(
	answer: (topic: string, payload: Record<string, unknown>) => unknown,
	bundled = [PKG],
	toolAnswer?: (name: string, params: Readonly<Record<string, unknown>>, cwd?: string) => unknown,
) {
	const request = vi.fn(async (topic: string, payload: Readonly<Record<string, unknown>>) =>
		answer(topic, payload as Record<string, unknown>),
	);
	const callTool = vi.fn(async (name: string, params: Readonly<Record<string, unknown>>, cwd?: string) =>
		toolAnswer ? toolAnswer(name, params, cwd) : { v: 1, tool: name },
	);
	const dispose = vi.fn(async () => undefined);
	const open = vi.fn(async () => ({ request, callTool, dispose }));
	const instance = new KnowledgeReader({ agentDir: () => "/agent", bundled: () => bundled, open });
	return { instance, open, request, callTool, dispose };
}

describe("KnowledgeReader", () => {
	it("loads readonly entry before full entry, once, and forwards read + tidy queries", async () => {
		const { instance, open, request } = reader((_t, p) => ({
			v: 1,
			query: p.query,
			result: { ok: p.query },
		}));
		expect(await instance.query("overview", undefined, "/work/p")).toEqual({ ok: "overview" });
		expect(await instance.query("tidyPlans", { revision: 3 })).toEqual({ ok: "tidyPlans" });
		expect(await instance.query("tidyFiles", { revision: 3, planId: "p1" })).toEqual({ ok: "tidyFiles" });
		expect(await instance.query("tidyHistory", { revision: 3 })).toEqual({ ok: "tidyHistory" });
		expect(open).toHaveBeenCalledTimes(1);
		expect(open).toHaveBeenCalledWith({
			agentDir: resolve("/agent"),
			cwd: resolve("/agent"),
			extensionPaths: ["/pkg/dist/index.readonly.mjs", "/pkg/dist/index.mjs"],
		});
		expect(request.mock.calls[0]).toEqual([
			"pi-knowledge:read",
			{ v: 1, query: "overview", input: {}, cwd: resolve("/work/p") },
		]);
		expect(request.mock.calls[1]).toEqual([
			"pi-knowledge:read",
			{ v: 1, query: "tidyPlans", input: { revision: 3 }, cwd: resolve("/agent") },
		]);
	});

	it("invokes healthCheck and createTidyPlan via host.callTool and forwards tidy/review write topics", async () => {
		const { instance, request, callTool } = reader(
			(topic, p) => ({ v: 1, action: p.action, result: { topic, action: p.action } }),
			[PKG],
			(name, params) => ({ tool: name, params }),
		);
		expect(await instance.act("healthCheck", { limit: 20 }, "/work/p")).toEqual({
			tool: "knowledge_health_check",
			params: { limit: 20 },
		});
		expect(await instance.act("createTidyPlan", { categories: ["frontmatter"] }, "/work/p")).toEqual({
			tool: "knowledge_tidy_plan",
			params: { categories: ["frontmatter"] },
		});
		expect(callTool).toHaveBeenCalledTimes(2);
		expect(await instance.act("tidyApply", { revision: 2, planId: "pl-1" }, "/work/p")).toEqual({
			topic: "pi-knowledge:tidy",
			action: "apply",
		});
		expect(await instance.act("tidyUndo", { revision: 2, batchId: "b-1" })).toEqual({
			topic: "pi-knowledge:tidy",
			action: "undo",
		});
		expect(await instance.act("reviewApply", { revision: 2, id: "r-1" })).toEqual({
			topic: "pi-knowledge:review",
			action: "apply",
		});
		expect(request).toHaveBeenCalledWith("pi-knowledge:tidy", {
			v: 1,
			action: "apply",
			input: { revision: 2, planId: "pl-1" },
			cwd: resolve("/work/p"),
		});
	});
});

describe("KnowledgeReader Mode B forwarding", () => {
	it("forwards modeBPlan, modeBApply, and modeBUndo to pi-knowledge:tidy with fallback agentDir cwd", async () => {
		const { instance, request } = reader((topic, p) => ({
			v: 1,
			action: p.action,
			result: { topic, action: p.action, input: p.input, cwd: p.cwd },
		}));
		const planInput = {
			sourceVaultRoot: "/old-vault",
			targetVaultRoot: "/new-vault",
			subDirs: ["10-Projects"],
		};
		expect(await instance.act("modeBPlan", planInput)).toEqual({
			topic: "pi-knowledge:tidy",
			action: "modeBPlan",
			input: planInput,
			cwd: resolve("/agent"),
		});
		const applyInput = { planId: "p-b1", sourceVaultRoot: "/old-vault", targetVaultRoot: "/new-vault" };
		expect(await instance.act("modeBApply", applyInput, "/work/lab")).toEqual({
			topic: "pi-knowledge:tidy",
			action: "modeBApply",
			input: applyInput,
			cwd: resolve("/work/lab"),
		});
		expect(await instance.act("modeBUndo", { batchId: "b-mode-b-1" })).toEqual({
			topic: "pi-knowledge:tidy",
			action: "modeBUndo",
			input: { batchId: "b-mode-b-1" },
			cwd: resolve("/agent"),
		});
		expect(request).toHaveBeenCalledTimes(3);
	});
});

describe("KnowledgeReader dynamic categories forwarding", () => {
	it("forwards categories query and all 5 category* write actions to pi-knowledge:categories", async () => {
		const { instance, request } = reader((topic, p) => ({
			v: 1,
			result: { topic, query: p.query, action: p.action, input: p.input, cwd: p.cwd },
		}));
		expect(await instance.query("categories", { revision: 3 }, "/work/p")).toEqual({
			topic: "pi-knowledge:read",
			query: "categories",
			action: undefined,
			input: { revision: 3 },
			cwd: resolve("/work/p"),
		});
		const cases = [
			["categoryCreate", "create", { expectedRevision: 0, label: "临床队列", aliases: ["cohort"] }],
			["categoryRename", "rename", { expectedRevision: 1, id: "cohort", label: "队列" }],
			[
				"categoryMerge",
				"merge",
				{ expectedRevision: 2, sourceId: "cohort", targetId: "dataset", rewriteNotes: false },
			],
			["categoryDelete", "delete", { expectedRevision: 3, id: "cohort" }],
			["categoryPromote", "promote", { expectedRevision: 4, id: "biobank", label: "生物样本" }],
		] as const;
		for (const [action, mapped, input] of cases) {
			expect(await instance.act(action, input, "/work/p")).toEqual({
				topic: "pi-knowledge:categories",
				query: undefined,
				action: mapped,
				input,
				cwd: resolve("/work/p"),
			});
		}
		expect(request).toHaveBeenCalledTimes(6);
	});

	it("propagates category collision errors from pi-knowledge:categories", async () => {
		const { instance } = reader(() => {
			throw new Error('token "论文" matches built-in category "paper"');
		});
		await expect(instance.act("categoryCreate", { expectedRevision: 0, label: "论文" })).rejects.toThrow(
			/matches built-in category "paper"/,
		);
	});
});

describe("KnowledgeReader skeleton & lifecycle", () => {
	it("previews and Create-Only initializes navigation skeleton without overwriting existing files", async () => {
		const vaultDir = await mkdtemp(join(tmpdir(), "drone-kb-skel-"));
		try {
			const existingHome = "# My Custom Home\nKeep verbatim!\n";
			await writeFile(join(vaultDir, "Home.md"), existingHome, "utf-8");

			const { instance } = reader(() => ({ v: 1, result: { state: "bound" } }));
			const preview = (await instance.act(
				"initSkeleton",
				{ vaultRoot: vaultDir, dryRun: true },
				"/work/Demo Project",
			)) as KnowledgeSkeletonResult;
			expect(preview.dryRun).toBe(true);
			expect(preview.items.find((i) => i.path === "Home.md")?.status).toBe("exists");
			expect(preview.items.find((i) => i.path === "Wiki/Index.md")?.status).toBe("will-create");
			expect(preview.items.find((i) => i.path === "Projects/demo-project/Context.md")?.status).toBe(
				"will-create",
			);

			const applied = (await instance.act(
				"initSkeleton",
				{ vaultRoot: vaultDir, dryRun: false },
				"/work/Demo Project",
			)) as KnowledgeSkeletonResult;
			expect(applied.dryRun).toBe(false);
			expect(applied.items.find((i) => i.path === "Home.md")?.status).toBe("kept");
			expect(applied.items.find((i) => i.path === "Wiki/Index.md")?.status).toBe("created");
			expect(await readFile(join(vaultDir, "Home.md"), "utf-8")).toBe(existingHome);
			const wikiIndex = await readFile(join(vaultDir, "Wiki/Index.md"), "utf-8");
			expect(wikiIndex).toContain("<!-- pi-agent:managed:start -->");
			expect(wikiIndex).toContain("## Human review");
		} finally {
			await rm(vaultDir, { recursive: true, force: true });
		}
	});

	it("resets and reopens the hidden host on resetHost", async () => {
		const { instance, open, dispose } = reader(() => ({ v: 1, result: {} }));
		await instance.query("binding", {});
		expect(open).toHaveBeenCalledTimes(1);
		expect(await instance.act("resetHost", {})).toEqual({ reset: true });
		expect(dispose).toHaveBeenCalledTimes(1);
		await instance.query("binding", {});
		expect(open).toHaveBeenCalledTimes(2);
	});

	it("rejects relative project paths before reaching the extension", async () => {
		const { instance, open } = reader(() => ({ v: 1, result: null }));
		await expect(instance.query("overview", {}, "work")).rejects.toThrow(/absolute/);
		await expect(instance.act("healthCheck", {}, "work")).rejects.toThrow(/absolute/);
		expect(open).not.toHaveBeenCalled();
	});

	it("fails closed when pi-knowledge is not bundled or answers another version", async () => {
		await expect(reader(() => null, []).instance.query("overview", {})).rejects.toThrow(/not installed/);
		await expect(reader(() => ({ v: 2, result: {} })).instance.query("overview", {})).rejects.toThrow(
			/unexpected answer/,
		);
	});
});

describe("KnowledgeReader symlink & recovery regressions", () => {
	it("rejects symlinked parent directories escaping vaultRoot and preserves dangling file symlinks", async () => {
		const vaultDir = await mkdtemp(join(tmpdir(), "drone-kb-sym-vault-"));
		const outsideDir = await mkdtemp(join(tmpdir(), "drone-kb-sym-out-"));
		try {
			await symlink(outsideDir, join(vaultDir, "Wiki"));
			const { instance } = reader(() => ({ v: 1, result: { state: "bound" } }));
			await expect(instance.act("initSkeleton", { vaultRoot: vaultDir, dryRun: false })).rejects.toThrow(
				/symlink|outside/i,
			);
			await expect(readFile(join(outsideDir, "Index.md"), "utf-8")).rejects.toThrow();

			await rm(join(vaultDir, "Wiki"));
			await symlink(join(outsideDir, "missing.md"), join(vaultDir, "Home.md"));
			const preview = (await instance.act("initSkeleton", {
				vaultRoot: vaultDir,
				dryRun: true,
			})) as KnowledgeSkeletonResult;
			expect(preview.items.find((i) => i.path === "Home.md")?.status).toBe("exists");
		} finally {
			await rm(vaultDir, { recursive: true, force: true });
			await rm(outsideDir, { recursive: true, force: true });
		}
	});

	it("resets cleanly via resetHost even after a failed host start", async () => {
		const open = vi
			.fn()
			.mockRejectedValueOnce(new Error("boom"))
			.mockResolvedValueOnce({
				request: vi.fn(async () => ({ v: 1, result: { ok: true } })),
				callTool: vi.fn(async () => ({})),
				dispose: vi.fn(async () => undefined),
			});
		const instance = new KnowledgeReader({ agentDir: () => "/agent", bundled: () => [PKG], open });
		await expect(instance.query("binding", {})).rejects.toThrow("boom");
		expect(await instance.act("resetHost", {})).toEqual({ reset: true });
		expect(await instance.query("binding", {})).toEqual({ ok: true });
	});
});

describe("KnowledgeReader symlink canonicalization", () => {
	it("canonicalizes symlinked agentDir, cwd, and vaultRoot before forwarding", async () => {
		const base = await realpath(await mkdtemp(join(tmpdir(), "drone-kb-sym-")));
		try {
			const realAgent = join(base, "real-agent");
			const linkAgent = join(base, "link-agent");
			const realProj = join(base, "real-proj");
			const linkProj = join(base, "link-proj");
			const realVault = join(base, "real-vault");
			const linkVault = join(base, "link-vault");
			await mkdir(realAgent);
			await mkdir(realProj);
			await mkdir(realVault);
			await symlink(realAgent, linkAgent);
			await symlink(realProj, linkProj);
			await symlink(realVault, linkVault);

			const request = vi.fn(async () => ({ v: 1, result: { ok: true } }));
			const open = vi.fn(async () => ({
				request,
				callTool: vi.fn(async () => ({})),
				dispose: vi.fn(async () => undefined),
			}));
			const instance = new KnowledgeReader({ agentDir: () => linkAgent, bundled: () => [PKG], open });
			await instance.query("overview", {}, linkProj);
			expect(open).toHaveBeenCalledWith({
				agentDir: realAgent,
				cwd: realAgent,
				extensionPaths: ["/pkg/dist/index.readonly.mjs", "/pkg/dist/index.mjs"],
			});
			expect(request).toHaveBeenCalledWith("pi-knowledge:read", {
				v: 1,
				query: "overview",
				input: {},
				cwd: realProj,
			});

			const skel = (await instance.act(
				"initSkeleton",
				{ vaultRoot: linkVault, dryRun: true },
				linkProj,
			)) as KnowledgeSkeletonResult;
			expect(skel.vaultRoot).toBe(realVault);
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	});
});

describe("KnowledgeReader stale writer lease recovery (P1-1)", () => {
	it("reclaims a stale lock owned by a dead PID and retries once", async () => {
		const base = await realpath(await mkdtemp(join(tmpdir(), "drone-kb-lease-dead-")));
		try {
			const leasesDir = join(base, "pi-knowledge", "leases");
			await mkdir(leasesDir, { recursive: true });
			const lockPath = join(leasesDir, "vault-dead.lock");
			await writeFile(lockPath, JSON.stringify({ pid: 999_999_999 }), "utf8");
			const err = new Error(
				`Knowledge writer is already reserved: ${lockPath}. Stale leases require explicit recovery.`,
			);
			const request = vi
				.fn()
				.mockRejectedValueOnce(err)
				.mockResolvedValueOnce({ v: 1, result: { ok: "recovered" } });
			const dispose = vi.fn(async () => undefined);
			const open = vi.fn(async () => ({ request, callTool: vi.fn(async () => ({})), dispose }));
			const instance = new KnowledgeReader({ agentDir: () => base, bundled: () => [PKG], open });
			expect(await instance.query("overview", {})).toEqual({ ok: "recovered" });
			expect(dispose).toHaveBeenCalledTimes(1);
			expect(open).toHaveBeenCalledTimes(2);
			await expect(readFile(lockPath, "utf8")).rejects.toThrow();
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	});

	it("never deletes a lock owned by a live PID or a symlinked lock file", async () => {
		const base = await realpath(await mkdtemp(join(tmpdir(), "drone-kb-lease-live-")));
		try {
			const leasesDir = join(base, "pi-knowledge", "leases");
			await mkdir(leasesDir, { recursive: true });
			const liveLock = join(leasesDir, "vault-live.lock");
			await writeFile(liveLock, JSON.stringify({ pid: process.pid }), "utf8");
			const openWith = (lock: string) =>
				vi.fn(async () => ({
					request: vi
						.fn()
						.mockRejectedValue(new Error(`Knowledge writer is already reserved: ${lock}. Stale.`)),
					callTool: vi.fn(async () => ({})),
					dispose: vi.fn(async () => undefined),
				}));
			const liveReader = new KnowledgeReader({
				agentDir: () => base,
				bundled: () => [PKG],
				open: openWith(liveLock),
			});
			await expect(liveReader.query("overview", {})).rejects.toThrow(/already reserved/);
			expect(await readFile(liveLock, "utf8")).toContain(String(process.pid));

			const targetFile = join(base, "outside.txt");
			await writeFile(targetFile, JSON.stringify({ pid: 999_999_999 }), "utf8");
			const symLock = join(leasesDir, "vault-sym.lock");
			await symlink(targetFile, symLock);
			const symReader = new KnowledgeReader({
				agentDir: () => base,
				bundled: () => [PKG],
				open: openWith(symLock),
			});
			await expect(symReader.query("overview", {})).rejects.toThrow(/already reserved/);
			expect(await readFile(targetFile, "utf8")).toContain("999999999");
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	});
});
