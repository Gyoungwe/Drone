import { homedir, userInfo } from "node:os";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

it("runs with a temporary HOME and agentDir, never the real ~/.pi", () => {
	const realPi = join(userInfo().homedir, ".pi");
	expect(homedir()).not.toBe(userInfo().homedir);
	expect(relative(realPi, process.env.PI_CODING_AGENT_DIR ?? realPi).startsWith("..")).toBe(true);
});
