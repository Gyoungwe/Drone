import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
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
