import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Shared from "@drone/shared";
import {
	AppContract,
	BackgroundJobsContract,
	ComputeContract,
	channelOf,
	DecisionModelContract,
	DispatchContract,
	HandoffsContract,
	ItemsContract,
	MemoryContract,
	PermissionsContract,
	ProjectSpaceContract,
	QuotaContract,
	ResourceBriefsContract,
	SessionsContract,
	SettingsContract,
	SubagentsContract,
} from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

vi.mock("electron", () => ({
	ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
	BrowserWindow: { fromWebContents: vi.fn(() => null) },
	protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
	net: { fetch: vi.fn() },
}));

import { isRemoteIpAllowed } from "./network";
import {
	assertMobileMethodAllowed,
	DESKTOP_ONLY_CHANNELS,
	MobileGatewayPolicyError,
	READONLY_ALLOWED_CHANNELS,
	redactMobileBroadcastPayload,
	redactMobileInvokeResult,
} from "./policy";
import { createMobileGateway } from "./server";

/**
 * 移动端 collaborate 模式显式允许的写操作白名单。
 * 任何新增域契约方法必须显式归入 DESKTOP_ONLY_CHANNELS、READONLY_ALLOWED_CHANNELS 或此处，否则单测失败。
 */
const COLLABORATE_ALLOWED_CHANNELS = new Set<string>([
	channelOf(AppContract, "saveFigureAnnotations"),
	channelOf(AppContract, "saveTabs"),
	channelOf(AppContract, "saveUiState"),
	channelOf(BackgroundJobsContract, "setBackgroundJobsEnabled"),
	channelOf(ComputeContract, "submitJob"),
	channelOf(ComputeContract, "cancelJob"),
	channelOf(ComputeContract, "checkOnboardingStep"),
	channelOf(DispatchContract, "runRoutineNow"),
	channelOf(HandoffsContract, "markHandled"),
	channelOf(ItemsContract, "answerItem"),
	channelOf(ItemsContract, "closeItem"),
	channelOf(ItemsContract, "cancelWait"),
	channelOf(ItemsContract, "triggerWaitNow"),
	channelOf(ItemsContract, "updateWait"),
	channelOf(MemoryContract, "clear"),
	channelOf(MemoryContract, "create"),
	channelOf(MemoryContract, "edit"),
	channelOf(MemoryContract, "delete"),
	channelOf(MemoryContract, "undo"),
	channelOf(MemoryContract, "clearProject"),
	channelOf(PermissionsContract, "respondAsk"),
	channelOf(PermissionsContract, "respondPermission"),
	channelOf(PermissionsContract, "setMode"),
	channelOf(PermissionsContract, "contextManagerSetMode"),
	channelOf(PermissionsContract, "channelWatchSetEnabled"),
	channelOf(ProjectSpaceContract, "setProjectMeta"),
	channelOf(ProjectSpaceContract, "writeProjectAgents"),
	channelOf(ResourceBriefsContract, "generateResourceBriefs"),
	channelOf(ResourceBriefsContract, "setResourceBrief"),
	channelOf(SessionsContract, "createSession"),
	channelOf(SessionsContract, "closeSession"),
	channelOf(SessionsContract, "deleteSession"),
	channelOf(SessionsContract, "moveSessionToProject"),
	channelOf(SessionsContract, "prompt"),
	channelOf(SessionsContract, "command"),
	channelOf(SessionsContract, "abort"),
	channelOf(SessionsContract, "retry"),
	channelOf(SessionsContract, "setModel"),
	channelOf(SessionsContract, "setThinkingLevel"),
	channelOf(SessionsContract, "compact"),
	channelOf(SessionsContract, "clearQueue"),
	channelOf(SessionsContract, "queueAction"),
	channelOf(SessionsContract, "setSessionName"),
	channelOf(SessionsContract, "exportSession"),
	channelOf(SessionsContract, "forkSession"),
	channelOf(SessionsContract, "recallMessage"),
	channelOf(SessionsContract, "steerSubagent"),
	channelOf(SessionsContract, "sendSubagentMessage"),
	channelOf(SessionsContract, "stopSubagentSession"),
	channelOf(SessionsContract, "replySubagentSupervisor"),
	channelOf(SessionsContract, "ensureProjectTrust"),
	channelOf(SettingsContract, "translateLiteratureSelection"),
	channelOf(SubagentsContract, "dispatch"),
	channelOf(SubagentsContract, "abort"),
]);

