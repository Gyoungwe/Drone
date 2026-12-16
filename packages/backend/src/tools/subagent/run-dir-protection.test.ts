import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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

it("red 3a (L2): blocks overwriting data/raw/* while protected and restores exact original POSIX mode on restore()", () => {
	const { projectRoot, rawDir, fastq } = makeProject();
	const originalMode = statSync(fastq).mode & 0o7777;
	const handle = protectReadOnlyDirs([rawDir], { projectRoot });
	expect(handle.protected).toBe(true);
	expect(handle.protectedDirs.length).toBe(1);

	if (process.platform !== "win32" && process.getuid?.() !== 0) {
		expect(() => writeFileSync(fastq, "CORRUPTED")).toThrow();
	}

	const restored = handle.restore();
	expect(restored.errors).toEqual([]);
	expect(restored.restored).toBeGreaterThanOrEqual(2);
	expect(statSync(fastq).mode & 0o7777).toBe(originalMode);
	writeFileSync(fastq, "@r1\nACGTACGT\n+\nIIIIIIII\n");
});

it("L2 degrades honestly on win32, chmod failure, symlink escape, or out-of-project dir", () => {
	const { projectRoot, rawDir } = makeProject();
	const outside = mkdtempSync(join(tmpdir(), "drone-l2-out-"));
	tempDirs.push(outside);
	const symlinkDir = join(projectRoot, "data", "linked-raw");
	symlinkSync(outside, symlinkDir, "dir");

	expect(protectReadOnlyDirs([rawDir], { projectRoot, platform: "win32" })).toMatchObject({
		protected: false,
		degradedReason: expect.stringContaining("windows"),
	});
	expect(protectReadOnlyDirs([symlinkDir], { projectRoot })).toMatchObject({
		protected: false,
		degradedReason: expect.stringContaining("symlink"),
	});
	expect(protectReadOnlyDirs([outside], { projectRoot })).toMatchObject({
		protected: false,
		degradedReason: expect.stringContaining("outside_project"),
	});
	const failedChmod = protectReadOnlyDirs([rawDir], {
		projectRoot,
		chmodSyncImpl: () => {
			throw new Error("EPERM");
		},
	});
	expect(failedChmod).toMatchObject({ protected: false, degradedReason: expect.stringContaining("EPERM") });
});

it("red 3b (L4): verifyDirManifest detects added, modified, and deleted files in data/raw/* and uses bounded sampling", () => {
	const { projectRoot, rawDir, fastq } = makeProject();
	const bigFile = join(rawDir, "big.bam");
	writeFileSync(bigFile, Buffer.alloc(1024, 0x41));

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
