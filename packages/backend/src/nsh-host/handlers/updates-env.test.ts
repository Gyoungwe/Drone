import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveShellVersion } from "./updates-env";

const REPO_ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const ROOT_VERSION = (
	JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version: string }
).version;

describe("resolveShellVersion", () => {
	it("prefers explicit shellVersion option and DRONE_SHELL_VERSION env", () => {
		expect(resolveShellVersion({ shellVersion: "v1.2.3" }, { DRONE_SHELL_VERSION: "0.9.9" })).toBe("1.2.3");
		expect(resolveShellVersion({}, { DRONE_SHELL_VERSION: "v0.41.0" })).toBe("0.41.0");
	});

	it("ignores workspace @drone/backend package.json and resolves root drone version in dev mode", () => {
		const backendDir = join(REPO_ROOT, "packages", "backend");
		expect(resolveShellVersion({ cwd: backendDir }, {})).toBe(ROOT_VERSION);
	});

	it("never misreads unrelated ancestor package.json when packaged without DRONE_SHELL_VERSION", async ({
		onTestFinished,
	}) => {
		const sandbox = await mkdtemp(join(tmpdir(), "drone-updates-env-"));
		onTestFinished(() => rm(sandbox, { recursive: true, force: true }));
		const nested = join(sandbox, "workspace", "sub");
		await mkdir(nested, { recursive: true });
		await writeFile(
			join(sandbox, "package.json"),
			JSON.stringify({ name: "unrelated-parent", version: "9.9.9" }),
			"utf8",
		);
		await writeFile(
			join(nested, "package.json"),
			JSON.stringify({ name: "drone", version: "8.8.8" }),
			"utf8",
		);
		const fakePackagedEntry = pathToFileURL(join(sandbox, "app", "host", "nsh-host.mjs")).href;
		expect(resolveShellVersion({ cwd: nested, moduleUrl: fakePackagedEntry }, {})).toBe("0.40.0");
	});
});
