import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyMacAppStructure } from "./check-nsh-release-artifacts.mjs";
import { packageNshMacos, parseMacPackageArgs } from "./package-nsh-macos.mjs";

function createFakeHostDir(rootDir) {
	const hostDir = join(rootDir, "host");
	mkdirSync(join(hostDir, "harness", "agents"), { recursive: true });
	mkdirSync(join(hostDir, "extension-packages/node_modules/@gyoungwe/drone-harness"), { recursive: true });
	const entryBytes = Buffer.from("export const ok = true;\n", "utf8");
	const entrySha256 = createHash("sha256").update(entryBytes).digest("hex");
	const agentBytes = Buffer.from("# agent\n", "utf8");
	const agentSha256 = createHash("sha256").update(agentBytes).digest("hex");
	writeFileSync(join(hostDir, "nsh-host.mjs"), entryBytes);
	writeFileSync(join(hostDir, "harness", "agents", "main.md"), agentBytes);
	writeFileSync(
		join(hostDir, "host-manifest.json"),
		JSON.stringify({
			schemaVersion: 1,
			entry: "nsh-host.mjs",
			entrySha256,
			agents: { "main.md": agentSha256 },
		}),
	);
	writeFileSync(
		join(hostDir, "extension-packages/node_modules/@gyoungwe/drone-harness/package.json"),
		JSON.stringify({ name: "@gyoungwe/drone-harness", version: "0.0.0" }),
	);
	return { hostDir, entrySha256 };
}

function setupMacFixture(dir) {
	const nshRepo = join(dir, "drone-nsh");
	const outDir = join(dir, "dist");
	const nodeBin = join(dir, "fake-node");
	const iconPath = join(dir, "icon.png");
	mkdirSync(nshRepo, { recursive: true });
	const originalJson = JSON.stringify(
		{
			id: "ai.drone.desktop",
			build: 1,
			updater: { publicKey: "abc", packages: { roots: ["abc"], source: "runtime" } },
		},
		null,
		2,
	);
	writeFileSync(join(nshRepo, "nsh.json"), originalJson);
	writeFileSync(nodeBin, "fake-node");
	writeFileSync(iconPath, "fake-icon");
	const { hostDir } = createFakeHostDir(dir);
	return { nshRepo, outDir, nodeBin, iconPath, hostDir, originalJson };
}

test("packageNshMacos patches and restores nsh.json --build-number and enforces assets/nsh-updater.json", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-buildnum-test-"));
	try {
		const f = setupMacFixture(dir);
		let seenBuild = null;
		const mockExec = (cmd, args) => {
			if (cmd !== "nsh") return;
			seenBuild = JSON.parse(readFileSync(join(f.nshRepo, "nsh.json"), "utf8")).build;
			const appRoot = join(args[args.indexOf("--out") + 1], "Drone.app", "Contents");
			mkdirSync(join(appRoot, "MacOS"), { recursive: true });
			mkdirSync(join(appRoot, "Resources", "nsh", "assets"), { recursive: true });
			writeFileSync(join(appRoot, "MacOS", "Drone"), "fake-macho");
			writeFileSync(
				join(appRoot, "Resources", "nsh", "assets", "nsh-updater.json"),
				JSON.stringify({ id: "ai.drone.desktop", packages: { roots: ["abc"] } }),
			);
		};
		const base = {
			nshRepo: f.nshRepo,
			hostDir: f.hostDir,
			version: "0.43.0",
			out: f.outDir,
			nodeBin: f.nodeBin,
			icon: f.iconPath,
			skipDmg: true,
		};
		const res = packageNshMacos({ ...base, buildNumber: 1_798_000_555 }, { execFileSync: mockExec });
		assert.equal(seenBuild, 1_798_000_555);
		assert.equal(readFileSync(join(f.nshRepo, "nsh.json"), "utf8"), f.originalJson);
		assert.equal(
			verifyMacAppStructure(res.appPath, { skipCodesign: true, requireUpdaterConfig: true }).hasUpdaterConfig,
			true,
		);
		for (const badBuild of [0x1_0000_0000, "0123", "0x10", "1e5", "", " 42 ", 0, -5, 1.5]) {
			assert.throws(
				() => packageNshMacos({ ...base, buildNumber: badBuild }, { execFileSync: mockExec }),
				/Invalid --build-number/,
			);
		}
		assert.equal(parseMacPackageArgs(["--build-number", "0123"]).buildNumber, "0123");

		// Reject invalid embedded updater config schema (empty root string)
		writeFileSync(
			join(res.appPath, "Contents", "Resources", "nsh", "assets", "nsh-updater.json"),
			JSON.stringify({ id: "ai.drone.desktop", packages: { roots: ["   "] } }),
		);
		assert.throws(
			() => verifyMacAppStructure(res.appPath, { skipCodesign: true, requireUpdaterConfig: true }),
			/Invalid macOS nsh-updater\.json/,
		);

		if (process.platform !== "win32") {
			const realCfg = join(dir, "real-nsh.json");
			writeFileSync(realCfg, f.originalJson);
			rmSync(join(f.nshRepo, "nsh.json"));
			symlinkSync(realCfg, join(f.nshRepo, "nsh.json"));
			assert.throws(
				() => packageNshMacos({ ...base, buildNumber: 123 }, { execFileSync: mockExec }),
				/non-symlink regular file/,
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
