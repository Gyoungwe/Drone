import { describe, expect, it, vi } from "vitest";
import {
	createSubscriptionQuotaService,
	parseAgyUsageOutput,
	type QuotaExecFile,
} from "./subscription-quota";

const SAMPLE_AGY_JSON = JSON.stringify({
	status: "SUCCESS",
	command: {
		name: "usage",
		data: {
			groups: [
				{
					name: "Gemini Models",
					buckets: [
						{
							id: "gemini-weekly",
							window: "weekly",
							remaining_fraction: 0.3069,
							reset_time: "2026-12-12T21:51:19Z",
						},
						{
							id: "gemini-5h",
							window: "5h",
							remaining_fraction: 0.9441,
							reset_time: "2026-12-09T13:12:13Z",
						},
					],
				},
				{
					name: "Claude and GPT models",
					buckets: [
						{
							id: "claude-5h",
							window: "5h",
							remaining_fraction: 0.2,
							reset_time: "2026-12-09T14:00:00Z",
						},
					],
				},
			],
		},
	},
});

const LOGGED_IN_STATUS = {
	installed: true,
	loggedIn: true,
	authMode: "local-cli" as const,
	version: null,
	account: "user@example.com",
	source: "agy-cli" as const,
	binaryPath: "/usr/local/bin/agy",
};

describe("parseAgyUsageOutput", () => {
	it("parses standard agy usage --json output into used/remaining percentages and resetAt", () => {
		const parsed = parseAgyUsageOutput(SAMPLE_AGY_JSON, 1733740000000);
		expect(parsed).not.toBeNull();
		expect(parsed?.providerId).toBe("antigravity");
		expect(parsed?.label).toBe("Antigravity");
		expect(parsed?.groups).toHaveLength(2);
		const gemini = parsed?.groups[0];
		expect(gemini?.name).toBe("Gemini Models");
		expect(gemini?.buckets[0]).toEqual({
			id: "gemini-weekly",
			window: "weekly",
			label: "7d",
			usedPercent: 69,
			remainingPercent: 31,
			resetAt: "2026-12-12T21:51:19Z",
		});
		expect(gemini?.buckets[1]).toEqual({
			id: "gemini-5h",
			window: "5h",
			label: "5h",
			usedPercent: 6,
			remainingPercent: 94,
			resetAt: "2026-12-09T13:12:13Z",
		});
	});

	it("clamps out-of-range remaining_fraction and drops invalid reset_time", () => {
		const raw = JSON.stringify({
			status: "SUCCESS",
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Test",
							buckets: [
								{ id: "b1", window: "5h", remaining_fraction: 1.4, reset_time: "not-a-date" },
								{ id: "b2", window: "weekly", remaining_fraction: -0.2 },
							],
						},
					],
				},
			},
		});
		const parsed = parseAgyUsageOutput(raw, 100);
		expect(parsed?.groups[0]?.buckets).toEqual([
			{ id: "b1", window: "5h", label: "5h", usedPercent: 0, remainingPercent: 100 },
			{ id: "b2", window: "weekly", label: "7d", usedPercent: 100, remainingPercent: 0 },
		]);
	});

	it("returns null on malformed JSON or non-SUCCESS status", () => {
		expect(parseAgyUsageOutput("{bad", 100)).toBeNull();
		expect(parseAgyUsageOutput(JSON.stringify({ status: "ERROR" }), 100)).toBeNull();
	});
});

