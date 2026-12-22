#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { isMainModule } from "./is-main-module.mjs";
import { REPO_ROOT } from "./lib/script-utils.mjs";

const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const POSITIVE_DECIMAL_INT_RE = /^[1-9]\d*$/;
const MAX_NSH_BUILD_NUMBER = 0xffffffff;

export function parseCommonNshPackageArgs(argv, extraFlags = {}) {
	const opts = {
		nshRepo: "",
		hostDir: "",
		version: "",
		buildNumber: undefined,
		out: "",
		nodeBin: process.execPath,
		icon: join(REPO_ROOT, "assets/icon.png"),
		nshBin: "nsh",
		...extraFlags,
	};
	const valueKeys = {
		"--nsh-repo": "nshRepo",
		"--host-dir": "hostDir",
		"--version": "version",
		"--build-number": "buildNumber",
		"--out": "out",
		"--node-bin": "nodeBin",
		"--icon": "icon",
		"--nsh-bin": "nshBin",
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const key = valueKeys[arg];
		if (key) {
			const val = argv[i + 1] ?? "";
			opts[key] = key === "version" ? val.replace(/^v/, "") : val;
			i += 1;
		} else if (arg === "--skip-dmg" && "skipDmg" in opts) {
			opts.skipDmg = true;
		}
	}
	return opts;
}

export function nshRepoDeclaresUpdater(nshRepo) {
	const cfgPath = join(nshRepo, "nsh.json");
	if (!existsSync(cfgPath)) return false;
	const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
	return Boolean(parsed && typeof parsed === "object" && parsed.updater);
}

export function assertPackagedUpdaterConfig(nshDir, label, expectedBuildNumber) {
	const assetsDir = join(nshDir, "assets");
	const configPath = join(assetsDir, "nsh-updater.json");
	if (!existsSync(configPath)) {
		throw new Error(`Missing embedded ${label} updater config: ${configPath}`);
	}
	const assetsStat = lstatSync(assetsDir);
	const st = lstatSync(configPath);
	if (
		assetsStat.isSymbolicLink() ||
		!assetsStat.isDirectory() ||
		st.isSymbolicLink() ||
		!st.isFile() ||
		st.size <= 0
	) {
		throw new Error(`Invalid embedded ${label} updater config: ${configPath}`);
	}
	const parsed = JSON.parse(readFileSync(configPath, "utf8"));
	const roots = parsed?.packages?.roots;
	if (
		parsed?.id !== "ai.drone.desktop" ||
		!Array.isArray(roots) ||
		roots.length === 0 ||
		!roots.every((r) => typeof r === "string" && r.trim() !== "")
	) {
		throw new Error(`Invalid embedded ${label} updater config schema: ${configPath}`);
	}
	if (
		expectedBuildNumber !== undefined &&
		parsed.build !== undefined &&
		parsed.build !== expectedBuildNumber
	) {
		throw new Error(
			`Embedded ${label} updater config build mismatch: expected ${expectedBuildNumber}, got ${parsed.build}`,
		);
	}
}

