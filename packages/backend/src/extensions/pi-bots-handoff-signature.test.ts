import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { BotHostRuntime } from "../bots/host-runtime";
import { attachPiBotsHostListeners, PI_BOTS_EVENTS } from "./pi-bots-host";
import type { PiBotsHandoffRecord } from "./pi-bots-store";

const roots: string[] = [];

afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-bots-handoff-signature-"));
	roots.push(dir);
	return dir;
}

async function request(
	bus: ReturnType<typeof createEventBus>,
	topic: string,
	payload: Record<string, unknown>,
): Promise<unknown> {
	const replies: unknown[] = [];
	bus.emit(topic, { v: 1, ...payload, reply: (value: unknown) => replies.push(value) });
	return replies.length ? await replies[0] : undefined;
}

function makeSignedPayload() {
	return {
		v: 2,
		id: "handoff-v2",
		runId: "run-v2",
		rootRunId: "root-v2",
		botId: "review",
		isReview: true,
		bundledReview: true,
		verdict: "pass",
		outcome: "succeeded",
		reportSource: "child",
		summary: "review complete",
		evidence: [],
		findings: [],
		droppedWithoutEvidence: 0,
		candidates: [],
		reviewedFiles: [{ path: "/tmp/report.md", sha256: "a".repeat(64) }],
		artifacts: [],
		checksRun: [],
		openQuestions: [],
		createdAt: "2026-12-10T00:00:00.000Z",
	};
}

it("verifies a v2 receipt signature through the legacy review-gate projection", async () => {
	const dir = tempDir();
	let handoff: PiBotsHandoffRecord | undefined;
	const bots = new BotHostRuntime({
		agentDir: () => dir,
		keyDir: () => dir,
		keyProtector: () => ({
			isEncryptionAvailable: () => true,
			encryptString: (value) => Buffer.from(value, "utf8"),
			decryptString: (value) => value.toString("utf8"),
		}),
		piBots: { store: async () => ({ readHandoff: () => handoff }) as never },
	});
	const bus = createEventBus();
	const detach = attachPiBotsHostListeners(bus, {
		bots,
		cwd: dir,
		getModelRuntime: async () => ({}) as never,
		getSubagentModel: async () => undefined,
		projectTrusted: () => true,
	});
	try {
		const payload = makeSignedPayload();
		const signed = (await request(bus, PI_BOTS_EVENTS.handoffSign, {
			handoffId: payload.id,
			runId: payload.runId,
			payload,
		})) as { signed: boolean; signature?: string };
		expect(signed.signed).toBe(true);
		handoff = {
			...payload,
			signed: true,
			signature: signed.signature,
			signatureKeyId: "host-keychain",
			createdAt: payload.createdAt,
		} as PiBotsHandoffRecord;

		const legacyPayload = {
			id: payload.id,
			runId: payload.runId,
			botId: payload.botId,
			verdict: payload.verdict,
			reviewedFiles: payload.reviewedFiles,
		};
		const envelope = { handoffId: payload.id, runId: payload.runId, signature: signed.signature };
		expect(await request(bus, PI_BOTS_EVENTS.handoffVerify, { ...envelope, payload })).toEqual({
			valid: true,
		});
		expect(await request(bus, PI_BOTS_EVENTS.handoffVerify, { ...envelope, payload: legacyPayload })).toEqual(
			{
				valid: true,
			},
		);
		expect(
			await request(bus, PI_BOTS_EVENTS.handoffVerify, {
				...envelope,
				payload: { ...legacyPayload, verdict: "issue" },
			}),
		).toMatchObject({ valid: false });
	} finally {
		detach();
	}
});
