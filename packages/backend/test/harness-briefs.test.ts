import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createHostResourceBriefs } from "../src/extensions/harness-briefs";

// T770: the settings page's briefs go through the harness's brief library and file, not a host copy.

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("reads and writes the harness's drone/resource-briefs.json; no summary model means unavailable", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "drone-harness-briefs-"));
	dirs.push(agentDir);
	const briefs = createHostResourceBriefs(
		{ getModelRuntime: async () => ({}) as never, getSummaryModel: async () => undefined },
		agentDir,
	);
	const item = { kind: "skill", id: "scanpy", name: "scanpy", description: "Single-cell analysis" } as const;
	expect(await briefs.generate([item])).toEqual({ status: "unavailable" });
	const saved = await briefs.set("skill:scanpy", "单细胞分析工具");
	expect(saved).toMatchObject({ zh: "单细胞分析工具", source: "user", fresh: true });
	expect(await briefs.get([item])).toEqual({ "skill:scanpy": saved });
	const file = join(agentDir, "drone", "resource-briefs.json");
	expect(JSON.parse(readFileSync(file, "utf8")).briefs["skill:scanpy"].zh).toBe("单细胞分析工具");
	expect(existsSync(join(agentDir, "drone", "drone-resource-briefs.json"))).toBe(false);
});
