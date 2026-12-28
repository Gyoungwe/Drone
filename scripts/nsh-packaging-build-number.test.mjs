import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "./fetch-agent-desktop-binary.test.mjs";
import { verifyMacAppStructure } from "./check-nsh-release-artifacts.mjs";
import { packageNshMacos, parseMacPackageArgs } from "./package-nsh-macos.mjs";
import { packageNshWindows } from "./package-nsh-windows.mjs";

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

function createMacMockExec(expectedBuildInOutput, includeUpdaterConfig = true) {
	const state = { seenBuild: null, seenInputDir: null, sourceRawDuringRun: null };
	const mockExec = (cmd, args) => {
		if (cmd !== "nsh") return;
		const inputDir = args[args.length - 1];
		state.seenInputDir = inputDir;
		state.seenBuild = JSON.parse(readFileSync(join(inputDir, "nsh.json"), "utf8")).build;
		const appRoot = join(args[args.indexOf("--out") + 1], "Drone.app", "Contents");
		mkdirSync(join(appRoot, "MacOS"), { recursive: true });
		mkdirSync(join(appRoot, "Resources", "nsh", "assets"), { recursive: true });
		writeFileSync(join(appRoot, "MacOS", "Drone"), "fake-macho");
		writeFileSync(join(appRoot, "Info.plist"), '<?xml version="1.0"?><plist version="1.0"><dict/></plist>');
		if (!includeUpdaterConfig) return;
		const cfg = { id: "ai.drone.desktop", packages: { roots: ["abc"] } };
		if (expectedBuildInOutput !== undefined) cfg.build = expectedBuildInOutput;
		writeFileSync(join(appRoot, "Resources", "nsh", "assets", "nsh-updater.json"), JSON.stringify(cfg));
	};
	return { state, mockExec };
}

function createWinMockExec(expectedBuildInOutput, includeUpdaterConfig = true) {
	return (cmd, args) => {
		if (cmd !== "nsh") return;
		const appRoot = join(args[args.indexOf("--out") + 1], "Drone");
		mkdirSync(join(appRoot, "nsh", "assets"), { recursive: true });
		writeFileSync(join(appRoot, "Drone.exe"), "fake-exe");
		if (!includeUpdaterConfig) return;
		const cfg = { id: "ai.drone.desktop", packages: { roots: ["abc"] } };
		if (expectedBuildInOutput !== undefined) cfg.build = expectedBuildInOutput;
		writeFileSync(join(appRoot, "nsh", "assets", "nsh-updater.json"), JSON.stringify(cfg));
	};
}

test("packageNshMacos stages --build-number without mutating input nsh.json and verifies output build", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-buildnum-test-"));
	try {
		const f = setupMacFixture(dir);
		const { state, mockExec } = createMacMockExec(1_798_000_555);
		const wrapExec = (cmd, args) => {
			if (cmd === "nsh") state.sourceRawDuringRun = readFileSync(join(f.nshRepo, "nsh.json"), "utf8");
			mockExec(cmd, args);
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
		const res = packageNshMacos({ ...base, buildNumber: 1_798_000_555 }, { execFileSync: wrapExec });
		assert.equal(state.seenBuild, 1_798_000_555);
		assert.notEqual(state.seenInputDir, f.nshRepo);
		assert.equal(state.sourceRawDuringRun, f.originalJson);
		assert.equal(readFileSync(join(f.nshRepo, "nsh.json"), "utf8"), f.originalJson);
		assert.equal(
			verifyMacAppStructure(res.appPath, {
				skipCodesign: true,
				requireUpdaterConfig: true,
				expectedBuildNumber: 1_798_000_555,
			}).hasUpdaterConfig,
			true,
		);
		for (const badBuild of [0x1_0000_0000, "0123", "0x10", "1e5", "", " 42 ", 0, -5, 1.5]) {
			assert.throws(
				() => packageNshMacos({ ...base, buildNumber: badBuild }, { execFileSync: wrapExec }),
				/Invalid --build-number/,
			);
		}
		assert.equal(parseMacPackageArgs(["--build-number", "0123"]).buildNumber, "0123");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("packageNshMacos fails when output nsh-updater.json omits or mismatches build or input is symlink", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-buildnum-missing-"));
	try {
		const f = setupMacFixture(dir);
		const base = {
			nshRepo: f.nshRepo,
			hostDir: f.hostDir,
			version: "0.43.0",
			out: f.outDir,
			nodeBin: f.nodeBin,
			icon: f.iconPath,
			skipDmg: true,
		};
		const missing = createMacMockExec(undefined);
		assert.throws(
			() => packageNshMacos({ ...base, buildNumber: 1_798_000_555 }, { execFileSync: missing.mockExec }),
			/build mismatch: expected 1798000555, got undefined/,
		);
		const wrong = createMacMockExec(42);
		assert.throws(
			() => packageNshMacos({ ...base, buildNumber: 1_798_000_555 }, { execFileSync: wrong.mockExec }),
			/build mismatch: expected 1798000555, got 42/,
		);
		assert.equal(readFileSync(join(f.nshRepo, "nsh.json"), "utf8"), f.originalJson);
		if (process.platform !== "win32") {
			const realCfg = join(dir, "real-nsh.json");
			writeFileSync(realCfg, f.originalJson);
			rmSync(join(f.nshRepo, "nsh.json"));
			symlinkSync(realCfg, join(f.nshRepo, "nsh.json"));
			assert.throws(
				() => packageNshMacos({ ...base, buildNumber: 123 }, { execFileSync: wrong.mockExec }),
				/non-symlink regular file/,
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("both packagers enforce updater config and build when --build-number is set even if source nsh.json omits updater", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-no-updater-"));
	try {
		const f = setupMacFixture(dir);
		writeFileSync(join(f.nshRepo, "nsh.json"), JSON.stringify({ id: "ai.drone.desktop", build: 1 }, null, 2));
		const base = {
			nshRepo: f.nshRepo,
			hostDir: f.hostDir,
			version: "0.43.0",
			out: f.outDir,
			nodeBin: f.nodeBin,
			icon: f.iconPath,
			skipDmg: true,
			buildNumber: 1_798_000_777,
		};
		assert.throws(
			() => packageNshMacos(base, { execFileSync: createMacMockExec(undefined, false).mockExec }),
			/Missing embedded macOS updater config/,
		);
		assert.throws(
			() => packageNshMacos(base, { execFileSync: createMacMockExec(undefined, true).mockExec }),
			/build mismatch: expected 1798000777, got undefined/,
		);
		assert.throws(
			() => packageNshWindows(base, { execFileSync: createWinMockExec(undefined, false) }),
			/Missing embedded Windows updater config/,
		);
		assert.throws(
			() => packageNshWindows(base, { execFileSync: createWinMockExec(undefined, true) }),
			/build mismatch: expected 1798000777, got undefined/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
