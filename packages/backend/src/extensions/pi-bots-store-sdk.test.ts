import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { bundledDigest } from "../bots/catalog";
import { BotHostRuntime } from "../bots/host-runtime";
import { WaitRelayService } from "../dispatch/wait-relay";
import { readBundledExtensions } from "../extensions/bundled";
import { PiBotsStoreLoader } from "../extensions/pi-bots-store";

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-bots-store-sdk-"));
	roots.push(dir);
	return dir;
}

it("loads staged @gyoungwe/pi-bots/store dynamically, discovers verified bundled bots, and filters waits", async () => {
	const extModules = resolve(import.meta.dirname, "../../../desktop/extension-packages/node_modules");
	const packages = readBundledExtensions([extModules]);
	const loader = new PiBotsStoreLoader(() => packages.find((pkg) => pkg.key === "pi-bots"));
	const store = await loader.store();
	expect(typeof store.readBotRoster).toBe("function");
	expect(typeof store.readItems).toBe("function");
	expect(typeof store.listArmedWaits).toBe("function");
	expect(store.BOT_PROPOSAL_CUSTOM_TYPE).toBe("pi-bots:proposal");

	// Verify BotHostRuntime.readRoster discovers bundled bots via extraBundledDirs and verifies digests.
	const dir = makeTempDir();
	const bundledDir = makeTempDir();
	const reviewText = "---\nid: review\nname: review\ncalls: []\n---\nReview.\n";
	writeFileSync(join(bundledDir, "review.md"), reviewText);
	const bots = new BotHostRuntime({
		agentDir: () => dir,
		bundled: () => ({ dir: bundledDir, digests: { "review.md": bundledDigest(reviewText) } }),
		piBots: loader,
	});
	const roster = await bots.readRoster({ projectTrusted: false });
	expect(roster.find((b) => b.id === "review")).toMatchObject({ bundled: true, bundledVerified: true });

	// Verify WaitRelayService passes the WaitRecord (not wait.matchFilter) to store.matchWaitFilter.
	const woken: string[] = [];
	const waitStore = {
		...store,
		listArmedWaits: () => [
			{
				id: "w-match",
				botId: "analysis",
				eventTopic: "compute.job_finished" as const,
				matchFilter: { jobId: "job-1" },
				prompt: "check",
				once: true as const,
				status: "armed" as const,
				createdAt: new Date().toISOString(),
			},
			{
				id: "w-other",
				botId: "analysis",
				eventTopic: "compute.job_finished" as const,
				matchFilter: { jobId: "job-2" },
				prompt: "check",
				once: true as const,
				status: "armed" as const,
				createdAt: new Date().toISOString(),
			},
		],
	};
	const relay = new WaitRelayService({
		bots: new BotHostRuntime({ agentDir: () => dir, piBots: { store: async () => waitStore } }),
		wakeBot: async (w) => {
			woken.push(w.id);
		},
	});
	await relay.emitInternalEvent("compute.job_finished", { jobId: "job-1", status: "succeeded" });
	expect(woken).toEqual(["w-match"]);
});