interface DomainLike {
	readonly name: string;
	readonly methods: Readonly<Record<string, unknown>>;
	readonly channels?: Readonly<Record<string, string>>;
}

function listAllDomainContracts(): DomainLike[] {
	const contracts: DomainLike[] = [];
	for (const [key, value] of Object.entries(Shared)) {
		if (!key.endsWith("Contract") || typeof value !== "object" || value === null) continue;
		const candidate = value as Partial<DomainLike>;
		if (typeof candidate.name === "string" && candidate.methods && typeof candidate.methods === "object") {
			contracts.push(candidate as DomainLike);
		}
	}
	return contracts;
}

async function connectAndCollect(
	port: number,
	deviceToken: string,
	expectedCount: number,
): Promise<{ ws: WebSocket; messages: Promise<Record<string, unknown>[]> }> {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/mobile/ws`);
	await new Promise<void>((resolve) => ws.once("open", () => resolve()));
	const collected: Record<string, unknown>[] = [];
	const messages = new Promise<Record<string, unknown>[]>((resolve) => {
		ws.on("message", (raw) => {
			collected.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
			if (collected.length >= expectedCount) resolve(collected);
		});
	});
	ws.send(JSON.stringify({ type: "hello", token: deviceToken, lastSeq: 0 }));
	return { ws, messages };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe("Mobile Gateway exhaustive 21-domain contract policy coverage", () => {
	it("classifies every method across all 21 domain contracts without unclassified channels or set overlaps", () => {
		const contracts = listAllDomainContracts();
		expect(contracts.length).toBeGreaterThanOrEqual(21);

		const allChannels = new Set<string>();
		const unclassified: string[] = [];
		const overlaps: string[] = [];

		for (const contract of contracts) {
			for (const methodName of Object.keys(contract.methods)) {
				const ch = contract.channels?.[methodName] ?? `${contract.name}:${methodName}`;
				allChannels.add(ch);
				const memberships = [
					DESKTOP_ONLY_CHANNELS.has(ch) ? "desktop" : null,
					READONLY_ALLOWED_CHANNELS.has(ch) ? "readonly" : null,
					COLLABORATE_ALLOWED_CHANNELS.has(ch) ? "collaborate" : null,
				].filter(Boolean);
				if (memberships.length === 0) unclassified.push(ch);
				if (memberships.length > 1) overlaps.push(`${ch} (${memberships.join("+")})`);
			}
		}

		expect(unclassified).toEqual([]);
		expect(overlaps).toEqual([]);
		for (const ch of COLLABORATE_ALLOWED_CHANNELS) {
			expect(allChannels.has(ch), `stale channel in COLLABORATE_ALLOWED_CHANNELS: ${ch}`).toBe(true);
		}
	});

	it("blocks active outbound probe, quota, and project migration channels on mobile in both modes", () => {
		const probes = [
			channelOf(DecisionModelContract, "testDecisionModelConnection"),
			channelOf(SettingsContract, "testProvider"),
			channelOf(QuotaContract, "getSubscriptionQuota"),
			channelOf(ProjectSpaceContract, "previewProjectMigration"),
			channelOf(ProjectSpaceContract, "migrateProjectDirectory"),
		];
		for (const mode of ["collaborate", "readonly"] as const) {
			for (const ch of probes) {
				let caught: unknown;
				try {
					assertMobileMethodAllowed(ch, [], mode);
				} catch (err) {
					caught = err;
				}
				expect(caught, `expected ${ch} blocked in ${mode}`).toBeInstanceOf(MobileGatewayPolicyError);
				expect((caught as MobileGatewayPolicyError).code).toBe("mobile_desktop_only");
			}
		}
	});
});

describe("Mobile Gateway broadcast redaction & IP channel boundary", () => {
	it("redacts localLayaProgress modelDir before live WS delivery and 512 replay ring", async () => {
		const ch = channelOf(DecisionModelContract, "localLayaProgress");
		const payload = {
			installed: false,
			state: "downloading",
			downloadProgress: 0.65,
			modelDir: "/Users/alice/secret/laya-dir",
		};
		expect(redactMobileBroadcastPayload(ch, payload)).toMatchObject({
			installed: false,
			state: "downloading",
			downloadProgress: 0.65,
			modelDir: null,
		});

		const root = await mkdtemp(join(tmpdir(), "drone-mobile-laya-ring-"));
		const gateway = createMobileGateway({
			storePath: join(root, "mobile-gateway.json"),
			preferredPort: 0,
			getAllowedRoots: async () => [root],
			resolveHandler: () => undefined,
		});
		const state = await gateway.start();
		cleanups.push(async () => {
			await gateway.dispose();
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		});

		const pairRes = await fetch(`http://127.0.0.1:${state.port}/mobile/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ otp: state.pairing.otp, deviceName: "iPhone", platform: "ios" }),
		});
		const paired = (await pairRes.json()) as { deviceToken: string };

		const live = await connectAndCollect(state.port, paired.deviceToken, 2);
		await new Promise((resolve) => setTimeout(resolve, 25));
		gateway.broadcast(ch, payload);
		const liveMsgs = await live.messages;
		expect(liveMsgs[1]).toMatchObject({
			type: "event",
			channel: ch,
			payload: { installed: false, state: "downloading", downloadProgress: 0.65, modelDir: null },
		});
		live.ws.close();

		const replay = await connectAndCollect(state.port, paired.deviceToken, 2);
		const replayMsgs = await replay.messages;
		expect(replayMsgs[1]).toMatchObject({
			type: "event",
			channel: ch,
			payload: { installed: false, state: "downloading", downloadProgress: 0.65, modelDir: null },
		});
		replay.ws.close();
	});
});

