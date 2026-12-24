import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { defaultHotSlotsState, readHotSlotsState, writeHotSlotsStateAtomic } from "../nsh-updater-slots";
import type { DroneEvent, HomebrewUpgradeResult, NshHostContext } from "../types";
import { createUpdateHandlers } from "./updates";
import type { HomebrewExecFileFn } from "./updates-homebrew";

interface RecordedBrewCall {
	readonly file: string;
	readonly args: readonly string[];
	readonly env: NodeJS.ProcessEnv;
}

async function createHomebrewFixture(
	onTestFinished: (fn: () => Promise<void>) => void,
	opts: {
		readonly shellVersion?: string;
		readonly latestVersion?: string;
		readonly minShellVersion?: string | null;
		readonly execFileImpl: HomebrewExecFileFn;
		readonly appInfoPlistPath?: string;
	},
) {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i601-brew-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const slotsDir = join(workDir, "slots");
	const fakeBrew = join(workDir, "brew");
	await writeFile(fakeBrew, "#!/bin/sh\nexit 0\n", "utf8");
	await chmod(fakeBrew, 0o755);

	const shellVersion = opts.shellVersion ?? "0.42.2";
	const latestVersion = opts.latestVersion ?? "0.43.0";
	writeHotSlotsStateAtomic(slotsDir, {
		...defaultHotSlotsState(),
		lastCheckedAt: "2026-12-24T00:00:00.000Z",
		lastCheckResult: {
			currentVersion: shellVersion,
			latestVersion,
			updateAvailable: true,
			hotUpdateAvailable: false,
			homebrewUpgradeAvailable: true,
			installMethod: "homebrew-cask",
			releaseNotes: "Release 0.43.0",
			assetBytes: null,
			verified: true,
			checkedAt: "2026-12-24T00:00:00.000Z",
			minShellVersion: opts.minShellVersion ?? latestVersion,
			shellUpgradeRequired: true,
			releaseUrl: `https://github.com/Gyoungwe/Drone/releases/tag/v${latestVersion}`,
			downloadUrl: `https://github.com/Gyoungwe/Drone/releases/download/v${latestVersion}/drone-mac-arm64.dmg`,
		},
	});

	const events: DroneEvent[] = [];
	const ctx: NshHostContext = {
		backend: {},
		agentDir: workDir,
		defaultCwd: workDir,
		workspaceRoots: new Set([workDir]),
		emitEvent: (ev) => events.push(ev),
	};
	const handlers = createUpdateHandlers(ctx, {
		env: {
			DRONE_SHELL_VERSION: shellVersion,
			DRONE_INSTALL_METHOD: "homebrew-cask",
			DRONE_HOMEBREW_TEST_BIN: fakeBrew,
			DRONE_UPDATE_STATE_DIR: slotsDir,
			HOMEBREW_NO_AUTO_UPDATE: "1",
		},
		platform: "darwin",
		execFileImpl: opts.execFileImpl,
		...(opts.appInfoPlistPath ? { appInfoPlistPath: opts.appInfoPlistPath } : {}),
	});
	return { workDir, slotsDir, fakeBrew, events, handlers };
}

it("1. always invokes brew update (without HOMEBREW_NO_AUTO_UPDATE) before brew upgrade", async ({
	onTestFinished,
}) => {
	const calls: RecordedBrewCall[] = [];
	const execFileImpl: HomebrewExecFileFn = async (file, args, options) => {
		calls.push({ file, args: [...args], env: options.env });
		if (args[0] === "update") return { stdout: "Updated 1 tap (gyoungwe/drone).\n", stderr: "" };
		if (args[0] === "upgrade") return { stdout: "==> Upgrading drone 0.42.2 -> 0.43.0\n", stderr: "" };
		if (args[0] === "list") return { stdout: "drone 0.43.0\n", stderr: "" };
		throw new Error(`Unexpected args: ${args.join(" ")}`);
	};

	const { fakeBrew, handlers } = await createHomebrewFixture(onTestFinished, { execFileImpl });
	const res = (await handlers["updates.upgradeHomebrew"]?.()) as HomebrewUpgradeResult;

	expect(calls.map((c) => c.args)).toEqual([
		["update"],
		["upgrade", "--cask", "gyoungwe/drone/drone"],
		["list", "--cask", "--versions", "gyoungwe/drone/drone"],
	]);
	expect(calls[0]?.file).toBe(fakeBrew);
	expect(calls[0]?.env.HOMEBREW_NO_AUTO_UPDATE).toBeUndefined();
	expect(calls[1]?.env.HOMEBREW_NO_AUTO_UPDATE).toBe("1");
	expect(res.ok).toBe(true);
	expect(res.stdout).toContain("[brew update]");
	expect(res.stdout).toContain("Updated 1 tap (gyoungwe/drone).");
	expect(res.stdout).toContain("[brew upgrade]");
});

