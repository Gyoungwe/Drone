import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openExtensionReadHost } from "./extension-read-host";
import type { ExtensionAPI } from "./sdk";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-read-host-"));
	dirs.push(dir);
	return dir;
}

/** A read-only extension that subscribes at factory time and reads settings when asked. */
function readerExtension(pi: ExtensionAPI): void {
	pi.events.on("demo:read", (payload) => {
		const request = payload as { v: number; reply: (answer: Promise<unknown>) => void };
		request.reply(Promise.resolve({ v: 1, result: { settings: typeof pi.getSettings() } }));
	});
}

describe("openExtensionReadHost", () => {
	it("answers a request topic from a session-less page with core actions bound", async () => {
		const dir = tempDir();
		const host = await openExtensionReadHost({
			agentDir: dir,
			cwd: dir,
			extensionPaths: [],
			extensionFactories: [{ name: "demo", factory: readerExtension }],
		});
		await expect(host.request("demo:read", { v: 1 })).resolves.toEqual({
			v: 1,
			result: { settings: "object" },
		});
		await expect(host.request("demo:none", { v: 1 })).rejects.toThrow(/expected one answer, got 0/);
		await host.dispose();
	});
});
