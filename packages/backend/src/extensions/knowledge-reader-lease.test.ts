import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { BundledExtensionPackage } from "./bundled";
import { KnowledgeReader, reclaimDeadKnowledgeLeases } from "./knowledge-reader";

const PKG: BundledExtensionPackage = {
	name: "@gyoungwe/pi-knowledge",
	key: "pi-knowledge",
	version: "1.2.0",
	root: "/pkg",
	entries: ["/pkg/dist/index.mjs", "/pkg/dist/index.readonly.mjs"],
	skills: [],
};

function readerFailingWithLock(base: string, lockPath: string) {
	return new KnowledgeReader({
		agentDir: () => base,
		bundled: () => [PKG],
		open: vi.fn(async () => ({
			request: vi
				.fn()
				.mockRejectedValue(
					new Error(
						`Knowledge writer is already reserved: ${lockPath}. Stale leases require explicit recovery.`,
					),
				),
			callTool: vi.fn(async () => ({})),
			dispose: vi.fn(async () => undefined),
		})),
	});
}

it("reclaims both vault and index stale leases written in native '<uuid>\\n<pid>\\n' format (P1-1)", async () => {
	const base = await realpath(await mkdtemp(join(tmpdir(), "drone-kb-native-lease-")));
	try {
		const leasesDir = join(base, "pi-knowledge", "leases");
		await mkdir(leasesDir, { recursive: true });
		const vaultLock = join(leasesDir, `${"a".repeat(64)}.lock`);
		const indexLock = join(leasesDir, `${"b".repeat(64)}.lock`);
		await writeFile(vaultLock, "550e8400-e29b-41d4-a716-446655440000\n999999999\n", "utf8");
		await writeFile(indexLock, "550e8400-e29b-41d4-a716-446655440001\n999999999\n", "utf8");

		const request = vi
			.fn()
			.mockRejectedValueOnce(
				new Error(
					`Knowledge writer is already reserved: ${vaultLock}. Stale leases require explicit recovery.`,
				),
			)
			.mockRejectedValueOnce(
				new Error(
					`Knowledge writer is already reserved: ${indexLock}. Stale leases require explicit recovery.`,
				),
			)
			.mockResolvedValueOnce({ v: 1, result: { ok: "recovered-both" } });
		const dispose = vi.fn(async () => undefined);
		const open = vi.fn(async () => ({ request, callTool: vi.fn(async () => ({})), dispose }));
		const instance = new KnowledgeReader({ agentDir: () => base, bundled: () => [PKG], open });

		expect(await instance.query("overview", {})).toEqual({ ok: "recovered-both" });
		expect(dispose).toHaveBeenCalledTimes(2);
		expect(open).toHaveBeenCalledTimes(3);
		await expect(readFile(vaultLock, "utf8")).rejects.toThrow();
		await expect(readFile(indexLock, "utf8")).rejects.toThrow();
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

it("never deletes empty, overflow-PID, prefix-confused, or symlink-parent lock files (P1-1)", async () => {
	const base = await realpath(await mkdtemp(join(tmpdir(), "drone-kb-lease-sec-")));
	try {
		const leasesDir = join(base, "pi-knowledge", "leases");
		const prefixEvilDir = join(base, "pi-knowledge", "leases-evil");
		await mkdir(leasesDir, { recursive: true });
		await mkdir(prefixEvilDir, { recursive: true });

		const emptyLock = join(leasesDir, "creating.lock");
		const overflowLock = join(leasesDir, "overflow.lock");
		const evilLock = join(prefixEvilDir, "target.lock");
		await writeFile(emptyLock, "", "utf8");
		await writeFile(overflowLock, "550e8400-e29b-41d4-a716-446655440000\n4294967296\n", "utf8");
		await writeFile(evilLock, "550e8400-e29b-41d4-a716-446655440000\n999999999\n", "utf8");

		for (const target of [emptyLock, overflowLock, evilLock]) {
			await expect(readerFailingWithLock(base, target).query("overview", {})).rejects.toThrow(
				/already reserved/,
			);
		}
		expect(await readFile(emptyLock, "utf8")).toBe("");
		expect(await readFile(overflowLock, "utf8")).toContain("4294967296");
		expect(await readFile(evilLock, "utf8")).toContain("999999999");

		const realTargetDir = join(base, "outside-leases");
		await mkdir(realTargetDir, { recursive: true });
		const outsideLock = join(realTargetDir, "dead.lock");
		await writeFile(outsideLock, "550e8400-e29b-41d4-a716-446655440000\n999999999\n", "utf8");
		await rm(leasesDir, { recursive: true, force: true });
		await symlink(realTargetDir, leasesDir, process.platform === "win32" ? "junction" : undefined);
		await expect(
			readerFailingWithLock(base, join(leasesDir, "dead.lock")).query("overview", {}),
		).rejects.toThrow(/already reserved/);
		expect(await readFile(outsideLock, "utf8")).toContain("999999999");
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

it("preserves locks on EPERM (live foreign process), symlinked pi-knowledge parent, and injected error paths (P1-1)", async () => {
	const base = await realpath(await mkdtemp(join(tmpdir(), "drone-kb-lease-rt-")));
	const outside = await realpath(await mkdtemp(join(tmpdir(), "drone-kb-lease-out-")));
	try {
		const leasesDir = join(base, "pi-knowledge", "leases");
		await mkdir(leasesDir, { recursive: true });
		const foreignLock = join(leasesDir, "foreign.lock");
		await writeFile(foreignLock, "550e8400-e29b-41d4-a716-446655440000\n424242\n", "utf8");

		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
			const err = new Error("operation not permitted") as NodeJS.ErrnoException;
			err.code = "EPERM";
			throw err;
		});
		try {
			await expect(readerFailingWithLock(base, foreignLock).query("overview", {})).rejects.toThrow(
				/already reserved/,
			);
			expect(await readFile(foreignLock, "utf8")).toContain("424242");
		} finally {
			killSpy.mockRestore();
		}

		// Injected error paths (quotes, newline, traversal outside leases) must never unlink anything.
		const outsideLock = join(outside, "victim.lock");
		await writeFile(outsideLock, "550e8400-e29b-41d4-a716-446655440000\n999999999\n", "utf8");
		const injectedPaths = [
			`"${foreignLock}"`,
			`${join(leasesDir, "..", "..", "victim.lock")}`,
			`foo\n${foreignLock}`,
		];
		for (const injected of injectedPaths) {
			await expect(readerFailingWithLock(base, injected).query("overview", {})).rejects.toThrow(
				/already reserved/,
			);
		}
		expect(await readFile(outsideLock, "utf8")).toContain("999999999");

		// Symlinked intermediate `pi-knowledge` directory must never be traversed for deletion.
		const realKb = join(outside, "real-kb");
		await mkdir(join(realKb, "leases"), { recursive: true });
		const targetLock = join(realKb, "leases", "dead.lock");
		await writeFile(targetLock, "550e8400-e29b-41d4-a716-446655440000\n999999999\n", "utf8");
		await rm(join(base, "pi-knowledge"), { recursive: true, force: true });
		await symlink(realKb, join(base, "pi-knowledge"), process.platform === "win32" ? "junction" : undefined);
		await expect(
			readerFailingWithLock(base, join(base, "pi-knowledge", "leases", "dead.lock")).query("overview", {}),
		).rejects.toThrow(/already reserved/);
		expect(await readFile(targetLock, "utf8")).toContain("999999999");
	} finally {
		await rm(base, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
	}
});

it("reclaimDeadKnowledgeLeases removes dead-PID locks while preserving live locks and rejecting symlinks", async () => {
	const base = await realpath(await mkdtemp(join(tmpdir(), "drone-kb-sweep-")));
	const outside = await realpath(await mkdtemp(join(tmpdir(), "drone-kb-sweep-out-")));
	try {
		const leasesDir = join(base, "pi-knowledge", "leases");
		await mkdir(leasesDir, { recursive: true });
		const deadLock = join(leasesDir, "dead.lock");
		const liveLock = join(leasesDir, "live.lock");
		const unparseableLock = join(leasesDir, "broken.lock");
		const outsideTarget = join(outside, "outside.lock");
		const symlinkLock = join(leasesDir, "sym.lock");
		await writeFile(deadLock, "550e8400-e29b-41d4-a716-446655440000\n999999999\n", "utf8");
		await writeFile(liveLock, `550e8400-e29b-41d4-a716-446655440001\n${process.pid}\n`, "utf8");
		await writeFile(unparseableLock, "not-a-pid", "utf8");
		await writeFile(outsideTarget, "550e8400-e29b-41d4-a716-446655440002\n999999999\n", "utf8");
		await symlink(outsideTarget, symlinkLock);

		expect(reclaimDeadKnowledgeLeases(base)).toBe(1);
		await expect(readFile(deadLock, "utf8")).rejects.toThrow();
		expect(await readFile(liveLock, "utf8")).toContain(String(process.pid));
		expect(await readFile(unparseableLock, "utf8")).toBe("not-a-pid");
		expect(await readFile(outsideTarget, "utf8")).toContain("999999999");

		// Symlinked leases directory must be skipped completely.
		const realLeases = join(outside, "real-leases");
		await mkdir(realLeases, { recursive: true });
		const realDead = join(realLeases, "dead2.lock");
		await writeFile(realDead, "550e8400-e29b-41d4-a716-446655440003\n999999999\n", "utf8");
		await rm(leasesDir, { recursive: true, force: true });
		await symlink(realLeases, leasesDir, process.platform === "win32" ? "junction" : undefined);
		expect(reclaimDeadKnowledgeLeases(base)).toBe(0);
		expect(await readFile(realDead, "utf8")).toContain("999999999");
	} finally {
		await rm(base, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
	}
});
