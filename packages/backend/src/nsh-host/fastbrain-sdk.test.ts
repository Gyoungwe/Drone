import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createNshRouter } from "./router";

async function installFixture(agentDir: string) {
	const root = join(agentDir, "npm/node_modules/@gyoungwe/pi-fastbrain");
	await mkdir(root, { recursive: true });
	await writeFile(
		join(root, "package.json"),
		JSON.stringify({ name: "@gyoungwe/pi-fastbrain", exports: { "./config": "./config.cjs" } }),
	);
	await writeFile(
		join(root, "config.cjs"),
		`const state={mode:null,keySet:false};
exports.openConfig=()=>({
 read:async()=>state,
 setKey:async key=>Object.assign(state,{key,keySet:!!key}),
 setMode:async mode=>Object.assign(state,{mode})
});`,
	);
}

it("opens only enabled task assistance, masks keys and binds the NSH switch to mode", async ({
	onTestFinished,
}) => {
	const agentDir = await mkdtemp(join(tmpdir(), "nsh-fastbrain-"));
	onTestFinished(() => rm(agentDir, { recursive: true, force: true }));
	const { invoke } = createNshRouter({
		agentDir,
		backend: {},
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		extensionRoots: [],
		emitEvent: () => undefined,
	});
	const get = () => invoke("settings.getFastBrain", []);
	const patch = (fastBrainEnabled: boolean) => invoke("settings.patch", [{ fastBrainEnabled }]);
	await installFixture(agentDir);
	expect(await get()).toEqual({ installed: false, mode: null, keySet: false });
	await expect(patch(true)).rejects.toThrow();
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({ packages: ["npm:@gyoungwe/pi-fastbrain"] }),
	);
	const secret = randomUUID();
	await expect(invoke("settings.patch", [{ fastBrainKey: secret }])).rejects.toThrow();
	await expect(invoke("settings.setFastBrainMode", ["bad"])).rejects.toThrow();
	await expect(invoke("settings.setFastBrainKey", [" "])).rejects.toThrow();
	expect(await invoke("settings.setFastBrainKey", [secret])).toEqual({
		installed: true,
		mode: null,
		keySet: true,
	});
	expect(await invoke("settings.setFastBrainMode", ["jev"])).toEqual({
		installed: true,
		mode: "jev",
		keySet: true,
	});
	expect(await invoke("settings.get", [])).toMatchObject({ fastBrainEnabled: true });
	await patch(false);
	expect(await get()).toEqual({ installed: true, mode: null, keySet: true });
	await patch(true);
	expect(await get()).toEqual({ installed: true, mode: "local", keySet: true });
	expect(await invoke("settings.setFastBrainKey", [null])).toEqual({
		installed: true,
		mode: "local",
		keySet: false,
	});
});
