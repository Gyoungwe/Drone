import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertBotDispatchable } from "../src/bots/dispatch";
import { BotRuntime } from "../src/bots/runtime";
import { reviewFilesFor } from "../src/handoffs/review-scope";
import { HANDOFFS_DIR } from "../src/handoffs/store";
import { BotService } from "../src/services/bots";
import { HOST_SIGNING_KEY_FILE } from "../src/storage/host-signing-key";
import { SHIPPED_BOTS } from "./fixtures/bundled-bots";
import { gateHost, passReport } from "./fixtures/review-gate";
import { signedGate } from "./fixtures/signed-gate";
import { testKeychain } from "./fixtures/test-keychain";

// T666 acceptance 4–6: no keychain → the two bots are drafts and analysis results are not delivered;
// a deleted key file → a new key; results-folder retention; a same-id copy of the analysis bot is gated.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const NO_KEYCHAIN = "this computer has no usable system keychain";

describe("without a usable keychain", () => {
	it.each([
		["no keychain at all", null],
		["a keychain that reports unavailable", testKeychain({ available: false })],
	])("treats analysis and review as drafts with the keychain reason (%s)", async (_label, keychain) => {
		const host = await gateHost({ keychain });
		cleanups.push(host.cleanup);
		// T685: a present keychain is only probed at the first signature, so the roster learns of it then.
		expect(await host.bots.handoffStore().signingAvailable()).toBe(false);
		const listed = (await host.bots.discover(host.cwd, { projectTrusted: false })).map((agent) => agent.name);
		expect(listed).not.toContain("analysis");
		expect(listed).not.toContain("review");
		// Other bots behave as before: scout and a user's own bot are still listed.
		expect(listed).toContain("scout");
		const roster = await host.bots.catalog(host.cwd, false);
		for (const id of ["analysis", "review"]) {
			const entry = roster.find((item) => item.bot.id === id);
			expect(entry?.bot.state).toBe("draft");
			expect(entry?.bot.issues).toContainEqual({ code: "draft", params: { reason: "keychain-unavailable" } });
			if (!entry) throw new Error(`no ${id}`);
			await expect(assertBotDispatchable(entry)).rejects.toThrow(
				new RegExp(`^bot-keychain-unavailable: .*${NO_KEYCHAIN}`),
			);
		}
		// literature and knowledge only read (T676): they still run; their candidates need a signed record to be adopted.
		for (const id of ["literature", "knowledge"])
			expect(roster.find((item) => item.bot.id === id)?.bot).toMatchObject({ state: "ready", issues: [] });
	});
});

describe("without a usable keychain: delivery & key rotation", () => {
	it("refuses analysis results and delivers ordinary files exactly as before", async () => {
		const signed = await signedGate();
		cleanups.push(signed.cleanup);
		await signed.review("pass");
		await expect(signed.deliver([{ path: signed.table }])).resolves.toBeDefined();
		// The same records and files, opened by a host whose keychain is gone.
		const bots = new BotRuntime({
			agentDir: () => signed.agentDir,
			bundled: () => SHIPPED_BOTS,
			keyProtector: () => testKeychain({ available: false }),
		});
		const { createEventBus } = await import("@earendil-works/pi-coding-agent");
		const { DELIVERY_CHECK_CHANNEL, makeDeliverFilesTool } = await import(
			"@gyoungwe/drone-harness/deliver-files"
		);
		const { DeliveryGate } = await import("../src/handoffs/delivery-gate");
		const bus = createEventBus();
		const gate = new DeliveryGate(bots.handoffs);
		bus.on(DELIVERY_CHECK_CHANNEL, (payload) => {
			const req = payload as import("@gyoungwe/drone-harness/deliver-files").DeliveryCheckRequest;
			const reply = req.claim();
			void gate
				.check(req.paths, req.ref, req.cwd)
				.then((reviewed) => reply({ ok: true, reviewed: Object.fromEntries(reviewed) }))
				.catch((error: unknown) =>
					reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
				);
		});
		const tool = makeDeliverFilesTool(bus);
		const deliver = (path: string) =>
			tool.execute("call-1", { files: [{ path }] } as never, undefined, undefined, {
				cwd: signed.cwd,
			} as never);
		await expect(deliver(signed.table)).rejects.toThrow(NO_KEYCHAIN);
		const ordinary = join(signed.cwd, "notes.md");
		await writeFile(ordinary, "my notes\n");
		expect((await deliver(ordinary)).details).toEqual({
			files: [{ path: ordinary, title: "notes.md", bytes: 9 }],
		});
	});

	it("makes a new key when the key file is deleted; every older record stops verifying", async () => {
		const keychain = testKeychain();
		const signed = await signedGate({ keychain });
		cleanups.push(signed.cleanup);
		const old = await signed.review("pass");
		const keyFile = join(signed.root, "user-data", HOST_SIGNING_KEY_FILE);
		expect(existsSync(keyFile)).toBe(true);
		await rm(keyFile);
		const restarted = new BotRuntime({
			agentDir: () => signed.agentDir,
			bundled: () => SHIPPED_BOTS,
			keyProtector: () => keychain,
			keyDir: () => join(signed.root, "user-data"),
		});
		expect(await restarted.signingKey.available()).toBe(true);
		expect(existsSync(keyFile)).toBe(true);
		expect(keychain.sealed).toHaveLength(2);
		expect((await restarted.handoffs.get(old.runId))?.signatureValid).toBe(false);
		expect((await restarted.handoffs.get(signed.analysis.runId))?.signatureValid).toBe(false);
	});
});