it("2. refuses fake green success when brew outputs Not upgrading and version stays 0.42.2 < 0.43.0", async ({
	onTestFinished,
}) => {
	const execFileImpl: HomebrewExecFileFn = async (_file, args) => {
		if (args[0] === "update") return { stdout: "Already up-to-date.\n", stderr: "" };
		if (args[0] === "upgrade") {
			return {
				stdout: "",
				stderr: "Warning: Not upgrading drone, the latest version is already installed\n",
			};
		}
		if (args[0] === "list") return { stdout: "drone 0.42.2\n", stderr: "" };
		throw new Error(`Unexpected args: ${args.join(" ")}`);
	};

	const { slotsDir, events, handlers } = await createHomebrewFixture(onTestFinished, { execFileImpl });
	const res = (await handlers["updates.upgradeHomebrew"]?.()) as HomebrewUpgradeResult;

	expect(res).toMatchObject({
		ok: false,
		exitCode: 0,
		installedVersion: "0.42.2",
		targetVersion: "0.43.0",
		tapNotSynced: true,
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/tag/v0.43.0",
	});
	expect(res.reason).toContain("Homebrew Tap 尚未同步到 v0.43.0");
	expect(res.reason).toContain("v0.42.2");
	expect(res.reason).toContain("https://github.com/Gyoungwe/Drone/releases/tag/v0.43.0");
	expect(res.stderr).toContain("Warning: Not upgrading drone, the latest version is already installed");
	expect(res.status.lastResult?.homebrewUpgradeAvailable).toBe(true);
	expect(readHotSlotsState(slotsDir).lastCheckResult?.homebrewUpgradeAvailable).toBe(true);
	expect(events.some((e) => e.type === "update_progress" && e.stage === "error")).toBe(true);
	expect(events.some((e) => e.type === "update_progress" && e.stage === "done")).toBe(false);
});

it("3. returns genuine success when installed version advances from 0.42.2 to 0.43.0", async ({
	onTestFinished,
}) => {
	const execFileImpl: HomebrewExecFileFn = async (_file, args) => {
		if (args[0] === "update") return { stdout: "Updated 1 tap (gyoungwe/drone).\n", stderr: "" };
		if (args[0] === "upgrade") return { stdout: "🍺  drone was successfully upgraded!\n", stderr: "" };
		if (args[0] === "list") return { stdout: "drone 0.43.0\n", stderr: "" };
		throw new Error(`Unexpected args: ${args.join(" ")}`);
	};

	const { slotsDir, events, handlers } = await createHomebrewFixture(onTestFinished, { execFileImpl });
	const res = (await handlers["updates.upgradeHomebrew"]?.()) as HomebrewUpgradeResult;

	expect(res).toMatchObject({
		ok: true,
		exitCode: 0,
		installedVersion: "0.43.0",
		targetVersion: "0.43.0",
		tapNotSynced: false,
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/tag/v0.43.0",
	});
	expect(res.status.lastResult?.homebrewUpgradeAvailable).toBe(false);
	expect(readHotSlotsState(slotsDir).lastCheckResult?.homebrewUpgradeAvailable).toBe(false);
	expect(events.some((e) => e.type === "update_progress" && e.stage === "done")).toBe(true);
});

