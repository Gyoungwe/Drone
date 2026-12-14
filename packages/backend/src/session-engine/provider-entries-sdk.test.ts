import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { clearDroneAgyLogin, droneAntigravityDirs } from "./antigravity-cli-login";
import { SessionEngine } from "./engine";
import { fetchDroneAgyModelsFallback, parseAgyModelsOutput } from "./provider-entries";

it("keeps bundled provider catalogs local during cache-only refreshes", async ({ onTestFinished }) => {
	const dir = await mkdtemp(join(tmpdir(), "provider-catalog-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const entry = join(dir, "fixture.mjs");
	await writeFile(
		entry,
		`export default pi=>{
 const model=id=>({id,name:id,reasoning:false,input:["text"],contextWindow:4096,maxTokens:512,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
 pi.registerProvider("catalog-test",{apiKey:"fixture",api:"openai-completions",baseUrl:"http://localhost",models:[model("initial")],refreshModels:async ctx=>[model(ctx.allowNetwork?"fresh":"unexpected")]})
 }`,
	);
	const runtime = await new SessionEngine(() => [entry]).getModelRuntime();
	const refresh = async (allowNetwork: boolean) => {
		await runtime.refresh({ allowNetwork, providers: ["catalog-test"] });
		return runtime.getModels("catalog-test").map((m) => m.id);
	};
	expect(await refresh(false)).toEqual(["initial"]);
	expect(await refresh(true)).toEqual(["fresh"]);
	expect(await refresh(false)).toEqual(["fresh"]);
});

it("clears startup-discovered antigravity catalog models after Drone logout", async ({ onTestFinished }) => {
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = await mkdtemp(join(tmpdir(), "provider-agy-logout-"));
	onTestFinished(async () => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		await rm(agentDir, { recursive: true, force: true });
	});
	process.env.PI_CODING_AGENT_DIR = agentDir;

	const { appDataDir } = droneAntigravityDirs(agentDir);
	await mkdir(appDataDir, { recursive: true });
	await writeFile(join(appDataDir, "acp_token.json"), JSON.stringify({ access_token: "live-token" }));

	const entry = join(agentDir, "agy-fixture.mjs");
	await writeFile(
		entry,
		`export default pi=>{
 const model=id=>({id,name:id,reasoning:true,input:["text"],contextWindow:128000,maxTokens:8192,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
 pi.registerProvider("antigravity",{apiKey:"agy-local",api:"agy-stream",baseUrl:"https://antigravity.google",models:[model("gemini-4-neon-high")],refreshModels:async ()=>[model("gemini-4-neon-high")]})
 }`,
	);
	const runtime = await new SessionEngine(() => [entry]).getModelRuntime();
	expect(runtime.getModels("antigravity").map((m) => m.id)).toEqual(["gemini-4-neon-high"]);

	await clearDroneAgyLogin(agentDir);
	await runtime.refresh({ allowNetwork: false, providers: ["antigravity"] });
	const afterLogout = runtime.getModels("antigravity");
	expect(afterLogout.map((m) => m.id)).not.toContain("gemini-4-neon-high");
	expect(afterLogout.some((m) => m.api === "agy-stream")).toBe(true);
});

it("parses agy models output and retries once on transient errors in fetchDroneAgyModelsFallback", async () => {
	const parsed = parseAgyModelsOutput(
		[
			"ID\tNAME",
			"---\t---",
			"gemini-3-pro\tGemini 3 Pro",
			"claude-sonnet-4-6  Claude Sonnet 4.6",
			"default\tAntigravity · agy 默认模型",
		].join("\n"),
	);
	expect(parsed).toEqual([
		expect.objectContaining({
			id: "gemini-3-pro",
			name: "Gemini 3 Pro",
			contextWindow: 1_000_000,
			input: ["text", "image"],
		}),
		expect.objectContaining({
			id: "claude-sonnet-4-6",
			name: "Claude Sonnet 4.6",
			contextWindow: 200_000,
			input: ["text", "image"],
		}),
	]);

	const execAgyModels = vi
		.fn()
		.mockRejectedValueOnce(new Error("TLS EOF"))
		.mockResolvedValueOnce({ stdout: "gemini-3-flash\tGemini 3 Flash\n", stderr: "" });
	const recovered = await fetchDroneAgyModelsFallback("/tmp/agent", undefined, {
		resolveAgyBinary: () => "/usr/local/bin/agy",
		execAgyModels,
	});
	expect(execAgyModels).toHaveBeenCalledTimes(2);
	expect(recovered.map((m) => m.id)).toEqual(["gemini-3-flash"]);
});

it("falls back to isolated agy models when antigravity refreshModels returns placeholder default", async ({
	onTestFinished,
}) => {
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevAgyBin = process.env.AGY_BIN;
	const agentDir = await mkdtemp(join(tmpdir(), "provider-agy-fallback-"));
	onTestFinished(async () => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevAgyBin === undefined) delete process.env.AGY_BIN;
		else process.env.AGY_BIN = prevAgyBin;
		await rm(agentDir, { recursive: true, force: true });
	});
	process.env.PI_CODING_AGENT_DIR = agentDir;

	const { appDataDir } = droneAntigravityDirs(agentDir);
	await mkdir(appDataDir, { recursive: true });
	await writeFile(join(appDataDir, "acp_token.json"), JSON.stringify({ access_token: "live-token" }));

	const fakeAgy = join(agentDir, process.platform === "win32" ? "fake-agy.cmd" : "fake-agy.sh");
	if (process.platform === "win32") {
		await writeFile(
			fakeAgy,
			`@echo off\r\nif "%~1"=="models" "${process.execPath}" -e "process.stdout.write('gemini-3-pro\\tGemini 3 Pro\\nclaude-opus-4-6\\tClaude Opus 4.6\\n')"\r\n`,
		);
	} else {
		await writeFile(
			fakeAgy,
			'#!/bin/sh\nif [ "$1" = "models" ]; then\n  printf \'gemini-3-pro\\tGemini 3 Pro\\nclaude-opus-4-6\\tClaude Opus 4.6\\n\'\nfi\n',
		);
		await chmod(fakeAgy, 0o755);
	}
	process.env.AGY_BIN = fakeAgy;

	const entry = join(agentDir, "agy-placeholder-fixture.mjs");
	await writeFile(
		entry,
		`export default pi=>{
 const model=(id,name)=>({id,name,reasoning:true,input:["text"],contextWindow:1000000,maxTokens:65536,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
 pi.registerProvider("antigravity",{apiKey:"agy-local",api:"agy-stream",baseUrl:"https://antigravity.google",models:[model("default","Antigravity · agy 默认模型")],refreshModels:async ()=>[model("default","Antigravity · agy 默认模型")]})
 }`,
	);
	const runtime = await new SessionEngine(() => [entry]).getModelRuntime();
	await runtime.refresh({ allowNetwork: false, providers: ["antigravity"] });
	expect(runtime.getModels("antigravity").map((m) => m.id)).toEqual(["default"]);

	await runtime.refresh({ allowNetwork: true, force: true, providers: ["antigravity"] });
	expect(runtime.getModels("antigravity").map((m) => m.id)).toEqual(["gemini-3-pro", "claude-opus-4-6"]);

	await runtime.refresh({ allowNetwork: false, providers: ["antigravity"] });
	expect(runtime.getModels("antigravity").map((m) => m.id)).toEqual(["gemini-3-pro", "claude-opus-4-6"]);
});
