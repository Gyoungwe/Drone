import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext, UsageStatsReport } from "../types";
import { extractSafeCommandNames } from "./settings-usage-commands";
import { shiftUtcDateKey, toUtcDateKey } from "./settings-usage-heatmap";
import { TURN_TIMING_CUSTOM_TYPE } from "./settings-usage-parse";
import { clearSessionTokenCache, getSessionTokenDiskReads } from "./settings-usage-tokens";

type Backend = NshHostContext["backend"];

const ADVERSARIAL_CMD =
	'OPENAI_API_KEY=sk-secret-123 /opt/conda/bin/Rscript --vanilla /Users/alice/secret.R && nohup env FOO=bar samtools view -bS secret.sam | python3 -c "token=abc"';

async function makeFixture(
	onTestFinished: (fn: () => Promise<void> | void) => void,
	archivedIds: string[] = [],
) {
	const root = await mkdtemp(join(tmpdir(), "nsh-usage-bento-"));
	const [agentDir, cwd] = [join(root, "agent"), join(root, "work")];
	await Promise.all([
		mkdir(join(agentDir, "sessions"), { recursive: true }),
		mkdir(join(agentDir, "drone", "nsh"), { recursive: true }),
		mkdir(cwd, { recursive: true }),
	]);
	onTestFinished(() => {
		clearSessionTokenCache();
		return rm(root, { recursive: true, force: true });
	});
	const ctx: NshHostContext = {
		backend: {
			sessions: {
				listSlashCommandsForCwd: vi.fn(async () => []),
				listArchivedSessionIds: vi.fn(async () => archivedIds),
			} as unknown as NonNullable<Backend["sessions"]>,
			packages: {
				listPluginSources: vi.fn(async () => []),
			} as unknown as NonNullable<Backend["packages"]>,
		},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return { root, agentDir, router: createNshRouter(ctx) };
}

function todaySessionLines(today: string): string[] {
	const t0 = Date.parse(`${today}T10:00:00.000Z`);
	return [
		JSON.stringify({ type: "session", version: 3, id: "sess-today", cwd: "/lab/genome-pipe" }),
		JSON.stringify({
			type: "message",
			timestamp: t0,
			message: { role: "system", content: "x".repeat(400) },
		}),
		JSON.stringify({
			type: "message",
			timestamp: t0 + 100,
			message: { role: "user", content: "y".repeat(200) },
		}),
		JSON.stringify({
			type: "message",
			timestamp: t0 + 2100,
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: ADVERSARIAL_CMD } }],
				usage: {
					input: 600,
					output: 300,
					reasoning: 100,
					cacheRead: 200,
					totalTokens: 1100,
					cost: { total: 0.05 },
				},
			},
		}),
		JSON.stringify({
			type: "message",
			timestamp: t0 + 3600,
			message: {
				role: "toolResult",
				toolName: "bash",
				durationMs: 1500,
				isError: false,
				content: "z".repeat(400),
			},
		}),
		JSON.stringify({
			type: "custom",
			customType: TURN_TIMING_CUSTOM_TYPE,
			timestamp: t0 + 3700,
			data: { firstTokenMs: 300, thinkingMs: 600, toolArgsMs: 400, outputMs: 700, ts: t0 + 3700 },
		}),
	];
}

function legacySessionLines(day5: string): string[] {
	const t5 = Date.parse(`${day5}T08:00:00.000Z`);
	return [
		JSON.stringify({ type: "session", version: 3, id: "sess-d5", cwd: "/lab/unregistered-proj" }),
		JSON.stringify({ type: "message", timestamp: t5, message: { role: "user", content: "hello" } }),
		JSON.stringify({
			type: "message",
			timestamp: t5 + 2 * 60 * 60 * 1000,
			message: {
				role: "assistant",
				provider: "ollama",
				model: "qwen3",
				usage: { input: 500, output: 100, totalTokens: 600, cost: 0 },
			},
		}),
		JSON.stringify({
			type: "message",
			timestamp: t5 + 2 * 60 * 60 * 1000 + 500,
			message: { role: "toolResult", toolName: "read", durationMs: 250, isError: true, content: "err" },
		}),
	];
}