describe("createSubscriptionQuotaService: caching and login", () => {
	it("returns empty providers with zero process spawn and zero keychain probe when Drone isolated login is absent", async () => {
		const execFile = vi.fn<QuotaExecFile>();
		const detectAntigravityStatus = vi.fn(async () => LOGGED_IN_STATUS);
		const service = createSubscriptionQuotaService({
			detectAntigravityStatus,
			hasDroneAgyLogin: () => false,
			getAgentDir: () => "/tmp/agent",
			resolveAgyBinary: () => "/usr/local/bin/agy",
			execFile,
		});
		const snapshot = await service.getSubscriptionQuota();
		expect(snapshot).toEqual({ providers: [] });
		expect(execFile).not.toHaveBeenCalled();
		expect(detectAntigravityStatus).not.toHaveBeenCalled();
	});

	it("caches for 5 minutes and bypasses cache when force is true", async () => {
		let currentTime = 1_000_000;
		const execFile = vi.fn<QuotaExecFile>(async () => ({ stdout: SAMPLE_AGY_JSON, stderr: "" }));
		const service = createSubscriptionQuotaService({
			now: () => currentTime,
			detectAntigravityStatus: vi.fn(async () => LOGGED_IN_STATUS),
			resolveAgyBinary: () => "/usr/local/bin/agy",
			hasDroneAgyLogin: () => true,
			buildDroneAgyEnv: (base) => ({ ...base, GEMINI_HOME: "/tmp/drone-gemini" }),
			getAgentDir: () => "/tmp/agent",
			execFile,
		});

		const first = await service.getSubscriptionQuota();
		expect(first.providers).toHaveLength(1);
		expect(execFile).toHaveBeenCalledTimes(1);
		expect(execFile).toHaveBeenCalledWith(
			"/usr/local/bin/agy",
			["usage", "--json"],
			expect.objectContaining({
				env: expect.objectContaining({
					GEMINI_HOME: "/tmp/drone-gemini",
					AGY_CLI_DISABLE_AUTO_UPDATE: "1",
				}),
			}),
		);
		expect(execFile.mock.calls[0]?.[2]?.timeout).toBe(25_000);

		currentTime += 60_000;
		await service.getSubscriptionQuota();
		expect(execFile).toHaveBeenCalledTimes(1);

		await service.getSubscriptionQuota({ force: true });
		expect(execFile).toHaveBeenCalledTimes(2);

		currentTime += 5 * 60 * 1000 + 1;
		await service.getSubscriptionQuota();
		expect(execFile).toHaveBeenCalledTimes(3);
	});
});

describe("createSubscriptionQuotaService: dedup and stale fallback", () => {
	it("deduplicates concurrent in-flight requests", async () => {
		let resolveExec!: (v: { stdout: string; stderr: string }) => void;
		const execFile = vi.fn<QuotaExecFile>(
			() =>
				new Promise((resolve) => {
					resolveExec = resolve;
				}),
		);
		const service = createSubscriptionQuotaService({
			detectAntigravityStatus: vi.fn(async () => LOGGED_IN_STATUS),
			resolveAgyBinary: () => "/usr/local/bin/agy",
			hasDroneAgyLogin: () => true,
			buildDroneAgyEnv: (base) => ({ ...base, GEMINI_HOME: "/tmp/drone-gemini" }),
			getAgentDir: () => "/tmp/agent",
			execFile,
		});

		const p1 = service.getSubscriptionQuota();
		const p2 = service.getSubscriptionQuota();
		const p3 = service.getSubscriptionQuota({ force: true });
		await vi.waitFor(() => {
			expect(execFile).toHaveBeenCalledTimes(1);
		});
		resolveExec({ stdout: SAMPLE_AGY_JSON, stderr: "" });
		const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
		expect(execFile).toHaveBeenCalledTimes(1);
		expect(r1).toEqual(r2);
		expect(r1).toEqual(r3);
	});

	it("preserves previous snapshot as stale with sanitized error on timeout or failure", async () => {
		let currentTime = 1_000_000;
		const execFile = vi
			.fn<QuotaExecFile>()
			.mockResolvedValueOnce({ stdout: SAMPLE_AGY_JSON, stderr: "" })
			.mockRejectedValueOnce(
				Object.assign(new Error("Bearer ya29.secret-token failed"), {
					killed: true,
					code: "ETIMEDOUT",
				}),
			);
		const service = createSubscriptionQuotaService({
			now: () => currentTime,
			detectAntigravityStatus: vi.fn(async () => LOGGED_IN_STATUS),
			resolveAgyBinary: () => "/usr/local/bin/agy",
			hasDroneAgyLogin: () => true,
			buildDroneAgyEnv: (base) => ({ ...base, GEMINI_HOME: "/tmp/drone-gemini" }),
			getAgentDir: () => "/tmp/agent",
			execFile,
		});

		const fresh = await service.getSubscriptionQuota();
		expect(fresh.providers[0]?.stale).toBeUndefined();

		currentTime += 6 * 60 * 1000;
		const stale = await service.getSubscriptionQuota();
		expect(stale.providers).toHaveLength(1);
		expect(stale.providers[0]?.stale).toBe(true);
		expect(stale.providers[0]?.error).toBe("Quota request timed out");
		expect(stale.providers[0]?.error).not.toContain("ya29");
		expect(stale.providers[0]?.groups).toEqual(fresh.providers[0]?.groups);
	});
});