describe("retention while the results folder exists", () => {
	async function evictionHost() {
		const signed = await signedGate({ maxRuns: 2 });
		cleanups.push(signed.cleanup);
		const handoffFile = (runId: string) => join(signed.agentDir, "drone", HANDOFFS_DIR, `${runId}.json`);
		const indexed = async () => (await signed.bots.index().select(() => true)).map((run) => run.runId);
		const ordinary = async () => {
			const run = await signed.work(signed.find("review"));
			await run.finish();
			return run.runId;
		};
		return { ...signed, handoffFile, indexed, ordinary };
	}

	it("keeps an analysis handoff while its folder exists and evicts it after the folder is deleted", async () => {
		const { analysis, resultDir, handoffFile, indexed, ordinary } = await evictionHost();
		const others = [await ordinary(), await ordinary(), await ordinary()];
		// The analysis run stays in the work records and its handoff stays on disk; ordinary ones go as before.
		expect(await indexed()).toContain(analysis.runId);
		expect(existsSync(handoffFile(analysis.runId))).toBe(true);
		expect(existsSync(handoffFile(others[0] ?? ""))).toBe(false);
		// The held run does not count against the newest ones: the last two ordinary runs are kept.
		expect(existsSync(handoffFile(others[1] ?? ""))).toBe(true);
		expect(existsSync(handoffFile(others[2] ?? ""))).toBe(true);
		await rm(resultDir, { recursive: true });
		await ordinary();
		expect(await indexed()).not.toContain(analysis.runId);
		expect(existsSync(handoffFile(analysis.runId))).toBe(false);
	});

	it("keeps handoffs the gate referenced forever, even after the folder is deleted", async () => {
		const { analysis, resultDir, handoffFile, ordinary, review, deliver, table } = await evictionHost();
		const referenced = await review("pass");
		await deliver([{ path: table }]);
		await rm(resultDir, { recursive: true });
		for (let i = 0; i < 3; i += 1) await ordinary();
		expect(existsSync(handoffFile(analysis.runId))).toBe(true);
		expect(existsSync(handoffFile(referenced.runId))).toBe(true);
	});
});

describe("a user's copy of the analysis bot (same id)", () => {
	it("gets a results folder and its results go through the gate; a new-id user bot gets none", async () => {
		const host = await gateHost();
		cleanups.push(host.cleanup);
		await new BotService(host.bots, {} as never).copyBuiltin("analysis");
		const agents = await host.bots.discover(host.cwd, { projectTrusted: false });
		const copy = agents.find((agent) => agent.name === "analysis");
		expect(copy?.source).toBe("user");
		if (!copy) throw new Error("no copy");
		const run = await host.work(copy);
		const resultDir = (await run.record())?.resultDir ?? "";
		expect(resultDir).toBe(join(host.cwd, "analysis-results", run.runId));
		const table = join(resultDir, "de.tsv");
		await writeFile(table, "gene\nG1\n");
		await run.finish();
		await expect(host.deliver([{ path: table }])).rejects.toThrow(/no review record/);
		const files = await reviewFilesFor(host.find("review"), [table], { cwd: host.cwd, roots: [] });
		const reviewed = await host.work(host.find("review"), files ? { reviewFiles: files } : {});
		await reviewed.submit(passReport(table));
		await reviewed.finish();
		await expect(host.deliver([{ path: table }])).resolves.toBeDefined();
		const renamed = { ...copy, bot: copy.bot && { ...copy.bot, id: "bot-0123456789abcdef" } };
		const other = await host.work(renamed);
		expect((await other.record())?.resultDir).toBeUndefined();
	});
});