function archivedSessionLines(day20: string): string[] {
	const t20 = Date.parse(`${day20}T09:00:00.000Z`);
	return [
		JSON.stringify({ type: "session", version: 3, id: "sess-old", cwd: "/lab/genome-pipe" }),
		JSON.stringify({ type: "message", timestamp: t20, message: { role: "user", content: "old run" } }),
		JSON.stringify({
			type: "message",
			timestamp: t20 + 1000,
			message: {
				role: "assistant",
				provider: "openai",
				model: "gpt-5.4",
				usage: { input: 200, output: 100, totalTokens: 300, cost: { total: 0.02 } },
			},
		}),
	];
}

async function seedBentoSessions(agentDir: string, now: Date) {
	const [today, day5, day20] = [toUtcDateKey(now), shiftUtcDateKey(now, -5), shiftUtcDateKey(now, -20)];
	await writeFile(
		join(agentDir, "drone", "nsh", "projects.json"),
		JSON.stringify([{ id: "p1", name: "Genome Pipeline", cwd: "/lab/genome-pipe" }]),
	);
	const s1Dir = join(agentDir, "sessions", "p1");
	await mkdir(s1Dir, { recursive: true });
	await Promise.all([
		writeFile(join(s1Dir, "sess-today.jsonl"), `${todaySessionLines(today).join("\n")}\n`),
		writeFile(join(s1Dir, "sess-d5.jsonl"), `${legacySessionLines(day5).join("\n")}\n`),
		writeFile(join(s1Dir, "sess-old.jsonl"), `${archivedSessionLines(day20).join("\n")}\n`),
	]);
	return { today, day5, day20 };
}

it("extracts only whitelisted executable basenames and strips secrets, paths, wrappers, and args", () => {
	expect(extractSafeCommandNames(ADVERSARIAL_CMD)).toEqual(["Rscript", "samtools", "python3"]);
	const wrapped =
		'timeout 30s stdbuf -oL sudo -u root /usr/local/bin/snakemake --cores 8 --config key="a && b | c" ; nice -n 5 /bin/git status';
	expect(extractSafeCommandNames(wrapped)).toEqual(["snakemake", "git"]);

	const adversarialCases: Array<[string, string[]]> = [
		['API_KEY="Bearer sk_live_secret12345 tail" python3 script.py', ["python3"]],
		["FOO=$(cat /Users/alice/my_secret_key -n) python3 run.py", ["python3"]],
		['FOO=$(echo "a ) b"; secret_leak_val; echo c) python3 run.py', ["python3"]],
		["FOO=`a; secret_backtick_val; b` python3 run.py", ["python3"]],
		['env -C "/Users/alice/my secret_dir" Rscript run.R', ["Rscript"]],
		['sudo -p "Enter secret_pass now:" python3 run.py', ["python3"]],
		["cat <<EOF > .env\nOPENAI_API_KEY=sk-123\naB3cD4eF5gH6iJ7k\nEOF", ["cat"]],
		["python3 - << 'PYEOF'\nimport os\nsecret_token_999\n", ["python3"]],
		["https://user:pass@example.com/v1/sk_secret_token", []],
		["-rf /tmp/foo && .env && 50 /tmp/bar", []],
		["C:\\Users\\alice\\venv\\Scripts\\python.exe --token=sk-123 /Users/alice/run.py", ["python.exe"]],
		['"C:\\Program Files\\Python312\\python.exe" --token=sk-123', ["python.exe"]],
		['for f in *.bam; do samtools index "$f"; done', ["samtools"]],
		['curl -H "X-Token: $(echo "foo; sk_live_secret123 bar")" https://api.example.com', ["curl"]],
		["# don't leak\necho 'a; sk_live_secret123 '", ["echo"]],
		['echo "hello\nworld" && cat <<EOF\nghp_SecretToken123456\nEOF', ["echo", "cat"]],
		["sudo --user alice python3 run.py", ["python3"]],
		["sudo --user=alice python3 run.py", ["python3"]],
		["exec -a secret_name python3", ["python3"]],
		["sudo --unknown-flag secret_val python3 run.py", []],
		["sudo -Eu alice python3 run.py", []],
		["env -iu SECRET_VAR python3 run.py", []],
		["(# don't\necho 'a; sk_live_secret123 ')", ["echo"]],
	];
	for (const [cmd, expected] of adversarialCases) {
		const got = extractSafeCommandNames(cmd);
		expect(got).toEqual(expected);
		for (const name of got) expect(name).toMatch(/^[A-Za-z0-9._+-]{1,48}$/);
	}

	const stressInput = `cat ${"<<A ".repeat(5000)}\n${"A\n".repeat(5000)}echo ok`;
	const started = performance.now();
	const stressResult = extractSafeCommandNames(stressInput);
	expect(performance.now() - started).toBeLessThan(50);
	expect(stressResult).toEqual(["cat", "echo"]);
});

