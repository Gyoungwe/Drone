import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { droneDir } from "../storage/drone-dir";
import { BOT_APPROVALS_FILE, BotApprovalStore } from "./approvals";

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("tightens pre-existing 0644 bot-approvals.json to 0600 on remember", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bot-approvals-mode-"));
	roots.push(dir);
	const approvalsPath = resolve(droneDir(dir), BOT_APPROVALS_FILE);
	mkdirSync(droneDir(dir), { recursive: true });
	writeFileSync(approvalsPath, JSON.stringify({ v: 1, approved: {} }), { mode: 0o644 });
	if (process.platform !== "win32") chmodSync(approvalsPath, 0o644);

	const store = new BotApprovalStore(dir);
	await store.remember(join(dir, "bot.md"), "a".repeat(64), "b".repeat(64));

	expect(store.hasSignedCandidate(join(dir, "bot.md"), "a".repeat(64))).toBe(true);
	if (process.platform !== "win32") {
		expect(statSync(approvalsPath).mode & 0o777).toBe(0o600);
	}
});