it("4a. surfaces clean actionable guidance when brew upgrade exits non-zero", async ({ onTestFinished }) => {
	const execFileImpl: HomebrewExecFileFn = async (_file, args) => {
		if (args[0] === "update") return { stdout: "Already up-to-date.\n", stderr: "" };
		const err = Object.assign(new Error("brew upgrade exited 1"), {
			code: 1,
			stdout: "",
			stderr: "Error: Failure while executing; `curl` exited with 6.\n",
		});
		throw err;
	};

	const { slotsDir, handlers } = await createHomebrewFixture(onTestFinished, { execFileImpl });
	const res = (await handlers["updates.upgradeHomebrew"]?.()) as HomebrewUpgradeResult;

	expect(res).toMatchObject({
		ok: false,
		exitCode: 1,
		installedVersion: "0.42.2",
		targetVersion: "0.43.0",
		tapNotSynced: false,
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/tag/v0.43.0",
	});
	expect(res.reason).toContain("Homebrew 升级失败");
	expect(res.reason).toContain("https://github.com/Gyoungwe/Drone/releases/tag/v0.43.0");
	expect(res.stderr).toContain("curl");
	expect(readHotSlotsState(slotsDir).lastCheckResult?.homebrewUpgradeAvailable).toBe(true);
});

it("4b. never reports fake green when brew update hits network error and upgrade does not advance version", async ({
	onTestFinished,
}) => {
	const execFileImpl: HomebrewExecFileFn = async (_file, args) => {
		if (args[0] === "update") {
			const err = Object.assign(new Error("brew update network error"), {
				code: 1,
				stdout: "",
				stderr:
					"fatal: unable to access 'https://github.com/Gyoungwe/homebrew-drone/': Could not resolve host\n",
			});
			throw err;
		}
		if (args[0] === "upgrade") {
			return {
				stdout: "",
				stderr: "Warning: Not upgrading drone, the latest version is already installed\n",
			};
		}
		if (args[0] === "list") return { stdout: "drone 0.42.2\n", stderr: "" };
		throw new Error(`Unexpected args: ${args.join(" ")}`);
	};

	const { handlers } = await createHomebrewFixture(onTestFinished, { execFileImpl });
	const res = (await handlers["updates.upgradeHomebrew"]?.()) as HomebrewUpgradeResult;

	expect(res).toMatchObject({
		ok: false,
		installedVersion: "0.42.2",
		targetVersion: "0.43.0",
		tapNotSynced: true,
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/tag/v0.43.0",
	});
	expect(res.reason).toContain("Homebrew 刷新软件源失败");
	expect(res.reason).toContain("v0.43.0");
	expect(res.reason).toContain("v0.42.2");
	expect(res.stderr).toContain("Could not resolve host");
});

it("5. falls back to Info.plist version when brew list returns empty output", async ({ onTestFinished }) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i601-plist-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const plistPath = join(workDir, "Info.plist");
	await writeFile(
		plistPath,
		'<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key><string>0.43.0</string></dict></plist>',
		"utf8",
	);
	const execFileImpl: HomebrewExecFileFn = async (_file, args) => {
		if (args[0] === "update") return { stdout: "Updated 1 tap.\n", stderr: "" };
		if (args[0] === "upgrade") return { stdout: "upgraded\n", stderr: "" };
		if (args[0] === "list") return { stdout: "", stderr: "" };
		throw new Error(`Unexpected args: ${args.join(" ")}`);
	};

	const { handlers } = await createHomebrewFixture(onTestFinished, {
		execFileImpl,
		appInfoPlistPath: plistPath,
	});
	const res = (await handlers["updates.upgradeHomebrew"]?.()) as HomebrewUpgradeResult;
	expect(res).toMatchObject({ ok: true, installedVersion: "0.43.0", tapNotSynced: false });
});

