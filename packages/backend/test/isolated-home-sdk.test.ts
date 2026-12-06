import { homedir, userInfo } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { expect, it } from "vitest";
import { getAgentDir } from "../src/session-engine/sdk";

it("runs with a temporary HOME and agentDir, never the real ~/.pi", () => {
	const realPi = join(userInfo().homedir, ".pi");
	expect(homedir()).not.toBe(userInfo().homedir);
	const rel = relative(realPi, getAgentDir());
	expect(isAbsolute(rel) || rel.startsWith("..")).toBe(true);
});