export function withPatchedNshBuildNumber(nshRepo, buildNumber, fn) {
	if (buildNumber === undefined) return fn();
	const cfgPath = join(nshRepo, "nsh.json");
	if (!existsSync(cfgPath)) throw new Error(`Missing nsh.json for --build-number: ${cfgPath}`);
	const st = lstatSync(cfgPath);
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`nsh.json must be a non-symlink regular file: ${cfgPath}`);
	}
	const originalRaw = readFileSync(cfgPath, "utf8");
	const parsed = JSON.parse(originalRaw);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Invalid nsh.json object: ${cfgPath}`);
	}
	const next = { ...parsed, build: buildNumber };
	writeFileSync(cfgPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
	try {
		return fn();
	} finally {
		writeFileSync(cfgPath, originalRaw, "utf8");
	}
}

export function parseMacPackageArgs(argv) {
	return parseCommonNshPackageArgs(argv, { skipDmg: false });
}

export function readHostEntrySha256(hostDir) {
	const manifestPath = join(hostDir, "host-manifest.json");
	if (!existsSync(manifestPath)) {
		throw new Error(`Missing host-manifest.json in host directory: ${hostDir}`);
	}
	const manifestStat = lstatSync(manifestPath);
	if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
		throw new Error(`host-manifest.json must be a regular file: ${manifestPath}`);
	}
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (
		manifest?.entry !== "nsh-host.mjs" ||
		typeof manifest?.entrySha256 !== "string" ||
		!SHA256_RE.test(manifest.entrySha256)
	) {
		throw new Error(`Invalid host-manifest.json in ${manifestPath}`);
	}
	const entryPath = join(hostDir, manifest.entry);
	if (!existsSync(entryPath)) {
		throw new Error(`Missing host entry in host directory: ${entryPath}`);
	}
	const entryStat = lstatSync(entryPath);
	if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
		throw new Error(`Host entry must be a regular file: ${entryPath}`);
	}
	const actualSha256 = createHash("sha256").update(readFileSync(entryPath)).digest("hex");
	const expectedSha256 = manifest.entrySha256.toLowerCase();
	if (actualSha256 !== expectedSha256) {
		throw new Error(
			`Host entry SHA-256 mismatch against host-manifest.json: expected ${expectedSha256}, got ${actualSha256}`,
		);
	}
	return expectedSha256;
}

export function mergeSha256Sums(sumsPath, fileName, sha256Hex) {
	const entries = new Map();
	if (existsSync(sumsPath)) {
		for (const line of readFileSync(sumsPath, "utf8").split(/\r?\n/)) {
			const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
			if (match) entries.set(match[2].trim(), match[1].toLowerCase());
		}
	}
	entries.set(fileName, sha256Hex.toLowerCase());
	const content = `${[...entries.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, hash]) => `${hash}  ${name}`)
		.join("\n")}\n`;
	writeFileSync(sumsPath, content, "utf8");
	return content;
}

function findAppBundle(rootDir) {
	const direct = join(rootDir, "Drone.app");
	if (existsSync(direct)) return direct;
	for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const full = join(rootDir, entry.name);
		if (entry.name.endsWith(".app")) return full;
		const nested = findAppBundle(full);
		if (nested) return nested;
	}
	return null;
}

function buildMacDmg(tmpWork, appOutPath, outDir, runExec, makeSymlink) {
	const dmgStage = join(tmpWork, "dmg-stage");
	mkdirSync(dmgStage, { recursive: true });
	cpSync(appOutPath, join(dmgStage, "Drone.app"), { recursive: true });
	makeSymlink("/Applications", join(dmgStage, "Applications"));

	const dmgPath = join(outDir, "drone-mac-arm64.dmg");
	rmSync(dmgPath, { force: true });
	runExec(
		"hdiutil",
		["create", "-volname", "Drone", "-srcfolder", dmgStage, "-ov", "-format", "UDZO", dmgPath],
		{ stdio: "inherit" },
	);
	const dmgSha256 = createHash("sha256").update(readFileSync(dmgPath)).digest("hex");
	mergeSha256Sums(join(outDir, "SHA256SUMS"), basename(dmgPath), dmgSha256);
	return { dmgPath, dmgSha256 };
}

export function validateCommonNshPackageOptions(options) {
	const nshRepo = resolve(options.nshRepo ?? "");
	const hostDir = resolve(options.hostDir ?? "");
	const outDir = resolve(options.out ?? "");
	const nodeBin = resolve(options.nodeBin ?? process.execPath);
	const icon = resolve(options.icon ?? join(REPO_ROOT, "assets/icon.png"));
	const version = String(options.version ?? "")
		.trim()
		.replace(/^v/, "");
	if (!options.nshRepo || !existsSync(nshRepo)) throw new Error(`Missing --nsh-repo directory: ${nshRepo}`);
	if (!options.hostDir || !existsSync(hostDir)) throw new Error(`Missing --host-dir directory: ${hostDir}`);
	if (!options.out) throw new Error("Missing required --out directory");
	if (!VERSION_RE.test(version)) throw new Error(`Invalid semver --version: "${options.version}"`);
	if (!existsSync(nodeBin)) throw new Error(`Missing --node-bin binary: ${nodeBin}`);
	if (!existsSync(icon)) throw new Error(`Missing --icon file: ${icon}`);
	let buildNumber;
	if (options.buildNumber !== undefined) {
		const raw = options.buildNumber;
		if (typeof raw === "string") {
			if (!POSITIVE_DECIMAL_INT_RE.test(raw)) {
				throw new Error(`Invalid --build-number "${raw}" (expected integer 1..${MAX_NSH_BUILD_NUMBER})`);
			}
			buildNumber = Number(raw);
		} else if (typeof raw === "number") {
			buildNumber = raw;
		} else {
			buildNumber = Number.NaN;
		}
		if (!Number.isSafeInteger(buildNumber) || buildNumber <= 0 || buildNumber > MAX_NSH_BUILD_NUMBER) {
			throw new Error(`Invalid --build-number "${raw}" (expected integer 1..${MAX_NSH_BUILD_NUMBER})`);
		}
	}
	return { nshRepo, hostDir, outDir, nodeBin, icon, version, buildNumber, nshBin: options.nshBin ?? "nsh" };
}

export function packageNshMacos(options, deps = {}) {
	const runExec = deps.execFileSync ?? execFileSync;
	const makeSymlink = deps.symlinkSync ?? symlinkSync;
	const { nshRepo, hostDir, outDir, nodeBin, icon, version, buildNumber, nshBin } =
		validateCommonNshPackageOptions(options);
	const entrySha256 = readHostEntrySha256(hostDir);
	const requiresUpdaterConfig = nshRepoDeclaresUpdater(nshRepo);
	mkdirSync(outDir, { recursive: true });
	const tmpWork = mkdtempSync(join(tmpdir(), "drone-nsh-mac-"));

	try {
		const nshOut = join(tmpWork, "nsh-out");
		mkdirSync(nshOut, { recursive: true });
		withPatchedNshBuildNumber(nshRepo, buildNumber, () => {
			runExec(
				nshBin,
				[
					"package",
					"--target",
					"macos",
					"--sign",
					"-",
					"--arch",
					"arm64",
					"--id",
					"ai.drone.desktop",
					"--name",
					"Drone",
					"--app-version",
					version,
					"--icon",
					icon,
					"--out",
					nshOut,
					nshRepo,
				],
				{
					env: { ...process.env, DRONE_NSH_HOST_SHA256: entrySha256, DRONE_NSH_SHELL_VERSION: version },
					stdio: "inherit",
				},
			);
		});
		const builtApp = findAppBundle(nshOut);
		if (!builtApp) throw new Error(`nsh package did not produce a .app bundle under ${nshOut}`);

		const appOutPath = join(outDir, "Drone.app");
		rmSync(appOutPath, { recursive: true, force: true });
		cpSync(builtApp, appOutPath, { recursive: true });
		if (requiresUpdaterConfig) {
			assertPackagedUpdaterConfig(join(appOutPath, "Contents", "Resources", "nsh"), "macOS", buildNumber);
		}

		const runtimeDir = join(appOutPath, "Contents", "Resources", "runtime");
		const hostOutDir = join(appOutPath, "Contents", "Resources", "host");
		mkdirSync(runtimeDir, { recursive: true });
		const targetNode = join(runtimeDir, "node");
		copyFileSync(nodeBin, targetNode);
		chmodSync(targetNode, 0o755);
		rmSync(hostOutDir, { recursive: true, force: true });
		cpSync(hostDir, hostOutDir, { recursive: true });

		runExec("codesign", ["--force", "--sign", "-", targetNode], { stdio: "inherit" });
		runExec("codesign", ["--force", "--deep", "--sign", "-", appOutPath], { stdio: "inherit" });
		runExec("codesign", ["--verify", "--deep", "--strict", appOutPath], { stdio: "inherit" });

		const dmg = options.skipDmg
			? { dmgPath: null, dmgSha256: null }
			: buildMacDmg(tmpWork, appOutPath, outDir, runExec, makeSymlink);
		return { appPath: appOutPath, dmgPath: dmg.dmgPath, dmgSha256: dmg.dmgSha256, entrySha256, version };
	} finally {
		rmSync(tmpWork, { recursive: true, force: true });
	}
}

if (isMainModule(import.meta.url)) {
	try {
		const opts = parseMacPackageArgs(process.argv.slice(2));
		const result = packageNshMacos(opts);
		console.log(JSON.stringify(result, null, 2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
