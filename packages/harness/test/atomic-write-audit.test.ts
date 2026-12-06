import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionAuditLog } from "../src/permissions/audit.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("PermissionAuditLog atomic truncation", () => {
	it("truncates safely via unique temp file even when fixed <path>.tmp is occupied", () => {
		const dir = makeTempDir("drone-audit-");
		const auditPath = join(dir, "permission-audit.jsonl");
		// Seed > 1 MiB of valid JSONL lines so the next record triggers truncation.
		const line = `${JSON.stringify({ t: "2026-01-01T00:00:00.000Z", tool: "bash", action: "ask", text: "x".repeat(200) })}\n`;
		writeFileSync(auditPath, line.repeat(5000), "utf8");
		expect(statSync(auditPath).size).toBeGreaterThan(1024 * 1024);

		// Occupy the fixed `${auditPath}.tmp` path with a directory: fixed-tmp writers fail here.
		mkdirSync(`${auditPath}.tmp`);

		const log = new PermissionAuditLog(auditPath);
		log.record({
			t: "2026-12-07T00:00:00.000Z",
			tool: "bash",
			action: "deny",
			text: "rm -rf /",
		});

		expect(statSync(auditPath).size).toBeLessThanOrEqual(512 * 1024);
		const leftover = readdirSync(dir).filter(
			(name) => name.startsWith("permission-audit.jsonl.") && name !== "permission-audit.jsonl.tmp",
		);
		expect(leftover).toEqual([]);
	});
});
