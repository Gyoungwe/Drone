import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	buildComputeOperationId,
	captureDirManifest,
	createComputeIdempotencyStore,
	protectReadOnlyDirs,
	verifyDirManifest,
} from "./run-dir-protection";

const tempDirs: string[] = [];
const DIR_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

function trySymlinkFile(target: string, linkPath: string): boolean {
	try {
		symlinkSync(target, linkPath, "file");
		return true;
	} catch (error) {
		if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return false;
		throw error;
	}
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeProject() {
	const projectRoot = mkdtempSync(join(tmpdir(), "drone-l2-proj-"));
	tempDirs.push(projectRoot);
	const rawDir = join(projectRoot, "data", "raw");
	mkdirSync(rawDir, { recursive: true });
	const fastq = join(rawDir, "sample.fastq");
	writeFileSync(fastq, "@r1\nACGTACGT\n+\nIIIIIIII\n", { mode: 0o640 });
	return { projectRoot, rawDir, fastq };
}

it("red 3a (L2): blocks overwriting data/raw/* on POSIX, restores exact original mode, and degrades honestly on Windows", () => {
	const { projectRoot, rawDir, fastq } = makeProject();
	const originalMode = statSync(fastq).mode & 0o7777;
	const handle = protectReadOnlyDirs([rawDir], { projectRoot });
	if (process.platform === "win32") {
		expect(handle).toMatchObject({
			protected: false,
			protectedDirs: [],
			degradedReason: "windows_posix_chmod_unavailable",
		});
		expect(handle.restore()).toEqual({ restored: 0, errors: [] });
		return;
	}
	expect(handle.protected).toBe(true);
	expect(handle.protectedDirs.length).toBe(1);
	if (process.getuid?.() !== 0) {
		expect(() => writeFileSync(fastq, "CORRUPTED")).toThrow();
	}
	const restored = handle.restore();
	expect(restored.errors).toEqual([]);
	expect(restored.restored).toBeGreaterThanOrEqual(2);
	expect(statSync(fastq).mode & 0o7777).toBe(originalMode);
	writeFileSync(fastq, "@r1\nACGTACGT\n+\nIIIIIIII\n");
});

it("L2 degrades honestly on win32, .., outside-project, symlink escape, parent symlink, symlink child, and partial chmod rollback", () => {
	const { projectRoot, rawDir, fastq } = makeProject();
	const outside = mkdtempSync(join(tmpdir(), "drone-l2-out-"));
	tempDirs.push(outside);
	const outsideFile = join(outside, "ext.fastq");
	writeFileSync(outsideFile, "external", { mode: 0o644 });
	const outsideModeBefore = statSync(outsideFile).mode & 0o7777;
	const symlinkDir = join(projectRoot, "data", "linked-raw");
	symlinkSync(outside, symlinkDir, DIR_LINK_TYPE);
	const parentLink = join(projectRoot, "data", "linked-parent");
	symlinkSync(join(projectRoot, "data"), parentLink, DIR_LINK_TYPE);

	expect(protectReadOnlyDirs([rawDir], { projectRoot, platform: "win32" })).toMatchObject({
		protected: false,
		degradedReason: expect.stringContaining("windows"),
	});
	expect(protectReadOnlyDirs(["../outside"], { projectRoot, platform: "linux" })).toMatchObject({
		protected: false,
	});
	expect(protectReadOnlyDirs([symlinkDir], { projectRoot, platform: "linux" })).toMatchObject({
		protected: false,
		degradedReason: expect.stringContaining("symlink"),
	});
	expect(protectReadOnlyDirs([join(parentLink, "raw")], { projectRoot, platform: "linux" })).toMatchObject({
		protected: false,
		degradedReason: expect.stringContaining("symlink"),
	});
	expect(protectReadOnlyDirs([outside], { projectRoot, platform: "linux" })).toMatchObject({
		protected: false,
		degradedReason: expect.stringContaining("outside_project"),
	});

	// Directory containing a symlink child must be rejected without modifying the external target's permissions.
	const dirWithChildLink = join(projectRoot, "data", "with-link");
	mkdirSync(dirWithChildLink, { recursive: true });
	const childLinkCreated = trySymlinkFile(outsideFile, join(dirWithChildLink, "escape.fastq"));
	if (childLinkCreated) {
		expect(protectReadOnlyDirs([dirWithChildLink], { projectRoot, platform: "linux" })).toMatchObject({
			protected: false,
			degradedReason: expect.stringContaining("symlink_entry_rejected"),
		});
		expect(statSync(outsideFile).mode & 0o7777).toBe(outsideModeBefore);
	}

	// Partial chmod failure must roll back previously chmodded entries to their original modes.
	const secondFile = join(rawDir, "z-second.fastq");
	writeFileSync(secondFile, "data2", { mode: 0o640 });
	const calls: Array<{ path: string; mode: number }> = [];
	const failedPartial = protectReadOnlyDirs([rawDir], {
		projectRoot,
		platform: "linux",
		chmodSyncImpl: (target, mode) => {
			calls.push({ path: target, mode });
			if (calls.length === 2) throw new Error("EPERM");
			if (process.platform !== "win32") chmodSync(target, mode);
		},
	});
	expect(failedPartial).toMatchObject({ protected: false, degradedReason: expect.stringContaining("EPERM") });
	// 1st chmod applied, 2nd threw, 3rd call rolled back 1st entry to its original mode.
	expect(calls.length).toBe(3);
	expect(calls[2]?.path).toBe(calls[0]?.path);
	expect((calls[2]?.mode ?? 0) & 0o200).toBe(0o200);
	if (process.platform !== "win32") {
		expect(statSync(fastq).mode & 0o200).toBe(0o200);
	}
});

it("red 3b (L4): verifyDirManifest detects added, modified, deleted, and symlink-replaced files with bounded sampling", () => {
	const { projectRoot, rawDir, fastq } = makeProject();
	const bigFile = join(rawDir, "big.bam");
	const bigBuf = Buffer.alloc(4096, 0x41);
	bigBuf.write("TAIL", bigBuf.length - 4);
	writeFileSync(bigFile, bigBuf);

	const opts = { projectRoot, maxFullHashBytes: 128, sampleBytes: 64 };
	const before = captureDirManifest([rawDir], opts);
	expect(before.entries["data/raw/sample.fastq"]?.hashMode).toBe("full");
	expect(before.entries["data/raw/big.bam"]?.hashMode).toBe("head_tail_sample");
	expect(verifyDirManifest(before, captureDirManifest([rawDir], opts))).toMatchObject({
		ok: true,
		alerts: [],
	});

	writeFileSync(fastq, "@r1\nTTTTTTTT\n+\nIIIIIIII\n");
	unlinkSync(bigFile);
	writeFileSync(join(rawDir, "rogue.txt"), "injected");

	const diff = verifyDirManifest(before, captureDirManifest([rawDir], opts));
	expect(diff.ok).toBe(false);
	expect(diff.modified).toEqual(["data/raw/sample.fastq"]);
	expect(diff.deleted).toEqual(["data/raw/big.bam"]);
	expect(diff.added).toEqual(["data/raw/rogue.txt"]);
	expect(diff.alerts.length).toBe(3);

	// Replacing a protected file with a symlink or adding a rogue symlink must be caught without following it.
	const outside = mkdtempSync(join(tmpdir(), "drone-l4-out-"));
	tempDirs.push(outside);
	const decoy = join(outside, "decoy.fastq");
	writeFileSync(decoy, "@r1\nACGTACGT\n+\nIIIIIIII\n");
	unlinkSync(fastq);
	if (trySymlinkFile(decoy, fastq) && trySymlinkFile(decoy, join(rawDir, "rogue-link"))) {
		const symlinkDiff = verifyDirManifest(before, captureDirManifest([rawDir], opts));
		expect(symlinkDiff.ok).toBe(false);
		expect(symlinkDiff.modified).toContain("data/raw/sample.fastq");
		expect(symlinkDiff.added).toContain("data/raw/rogue-link");
		expect(symlinkDiff.alerts.some((a) => a.includes("replaced with symlink"))).toBe(true);
		expect(symlinkDiff.alerts.some((a) => a.includes("unexpected symlink added"))).toBe(true);
	}
});

it("L5: buildComputeOperationId is deterministic and idempotency store blocks duplicate submissions across reloads", () => {
	const storeDir = mkdtempSync(join(tmpdir(), "drone-l5-store-"));
	tempDirs.push(storeDir);
	const storePath = join(storeDir, "compute-idempotency.json");

	const sha = "a".repeat(64);
	const op1 = buildComputeOperationId("T4-compute", sha);
	expect(op1).toBe(buildComputeOperationId("T4-compute", sha.toUpperCase()));
	expect(op1).toMatch(/^op_[a-f0-9]{32}$/);
	expect(op1).not.toBe(buildComputeOperationId("T4-compute", "b".repeat(64)));

	const store = createComputeIdempotencyStore(storePath);
	expect(
		store.claim({
			operationId: op1,
			ticketId: "T4-compute",
			planSha256: sha,
			jobId: "slurm-1001",
			submittedAt: "2026-12-16T00:00:00.000Z",
		}),
	).toMatchObject({ accepted: true });

	const reloaded = createComputeIdempotencyStore(storePath);
	expect(reloaded.has(op1)).toBe(true);
	expect(
		reloaded.claim({
			operationId: op1,
			ticketId: "T4-compute",
			planSha256: sha,
			jobId: "slurm-1002",
			submittedAt: "2026-12-16T00:01:00.000Z",
		}),
	).toEqual({ accepted: false, existing: expect.objectContaining({ jobId: "slurm-1001" }) });
});
