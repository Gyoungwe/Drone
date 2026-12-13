import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { PiBotsStoreLoader } from "./pi-bots-store";

it("rejects missing and unknown v2 outcomes at all dynamic store read boundaries", async () => {
	const root = await mkdtemp(join(tmpdir(), "store-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	await writeFile(
		join(root, "package.json"),
		JSON.stringify({ exports: { "./store": { import: "./store.mjs" } } }),
	);
	await writeFile(
		join(root, "store.mjs"),
		`
 const rows=[{v:1},{v:2},{v:2,outcome:"pass"},{v:2,outcome:"succeeded"}];
 export const listHandoffs=()=>rows;
 export const readHandoff=id=>rows[id];
 export const findLatestReviewHandoff=()=>rows[1];`,
	);
	const store = await new PiBotsStoreLoader(() => ({
		root,
		name: "@gyoungwe/pi-bots",
		key: "pi-bots",
		version: "1",
		entries: [],
		skills: [],
	})).store();
	expect(store.readHandoff("0")).toEqual({ v: 1 });
	expect(store.readHandoff("3")).toEqual({ v: 2, outcome: "succeeded" });
	expect(store.readHandoff("1")).toBeUndefined();
	expect(store.readHandoff("2")).toBeUndefined();
	expect(store.findLatestReviewHandoff()).toBeUndefined();
	expect(store.listHandoffs()).toEqual([{ v: 1 }, { v: 2, outcome: "succeeded" }]);
});