it("aggregates Bento metrics in a single cached scan across range and date filters without re-reading disk", async ({
	onTestFinished,
}) => {
	const { agentDir, router } = await makeFixture(onTestFinished, ["sess-old"]);
	const { today, day5 } = await seedBentoSessions(agentDir, new Date());

	clearSessionTokenCache();
	const allReport = (await router.invoke("settings.getUsageStats", [{ range: "all" }])) as UsageStatsReport;
	expect(getSessionTokenDiskReads()).toBe(3);
	expect(allReport.range).toBe("all");
	expect(allReport.selectedDate).toBeNull();
	expect(allReport.sessions).toEqual({ total: 3, archived: 1, turns: 3, pricedSessions: 2 });
	expect(allReport.toolsSummary).toEqual({ calls: 2, execDurationMs: 1750, errors: 1 });
	expect(allReport.timing).toMatchObject({
		granular: true,
		firstTokenMs: 300,
		thinkingMs: 600,
		toolArgsMs: 400,
		outputMs: 700,
		toolExecMs: 1750,
	});
	const tb = allReport.tokenBreakdown;
	expect(tb).toBeDefined();
	if (tb) {
		expect(tb.estimatedBreakdown).toBe(true);
		expect(
			tb.toolCallsAndResults + tb.modelThinking + tb.systemAndTools + tb.userAndContext + tb.modelReply,
		).toBe(tb.totalTokens);
	}
	expect(allReport.rankings?.projects).toEqual([
		{ key: "/lab/genome-pipe", name: "Genome Pipeline", sessions: 2, tokens: 1400 },
		{ key: "/lab/unregistered-proj", name: "unregistered-proj", sessions: 1, tokens: 600 },
	]);
	expect(allReport.rankings?.commands.map((c) => c.name)).toEqual(["python3", "Rscript", "samtools"]);
	const serialized = JSON.stringify(allReport);
	for (const secret of ["sk-secret", "alice", "secret.R", "secret.sam", "token=abc", "FOO=bar"]) {
		expect(serialized).not.toContain(secret);
	}

	const r7 = (await router.invoke("settings.getUsageStats", [{ range: "7d" }])) as UsageStatsReport;
	const rDay5 = (await router.invoke("settings.getUsageStats", [{ date: day5 }])) as UsageStatsReport;
	const rToday = (await router.invoke("settings.getUsageStats", [{ date: today }])) as UsageStatsReport;
	expect(getSessionTokenDiskReads()).toBe(3);

	expect(r7.sessions).toEqual({ total: 2, archived: 0, turns: 2, pricedSessions: 1 });
	expect(r7.tokenTotals.totalTokens).toBe(1700);
	expect(rDay5.selectedDate).toBe(day5);
	expect(rDay5.timing).toEqual({
		granular: false,
		activeDurationMs: 600_250,
		modelRequests: 1,
		modelTotalMs: 600_000,
		toolExecMs: 250,
		otherMs: 0,
		avgOutputTokPerSec: 0.2,
	});
	expect(rDay5.timing?.firstTokenMs).toBeUndefined();
	expect(rToday.heatmap.find((p) => p.date === today)).toMatchObject({
		tokens: 1100,
		sessions: 1,
		toolCalls: 1,
	});
	expect(rToday.heatmap.find((p) => p.date === day5)).toMatchObject({
		tokens: 600,
		sessions: 1,
		toolCalls: 1,
	});
});

