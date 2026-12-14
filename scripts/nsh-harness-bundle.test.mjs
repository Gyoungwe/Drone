import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildNshHostBundle } from "./build-nsh-host-bundle.mjs";
import { verifyHostDirIntegrity } from "./check-nsh-release-artifacts.mjs";

test("buildNshHostBundle bundles @gyoungwe/drone-harness + contracts and fails closed when removed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-harness-test-"));
	try {
		const outDir = join(dir, "host");
		const result = await buildNshHostBundle({ out: outDir, allowUnstagedExtensions: true });
		assert.equal(result.selfCheck.ok, true);
		assert.equal(result.selfCheck.harnessVerified, true);
		assert.ok(result.selfCheck.bundledExtensionsCount >= 1);
		assert.ok(
			existsSync(join(outDir, "extension-packages/node_modules/@gyoungwe/drone-harness/package.json")),
		);
		assert.ok(
			existsSync(join(outDir, "extension-packages/node_modules/@gyoungwe/drone-contracts/package.json")),
		);

		rmSync(join(outDir, "extension-packages/node_modules/@gyoungwe/drone-harness"), {
			recursive: true,
			force: true,
		});
		assert.throws(() => verifyHostDirIntegrity(outDir), /drone-harness/);
		assert.throws(() =>
			execFileSync(process.execPath, ["--disable-sigusr1", result.entryPath, "--self-check"], {
				cwd: outDir,
				env: {
					HOME: dir,
					USERPROFILE: dir,
					DRONE_NSH_PACKAGED: "1",
					DRONE_NSH_HOST_SHA256: result.entrySha256,
				},
				stdio: "pipe",
			}),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
