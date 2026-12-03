import { homedir, userInfo } from "node:os";
import { join, relative } from "node:path";
import { expect, it } from "vitest";
import { getAgentDir } from "../src/session-engine/sdk";

it("runs with a temporary HOME and agentDir, never the real ~/.pi", () => {
	const realPi = join(userInfo().homedir, ".pi");
	expect(homedir()).not.toBe(userInfo().homedir);
	expect(relative(realPi, getAgentDir()).startsWith("..")).toBe(true);
});
