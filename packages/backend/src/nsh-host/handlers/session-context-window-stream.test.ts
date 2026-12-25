import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readPersistedSessionModel } from "./session-context-window";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("streams past a >8 MiB poison toolResult line and still reads the trailing model_change", async () => {
	const dir = makeTempDir("drone-scw-poison-");
	const file = resolve(dir, "poison-session.jsonl");
	const poison = `{"type":"message","message":{"role":"toolResult","content":[{"type":"text","text":"${"A".repeat(10 * 1024 * 1024)}"}]}}`;
	writeFileSync(
		file,
		[
			JSON.stringify({ type: "session", id: "s-poison" }),
			JSON.stringify({ type: "model_change", provider: "openai", modelId: "gpt-5" }),
			poison,
			JSON.stringify({
				type: "model_change",
				provider: "google-antigravity",
				modelId: "gemini-4-neon-high",
			}),
		].join("\n"),
		"utf8",
	);

	await expect(readPersistedSessionModel(file)).resolves.toEqual({
		provider: "antigravity",
		modelId: "gemini-4-neon-high",
	});
});
