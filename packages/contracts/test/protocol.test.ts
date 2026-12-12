import { expect, it } from "vitest";
import { projectIndexDir, redactRecall, singleReply, validateTopic } from "../src/index.ts";
import { evaluatedText, signHostGateChallenge } from "../src/permissions/index.ts";

it("accepts exactly one response", async () => {
	expect(() => singleReply("check", [])).toThrow();
	expect(() => singleReply("check", [Promise.resolve(), Promise.resolve()])).toThrow();
	await expect(singleReply("check", [Promise.resolve(true)])).resolves.toBe(true);
});
it("isolates project indexes and rejects path traversal", () => {
	expect(projectIndexDir("/root", "/a")).not.toBe(projectIndexDir("/root", "/b"));
	expect(validateTopic("../x")).not.toBeNull();
	expect(redactRecall("https://user:pwd@example.org")).not.toContain("pwd");
});
it("binds approval to arguments and ownership to a session", () => {
	expect(evaluatedText("read", { path: "a" })).not.toBe(evaluatedText("read", { path: "b" }));
	const key = Buffer.alloc(32);
	expect(signHostGateChallenge(key, "test", "a")).not.toBe(signHostGateChallenge(key, "test", "b"));
});
