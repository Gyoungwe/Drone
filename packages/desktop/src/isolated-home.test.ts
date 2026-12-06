import { homedir, userInfo } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";

it("runs with a temporary HOME and agentDir, never the real ~/.pi", () => {
	const realPi = join(userInfo().homedir, ".pi");
	expect(homedir()).not.toBe(userInfo().homedir);
	const rel = relative(realPi, getAgentDir());
	expect(isAbsolute(rel) || rel.startsWith("..")).toBe(true);
});
