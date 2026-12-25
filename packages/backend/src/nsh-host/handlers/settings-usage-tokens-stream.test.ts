import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { clearSessionTokenCache, readSessionTokenUsage } from "./settings-usage-tokens";

const tempDirs: string[] = [];

afterEach(async () => {
	clearSessionTokenCache();
	for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

it("preserves lastEventMs across 512 KiB streaming batches so modelTotalMs stays accurate", async () => {
	const root = await mkdtemp(join(tmpdir(), "nsh-usage-batch-"));
	tempDirs.push(root);
	const agentDir = resolve(join(root, "agent"));
	await mkdir(join(agentDir, "sessions"), { recursive: true });

	const t0 = new Date("2026-12-26T12:00:00.000Z");
	const t1 = new Date(t0.getTime() + 60_000);
	const sessionFile = resolve(join(agentDir, "sessions", "cross-batch-timing.jsonl"));
	const lines = [
		JSON.stringify({ type: "session", id: "s-batch-timing" }),
		JSON.stringify({
			type: "message",
			timestamp: t0.toISOString(),
			message: { role: "user", content: "run analysis" },
		}),
		JSON.stringify({
			type: "message",
			timestamp: t0.toISOString(),
			message: {
				role: "toolResult",
				toolName: "bash",
				content: [{ type: "text", text: "X".repeat(600 * 1024) }],
			},
		}),
		JSON.stringify({
			type: "message",
			timestamp: t1.toISOString(),
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 200,
					output: 100,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 300,
					cost: { total: 0.01 },
				},
			},
		}),
	];
	await writeFile(sessionFile, `${lines.join("\n")}\n`, "utf8");

	const res = readSessionTokenUsage(agentDir, t1);
	expect(res.totals.totalTokens).toBe(300);
	expect(res.timing.modelTotalMs).toBe(60_000);
});
