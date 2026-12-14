import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { clearDroneAgyLogin, droneAntigravityDirs } from "./antigravity-cli-login";
import { SessionEngine } from "./engine";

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