it("6. ignores non-cask stdout warnings, malformed tokens, 2-segment versions, and prerelease < target", async ({
	onTestFinished,
}) => {
	const rejectCases = [
		{
			name: "warning line higher semver",
			out: "Warning: Homebrew 4.5.0 deprecated\ndrone 0.42.2\n",
			synced: true,
		},
		{ name: "prerelease below stable target", out: "drone 0.43.0-rc.1\n", synced: true },
		{ name: "trailing hyphen garbage", out: "drone 0.43.0-\n", synced: false },
		{ name: "4-segment non-semver", out: "drone 0.43.0.1\n", synced: false },
		{ name: "2-segment version", out: "drone 0.43\n", synced: false },
		{ name: "path traversal garbage", out: "drone 0.43.0/../../evil\n", synced: false },
		{ name: "invalid build metadata", out: "drone 0.43.0+bad!!\n", synced: false },
	];
	for (const tc of rejectCases) {
		const execFileImpl: HomebrewExecFileFn = async (_file, args) => {
			if (args[0] === "update") return { stdout: "Already up-to-date.\n", stderr: "" };
			if (args[0] === "upgrade") return { stdout: "", stderr: "" };
			if (args[0] === "list") return { stdout: tc.out, stderr: "" };
			throw new Error(`Unexpected args: ${args.join(" ")}`);
		};
		const { handlers } = await createHomebrewFixture(onTestFinished, { execFileImpl });
		const res = (await handlers["updates.upgradeHomebrew"]?.()) as HomebrewUpgradeResult;
		expect(res.ok, tc.name).toBe(false);
		expect(res.tapNotSynced, tc.name).toBe(tc.synced);
	}
});

it("7. parses multi-version, v-prefixed, and valid build-metadata brew list output and rejects URL-injected target", async ({
	onTestFinished,
}) => {
	const okCases = ["  drone   0.42.2   v0.43.0  \r\n", "gyoungwe/drone/drone 0.42.2 0.43.0+20261224\n"];
	for (const listOut of okCases) {
		const execFileImpl: HomebrewExecFileFn = async (_file, args) => {
			if (args[0] === "update") return { stdout: "Updated.\n", stderr: "" };
			if (args[0] === "upgrade") return { stdout: "Upgraded.\n", stderr: "" };
			if (args[0] === "list") return { stdout: listOut, stderr: "" };
			throw new Error(`Unexpected args: ${args.join(" ")}`);
		};
		const { handlers } = await createHomebrewFixture(onTestFinished, {
			execFileImpl,
			latestVersion: "0.42.2",
			minShellVersion: "v0.43.0",
		});
		const res = (await handlers["updates.upgradeHomebrew"]?.()) as HomebrewUpgradeResult;
		expect(res).toMatchObject({ ok: true, installedVersion: "0.43.0", targetVersion: "0.43.0" });
	}

	const injectedExec: HomebrewExecFileFn = async (_file, args) => {
		if (args[0] === "update") return { stdout: "Already up-to-date.\n", stderr: "" };
		if (args[0] === "upgrade") return { stdout: "", stderr: "" };
		if (args[0] === "list") return { stdout: "drone 0.42.2\n", stderr: "" };
		throw new Error(`Unexpected args: ${args.join(" ")}`);
	};
	const { handlers: injHandlers } = await createHomebrewFixture(onTestFinished, {
		execFileImpl: injectedExec,
		latestVersion: "0.43.0/../../evil?x=1#frag",
		minShellVersion: "0.43.0/../../evil?x=1#frag",
	});
	const injRes = (await injHandlers["updates.upgradeHomebrew"]?.()) as HomebrewUpgradeResult;
	expect(injRes).toMatchObject({
		ok: false,
		installedVersion: "0.42.2",
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/latest",
	});
	expect(injRes.targetVersion).toBeUndefined();
});

it("8. refuses fake green when already on latest version and brew update fails", async ({
	onTestFinished,
}) => {
	const execFileImpl: HomebrewExecFileFn = async (_file, args) => {
		if (args[0] === "update") {
			throw Object.assign(new Error("brew update timed out"), { code: null, stdout: "", stderr: "" });
		}
		if (args[0] === "upgrade") return { stdout: "", stderr: "Warning: Not upgrading drone\n" };
		if (args[0] === "list") return { stdout: "drone 0.43.0\n", stderr: "" };
		throw new Error(`Unexpected args: ${args.join(" ")}`);
	};
	const { handlers } = await createHomebrewFixture(onTestFinished, {
		execFileImpl,
		shellVersion: "0.43.0",
		latestVersion: "0.43.0",
		minShellVersion: "0.43.0",
	});
	const res = (await handlers["updates.upgradeHomebrew"]?.()) as HomebrewUpgradeResult;
	expect(res).toMatchObject({
		ok: false,
		exitCode: 1,
		installedVersion: "0.43.0",
		tapNotSynced: true,
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/latest",
	});
	expect(res.stderr).toContain("brew update timed out");
});