describe("createSubscriptionQuotaService: initial failure recovery", () => {
	it("does not cache an initial uncached failure for 5 minutes so retries can recover", async () => {
		let currentTime = 1_000_000;
		const execFile = vi
			.fn<QuotaExecFile>()
			.mockRejectedValueOnce(new Error("cold start timeout"))
			.mockResolvedValueOnce({ stdout: SAMPLE_AGY_JSON, stderr: "" });
		const service = createSubscriptionQuotaService({
			now: () => currentTime,
			detectAntigravityStatus: vi.fn(async () => LOGGED_IN_STATUS),
			resolveAgyBinary: () => "/usr/local/bin/agy",
			hasDroneAgyLogin: () => true,
			buildDroneAgyEnv: (base) => ({ ...base, GEMINI_HOME: "/tmp/drone-gemini" }),
			getAgentDir: () => "/tmp/agent",
			execFile,
		});

		const first = await service.getSubscriptionQuota();
		expect(first).toEqual({ providers: [] });
		expect(execFile).toHaveBeenCalledTimes(1);

		currentTime += 30_000;
		const recovered = await service.getSubscriptionQuota();
		expect(execFile).toHaveBeenCalledTimes(2);
		expect(recovered.providers).toHaveLength(1);
		expect(recovered.providers[0]?.providerId).toBe("antigravity");
	});

	it("retries once automatically on transient EOF / ECONNRESET network errors from agy usage", async () => {
		const execFile = vi
			.fn<QuotaExecFile>()
			.mockRejectedValueOnce(new Error('Get "https://www.googleapis.com/oauth2/v2/userinfo": EOF'))
			.mockResolvedValueOnce({ stdout: SAMPLE_AGY_JSON, stderr: "" });
		const service = createSubscriptionQuotaService({
			detectAntigravityStatus: vi.fn(async () => LOGGED_IN_STATUS),
			resolveAgyBinary: () => "/usr/local/bin/agy",
			hasDroneAgyLogin: () => true,
			buildDroneAgyEnv: (base) => ({ ...base, GEMINI_HOME: "/tmp/drone-gemini" }),
			getAgentDir: () => "/tmp/agent",
			execFile,
		});

		const snapshot = await service.getSubscriptionQuota();
		expect(execFile).toHaveBeenCalledTimes(2);
		expect(snapshot.providers).toHaveLength(1);
		expect(snapshot.providers[0]?.providerId).toBe("antigravity");
	});
});

describe("createSubscriptionQuotaService: invalidation", () => {
	it("invalidate() clears snapshot/stale cache and prevents in-flight stale fetches from overwriting", async () => {
		let resolveFirst!: (v: { stdout: string; stderr: string }) => void;
		const execFile = vi
			.fn<QuotaExecFile>()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveFirst = resolve;
					}),
			)
			.mockResolvedValueOnce({ stdout: SAMPLE_AGY_JSON, stderr: "" });
		const service = createSubscriptionQuotaService({
			detectAntigravityStatus: vi.fn(async () => LOGGED_IN_STATUS),
			resolveAgyBinary: () => "/usr/local/bin/agy",
			hasDroneAgyLogin: () => true,
			buildDroneAgyEnv: (base) => ({ ...base, GEMINI_HOME: "/tmp/drone-gemini" }),
			getAgentDir: () => "/tmp/agent",
			execFile,
		});

		const stalePending = service.getSubscriptionQuota();
		await vi.waitFor(() => expect(execFile).toHaveBeenCalledTimes(1));
		service.invalidate();

		const fresh = await service.getSubscriptionQuota();
		expect(execFile).toHaveBeenCalledTimes(2);
		expect(fresh.providers).toHaveLength(1);

		resolveFirst({ stdout: SAMPLE_AGY_JSON, stderr: "" });
		expect(await stalePending).toEqual({ providers: [] });

		service.invalidate();
		execFile.mockRejectedValueOnce(new Error("network down"));
		expect(await service.getSubscriptionQuota()).toEqual({ providers: [] });
	});
});
