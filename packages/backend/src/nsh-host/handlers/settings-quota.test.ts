import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubscriptionQuotaSnapshot } from "@drone/shared";
import { beforeEach, expect, it, vi } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext } from "../types";

const getSubscriptionQuotaMock =
	vi.fn<(options?: { force?: boolean }) => Promise<SubscriptionQuotaSnapshot>>();

vi.mock("../../settings/subscription-quota", () => ({
	getSubscriptionQuota: (options?: { force?: boolean }) => getSubscriptionQuotaMock(options),
	invalidateSubscriptionQuota: () => undefined,
}));

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "nsh-quota-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return { agentDir, ctx };
}

function makeAntigravityQuota(): SubscriptionQuotaSnapshot {
	return {
		providers: [
			{
				providerId: "antigravity",
				label: "Antigravity",
				fetchedAt: 1_700_000_000_000,
				groups: [
					{
						name: "default",
						buckets: [
							{ id: "b1", window: "5h", label: "5h", usedPercent: 20, remainingPercent: 80 },
							{ id: "b2", window: "weekly", label: "7d", usedPercent: 35, remainingPercent: 65 },
						],
					},
				],
			},
		],
	};
}

beforeEach(() => {
	getSubscriptionQuotaMock.mockReset();
});

it("returns real isolated Antigravity account email for settings.accountQuota and statusBar.quota", async ({
	onTestFinished,
}) => {
	const { agentDir, ctx } = await makeCtx(onTestFinished);
	const appDataDir = join(agentDir, "drone", "antigravity", ".gemini", "antigravity-cli");
	await mkdir(appDataDir, { recursive: true });
	await writeFile(
		join(appDataDir, "antigravity-oauth-token-unified"),
		JSON.stringify({ id_token_email: "vennariinouye@gmail.com" }),
	);
	getSubscriptionQuotaMock.mockResolvedValue(makeAntigravityQuota());

	const router = createNshRouter(ctx);
	const expected = {
		provider: "antigravity",
		accountName: "vennariinouye@gmail.com",
		fiveHourRemainingPct: 80,
		sevenDayRemainingPct: 65,
	};
	expect(await router.invoke("settings.accountQuota", [])).toEqual(expected);
	expect(await router.invoke("statusBar.quota", [])).toEqual(expected);
	expect(getSubscriptionQuotaMock).toHaveBeenCalledWith(undefined);
	await router.invoke("statusBar.quota", [{ force: true }]);
	expect(getSubscriptionQuotaMock).toHaveBeenLastCalledWith({ force: true });
	await router.invoke("settings.accountQuota", [{ force: true }]);
	expect(getSubscriptionQuotaMock).toHaveBeenLastCalledWith({ force: true });
});

it("falls back to provider label when no isolated Antigravity email exists", async ({ onTestFinished }) => {
	const { ctx } = await makeCtx(onTestFinished);
	getSubscriptionQuotaMock.mockResolvedValue(makeAntigravityQuota());

	const router = createNshRouter(ctx);
	const expected = {
		provider: "antigravity",
		accountName: "Antigravity",
		fiveHourRemainingPct: 80,
		sevenDayRemainingPct: 65,
	};
	expect(await router.invoke("settings.accountQuota", [])).toEqual(expected);
	expect(await router.invoke("statusBar.quota", [])).toEqual(expected);
	expect(getSubscriptionQuotaMock).toHaveBeenCalledWith(undefined);
	await router.invoke("statusBar.quota", [{ force: true }]);
	expect(getSubscriptionQuotaMock).toHaveBeenLastCalledWith({ force: true });
	await router.invoke("settings.accountQuota", [{ force: true }]);
	expect(getSubscriptionQuotaMock).toHaveBeenLastCalledWith({ force: true });
});

it("prefers accountEmail/account on non-Antigravity providers and falls back to label", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const snapshot = {
		providers: [
			{
				providerId: "claude",
				label: "Claude",
				accountEmail: "researcher@lab.org",
				fetchedAt: 1_700_000_000_000,
				groups: [
					{
						name: "default",
						buckets: [
							{ id: "c1", window: "5h", label: "5h", usedPercent: 10, remainingPercent: 90 },
							{ id: "c2", window: "weekly", label: "7d", usedPercent: 40, remainingPercent: 60 },
						],
					},
				],
			},
			{
				providerId: "openai",
				label: "OpenAI",
				account: "codex@lab.org",
				fetchedAt: 1_700_000_000_000,
				groups: [
					{
						name: "default",
						buckets: [
							{ id: "o1", window: "5h", label: "5h", usedPercent: 50, remainingPercent: 50 },
							{ id: "o2", window: "weekly", label: "7d", usedPercent: 25, remainingPercent: 75 },
						],
					},
				],
			},
		],
	} as unknown as SubscriptionQuotaSnapshot;
	getSubscriptionQuotaMock.mockResolvedValue(snapshot);

	const router = createNshRouter(ctx);
	expect(await router.invoke("settings.accountQuota", [])).toEqual({
		provider: "claude",
		accountName: "researcher@lab.org",
		fiveHourRemainingPct: 90,
		sevenDayRemainingPct: 60,
		providers: [
			{
				provider: "claude",
				accountName: "researcher@lab.org",
				fiveHourRemainingPct: 90,
				sevenDayRemainingPct: 60,
			},
			{
				provider: "openai",
				accountName: "codex@lab.org",
				fiveHourRemainingPct: 50,
				sevenDayRemainingPct: 75,
			},
		],
	});
});