describe("Mobile Gateway IP channel boundary", () => {
	it("rejects empty remote IPs and restricts public IPs exclusively to cloudflareTunnel", () => {
		expect(isRemoteIpAllowed(undefined, { lan: true, tailscale: true, cloudflareTunnel: true })).toBe(false);
		expect(isRemoteIpAllowed("", { lan: true, tailscale: true, cloudflareTunnel: true })).toBe(false);
		expect(isRemoteIpAllowed("203.0.113.10", { lan: true, tailscale: false, cloudflareTunnel: false })).toBe(
			false,
		);
		expect(isRemoteIpAllowed("203.0.113.10", { lan: false, tailscale: true, cloudflareTunnel: false })).toBe(
			false,
		);
		expect(isRemoteIpAllowed("203.0.113.10", { lan: true, tailscale: true, cloudflareTunnel: false })).toBe(
			false,
		);
		expect(isRemoteIpAllowed("203.0.113.10", { lan: false, tailscale: false, cloudflareTunnel: true })).toBe(
			true,
		);
		expect(
			isRemoteIpAllowed("::ffff:192.168.1.5", { lan: true, tailscale: false, cloudflareTunnel: false }),
		).toBe(true);
	});
});

describe("Mobile Gateway pending queue redaction", () => {
	it("replaces absolute local attachment paths with placeholders on invoke and queue_update broadcast", () => {
		const rawItem = {
			id: "pq-1",
			kind: "steer",
			pendingOrder: 0,
			text: "@/Users/alice/secret/table.csv inspect this",
			attachmentCount: 2,
			createdAt: 1000,
			extraSecret: "should-be-dropped",
		};
		const invoked = redactMobileInvokeResult(channelOf(SessionsContract, "getPendingQueue"), [rawItem]);
		expect(invoked).toEqual([
			{
				id: "pq-1",
				kind: "steer",
				pendingOrder: 0,
				text: "[attachment] inspect this",
				attachmentCount: 2,
				createdAt: 1000,
			},
		]);

		const broadcast = redactMobileBroadcastPayload(channelOf(SessionsContract, "event"), {
			sessionId: "s-1",
			event: {
				type: "queue_update",
				steering: ["@/Users/alice/secret/table.csv inspect this"],
				followUp: [],
				pendingMessages: [rawItem],
			},
		});
		expect(broadcast).toEqual({
			sessionId: "s-1",
			event: {
				type: "queue_update",
				steering: ["[attachment] inspect this"],
				followUp: [],
				pendingMessages: [
					{
						id: "pq-1",
						kind: "steer",
						pendingOrder: 0,
						text: "[attachment] inspect this",
						attachmentCount: 2,
						createdAt: 1000,
					},
				],
			},
		});

		expect(
			redactMobileInvokeResult(channelOf(SessionsContract, "clearQueue"), {
				steering: ["@C:/Users/alice/data.tsv check"],
				followUp: ["@/Users/alice/secret/table.csv next"],
			}),
		).toEqual({
			steering: ["[attachment] check"],
			followUp: ["[attachment] next"],
		});
		expect(
			redactMobileInvokeResult(channelOf(SessionsContract, "getFollowUpMessages"), [
				"@/Users/alice/secret/table.csv next",
			]),
		).toEqual(["[attachment] next"]);
	});
});
