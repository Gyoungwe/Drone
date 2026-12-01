import { join, resolve } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";
import { cleanupRuntime } from "./evidence.mjs";
import { packageChildren } from "./helpers.mjs";
import { createRuntime } from "./runtime.mjs";
import { configureOfflineModel, createWritableSession } from "./sdk-sessions.mjs";
import { createContext, prepareArtifact } from "./setup.mjs";

export async function withLifecycle(work) {
	const ctx = await createContext({
		tarball: process.env.DRONE_KNOWLEDGE_TARBALL,
		apiTarball: process.env.DRONE_PLUGIN_API_TARBALL,
		runtimeDirectory: resolve(
			process.env.DRONE_PLUGIN_RUNTIME_DIRECTORY ??
				join(import.meta.dirname, `../../../desktop/plugin-runtime/${process.platform}-${process.arch}`),
		),
	});
	ctx.lifecyclePending = [];
	try {
		await prepareLifecycle(ctx);
		await work(ctx);
	} catch (error) {
		ctx.failure = error;
	} finally {
		await cleanupLifecycle(ctx);
	}
	const failures = ctx.cleanup.filter((phase) => phase.status === "rejected").map((phase) => phase.reason);
	if (ctx.failure) failures.unshift(ctx.failure);
	if (failures.length === 1) throw failures[0];
	if (failures.length) throw new AggregateError(failures, "Lifecycle scenario and cleanup failed");
}

async function cleanupLifecycle(ctx) {
	// Release the deliberately uncooperative provider and capability before draining the host.
	ctx.modelGate?.reply.resolve(ctx.modelReply);
	ctx.capabilityHold?.release.resolve();
	await Promise.allSettled(ctx.lifecyclePending);
	ctx.complete?.mockRestore();
	await cleanupRuntime(ctx);
}

async function prepareLifecycle(ctx) {
	await prepareArtifact(ctx);
	ctx.grantStateWrite = true;
	ctx.grantFileWrite = true;
	await createRuntime(ctx);
	ctx.overview = await ctx.bridge.invoke(ctx.window, ctx.binding, "overview", null, ctx.application);
	ctx.processes = await packageChildren(ctx.packageRoot);
	expect(ctx.processes).toHaveLength(2);
	await configureOfflineModel(ctx);
	ctx.settingsManager = SettingsManager.inMemory({});
	await createWritableSession(ctx);
	ctx.submission = {
		summary: "The assigned synthetic note only records Orchid assay evidence.",
		source_paths: [ctx.sharedNote],
		cautions: ["No other conditions were measured."],
	};
}
