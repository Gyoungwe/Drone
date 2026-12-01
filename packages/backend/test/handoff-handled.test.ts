import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HandoffRecord } from "@drone/shared";
import { afterEach, describe, expect, it } from "vitest";
import { BotRuntime } from "../src/bots/runtime";
import { BotService } from "../src/services/bots";
import { HOST_SIGNING_KEY_FILE } from "../src/storage/host-signing-key";
import { SHIPPED_BOTS } from "./fixtures/bundled-bots";
import { passReport } from "./fixtures/review-gate";
import { signedGate } from "./fixtures/signed-gate";
import { testKeychain } from "./fixtures/test-keychain";

// T671: "handled" moves from the renderer's local storage into the signed handoff record; the signing
// status tells "no keychain" from "key file cannot be opened"; the user can reset an unreadable key.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const stuck = (path: string) => ({
	...passReport(path, "blocked"),
	questions: [{ question: "这两个样本是改名后纳入，还是这次先不纳入？", reason: "名字对不上" }],
});

async function stuckRun() {
	const host = await signedGate();
	cleanups.push(host.cleanup);
	const run = await host.work(host.find("analysis"));
	expect((await run.submit(stuck(host.table))).stored).toBe(true);
	return { host, run };
}

describe("marking a report handled", () => {
	it("records which report was handled, re-signs the record, and a resubmission is new again", async () => {
		const { host, run } = await stuckRun();
		const changed: HandoffRecord[] = [];
		host.bots.handoffs.onChanged((record) => changed.push(record));
		const before = await run.record();
		const marked = await host.bots.handoffs.markHandled(run.runId);
		expect(marked.handled).toEqual({ at: expect.any(Number), submittedAt: before?.report?.submittedAt });
		expect(marked.signatureValid).toBe(true);
		expect((await run.record())?.handled?.submittedAt).toBe(before?.report?.submittedAt);
		expect(changed.at(-1)?.handled).toEqual(marked.handled);
		// On disk the field sits inside the signed record.
		expect((await host.raw(run.runId)).handled).toEqual(marked.handled);
		await new Promise((resolve) => setTimeout(resolve, 2));
		expect((await run.submit(stuck(host.table))).stored).toBe(true);
		const again = await run.record();
		expect(again?.report?.submittedAt).not.toBe(again?.handled?.submittedAt);
	});

	it("tampering with the handled mark makes the record unverifiable", async () => {
		const { host, run } = await stuckRun();
		await host.bots.handoffs.markHandled(run.runId);
		await host.tamper(run.runId, (raw) => {
			if (raw.handled) raw.handled.at += 1;
		});
		expect((await run.record())?.signatureValid).toBe(false);
		const other = await host.work(host.find("analysis"));
		expect((await other.submit(stuck(host.table))).stored).toBe(true);
		// Forging a "handled" mark that the host never wrote is just as unverifiable.
		await host.tamper(other.runId, (raw) => {
			raw.handled = { at: 1, submittedAt: raw.report?.submittedAt ?? 0 };
		});
		expect((await other.record())?.signatureValid).toBe(false);
		// Marking a tampered record handled from the app does not re-sign it into a valid one.
		expect((await host.bots.handoffs.markHandled(other.runId)).signatureValid).toBe(false);
		expect((await other.record())?.signatureValid).toBe(false);
	});

	it("refuses a record without a report or an unknown run", async () => {
		const host = await signedGate();
		cleanups.push(host.cleanup);
		const open = await host.work(host.find("analysis"));
		await expect(host.bots.handoffs.markHandled(open.runId)).rejects.toThrow(/^handoff-no-report:/u);
		await expect(host.bots.handoffs.markHandled("nope")).rejects.toThrow(/^handoff-not-found:/u);
	});
});

function service(bots: BotRuntime): BotService {
	return new BotService(bots, {} as never, {} as never);
}

describe("signing status and reset", () => {
	it("tells a missing keychain apart from a key file that cannot be opened", async () => {
		const signed = await signedGate();
		cleanups.push(signed.cleanup);
		const keyDir = join(signed.root, "user-data");
		const runtime = (keychain: ReturnType<typeof testKeychain> | undefined) =>
			new BotRuntime({
				agentDir: () => signed.agentDir,
				bundled: () => SHIPPED_BOTS,
				keyProtector: () => keychain,
				keyDir: () => keyDir,
			});
		/** T685: the status query never probes the keychain; it reports what the first signature found. */
		const afterFirstUse = async (bots: BotRuntime) => {
			await bots.handoffStore().signingAvailable();
			return service(bots).signingStatus();
		};
		expect(await service(signed.bots).signingStatus()).toEqual({ state: "ok" });
		expect(await service(runtime(undefined)).signingStatus()).toEqual({ state: "keychain-unavailable" });
		expect(await service(runtime(testKeychain({ available: false }))).signingStatus()).toEqual({
			state: "unknown",
		});
		expect(await afterFirstUse(runtime(testKeychain({ available: false })))).toEqual({
			state: "keychain-unavailable",
		});
		// Another keychain cannot open this key file (a replaced keychain entry, or a damaged file).
		expect(await afterFirstUse(runtime(testKeychain()))).toEqual({ state: "key-unreadable" });
	});

	it("reset makes a new key: the bots come back and every older record becomes unverifiable", async () => {
		const signed = await signedGate();
		cleanups.push(signed.cleanup);
		const old = await signed.review("pass");
		const keyFile = join(signed.root, "user-data", HOST_SIGNING_KEY_FILE);
		await writeFile(keyFile, "garbage");
		const keychain = testKeychain();
		const bots = new BotRuntime({
			agentDir: () => signed.agentDir,
			bundled: () => SHIPPED_BOTS,
			keyProtector: () => keychain,
			keyDir: () => join(signed.root, "user-data"),
		});
		const bot = service(bots);
		expect(await bots.handoffStore().signingAvailable()).toBe(false);
		expect(await bot.signingStatus()).toEqual({ state: "key-unreadable" });
		expect((await bots.catalog(signed.cwd, false)).find((e) => e.bot.id === "analysis")?.bot.state).toBe(
			"draft",
		);
		expect(await bot.resetSigningKey()).toEqual({ state: "ok" });
		expect(await readFile(keyFile, "utf8")).not.toBe("garbage");
		expect(await bot.signingStatus()).toEqual({ state: "ok" });
		expect((await bots.catalog(signed.cwd, false)).find((e) => e.bot.id === "analysis")?.bot.state).not.toBe(
			"draft",
		);
		expect((await bots.handoffs.get(old.runId))?.signatureValid).toBe(false);
		expect((await bots.handoffs.get(signed.analysis.runId))?.signatureValid).toBe(false);
	});

	it("does nothing without a usable keychain (the key file stays as it is)", async () => {
		const signed = await signedGate();
		cleanups.push(signed.cleanup);
		const keyDir = join(signed.root, "user-data");
		await mkdir(keyDir, { recursive: true });
		const before = await readFile(join(keyDir, HOST_SIGNING_KEY_FILE));
		const bots = new BotRuntime({
			agentDir: () => signed.agentDir,
			bundled: () => SHIPPED_BOTS,
			keyProtector: () => testKeychain({ available: false }),
			keyDir: () => keyDir,
		});
		expect(await service(bots).resetSigningKey()).toEqual({ state: "keychain-unavailable" });
		expect(existsSync(join(keyDir, HOST_SIGNING_KEY_FILE))).toBe(true);
		expect(await readFile(join(keyDir, HOST_SIGNING_KEY_FILE))).toEqual(before);
	});
});