it("safely returns 0 avgOutputTokPerSec when modelTotalMs is 0 and rejects invalid query params", async ({
	onTestFinished,
}) => {
	const { agentDir, router } = await makeFixture(onTestFinished);
	const today = toUtcDateKey(new Date());
	const dir = join(agentDir, "sessions", "zero");
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "s-zero.jsonl"),
		`${JSON.stringify({
			type: "message",
			timestamp: `${today}T12:00:00.000Z`,
			message: { role: "assistant", model: "m1", usage: { input: 10, output: 50, totalTokens: 60 } },
		})}\n`,
	);

	const report = (await router.invoke("settings.getUsageStats", [])) as UsageStatsReport;
	expect(report.timing?.granular).toBe(false);
	expect(report.timing?.modelTotalMs).toBe(0);
	expect(report.timing?.avgOutputTokPerSec).toBe(0);
	expect(Number.isFinite(report.timing?.avgOutputTokPerSec)).toBe(true);

	await expect(router.invoke("settings.getUsageStats", [{ date: "2026-02-31" }])).rejects.toThrow(
		/Invalid usage date/,
	);
	await expect(router.invoke("settings.getUsageStats", [{ date: "../etc/passwd" }])).rejects.toThrow(
		/Invalid usage date/,
	);
	await expect(router.invoke("settings.getUsageStats", [{ date: 20261216 }])).rejects.toThrow(
		/Invalid usage date/,
	);
	await expect(router.invoke("settings.getUsageStats", [{ range: "99d" }])).rejects.toThrow(
		/Invalid usage range/,
	);
});

it("refreshes cache on file update, ignores zero turn_timing entries, and safely extracts Windows project basenames", async ({
	onTestFinished,
}) => {
	const { agentDir, router } = await makeFixture(onTestFinished);
	const today = toUtcDateKey(new Date());
	const dir = join(agentDir, "sessions", "win");
	await mkdir(dir, { recursive: true });
	const file = join(dir, "s-win.jsonl");
	const baseLines = [
		JSON.stringify({ type: "session", version: 3, id: "s-win", cwd: "C:\\Users\\alice\\BioPipeline" }),
		JSON.stringify({
			type: "custom",
			customType: TURN_TIMING_CUSTOM_TYPE,
			timestamp: `${today}T09:00:00.000Z`,
			data: { firstTokenMs: 0, thinkingMs: 0, toolArgsMs: 0, outputMs: 0 },
		}),
		JSON.stringify({
			type: "message",
			timestamp: `${today}T09:01:00.000Z`,
			message: { role: "assistant", model: "m1", usage: { input: 100, output: 20, totalTokens: 120 } },
		}),
	];
	await writeFile(file, `${baseLines.join("\n")}\n`);
	clearSessionTokenCache();

	const first = (await router.invoke("settings.getUsageStats", [])) as UsageStatsReport;
	expect(getSessionTokenDiskReads()).toBe(1);
	expect(first.timing?.granular).toBe(false);
	expect(first.rankings?.projects).toEqual([
		{ key: "C:\\Users\\alice\\BioPipeline", name: "BioPipeline", sessions: 1, tokens: 120 },
	]);

	await writeFile(
		file,
		`${[
			...baseLines,
			JSON.stringify({
				type: "message",
				timestamp: `${today}T09:02:00.000Z`,
				message: { role: "assistant", model: "m1", usage: { input: 80, output: 20, totalTokens: 100 } },
			}),
		].join("\n")}\n`,
	);
	const second = (await router.invoke("settings.getUsageStats", [])) as UsageStatsReport;
	expect(getSessionTokenDiskReads()).toBe(2);
	expect(second.tokenTotals.totalTokens).toBe(220);
});
