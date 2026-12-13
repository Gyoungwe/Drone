#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainModule } from "./is-main-module.mjs";
import { REPO_ROOT } from "./lib/script-utils.mjs";

const EXTERNAL_ROOT_PACKAGES = [
	"@earendil-works/pi-ai",
	"@earendil-works/pi-coding-agent",
	"pdfjs-dist",
	"ssh2",
];

const ROLLDOWN_EXTERNALS = [
	/^@earendil-works(?:\/|$)/,
	/^pdfjs-dist(?:\/|$)/,
	/^ssh2(?:\/|$)/,
	/^cpu-features(?:\/|$)/,
	/^electron(?:\/|$)/,
];

const SKIP_COPY_NAMES = new Set([".bin", ".DS_Store", ".cache", ".github", ".vscode"]);

const sha256Buffer = (buf) => createHash("sha256").update(buf).digest("hex");

export function parseBuildHostArgs(argv) {
	const opts = {
		out: "",
		allowUnstagedExtensions: false,
		json: false,
		platform: process.platform,
		arch: process.arch,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = argv[i + 1] ?? "";
		if (arg === "--out") {
			opts.out = next;
			i += 1;
		} else if (arg === "--allow-unstaged-extensions") {
			opts.allowUnstagedExtensions = true;
		} else if (arg === "--json") {
			opts.json = true;
		} else if (arg === "--platform") {
			opts.platform = next;
			i += 1;
		} else if (arg === "--arch") {
			opts.arch = next;
			i += 1;
		}
	}
	return opts;
}

function findPackageDir(pkgName, searchRoots) {
	for (const root of searchRoots) {
		const candidate = join(root, ...pkgName.split("/"));
		if (existsSync(join(candidate, "package.json"))) return candidate;
	}
	return null;
}

function collectPackageDeps(pkgDir) {
	const depNames = new Set();
	const readDeps = (dir) => {
		const pkgPath = join(dir, "package.json");
		if (!existsSync(pkgPath)) return;
		const pkgJson = JSON.parse(readFileSync(pkgPath, "utf8"));
		for (const group of [pkgJson.dependencies, pkgJson.optionalDependencies, pkgJson.peerDependencies]) {
			if (!group || typeof group !== "object") continue;
			for (const name of Object.keys(group)) depNames.add(name);
		}
	};
	readDeps(pkgDir);
	const scanNested = (nmDir) => {
		if (!existsSync(nmDir)) return;
		for (const entry of readdirSync(nmDir, { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			const full = join(nmDir, entry.name);
			if (entry.name.startsWith("@") && entry.isDirectory()) {
				for (const sub of readdirSync(full, { withFileTypes: true })) {
					const subFull = join(full, sub.name);
					readDeps(subFull);
					scanNested(join(subFull, "node_modules"));
				}
			} else if (entry.isDirectory()) {
				readDeps(full);
				scanNested(join(full, "node_modules"));
			}
		}
	};
	scanNested(join(pkgDir, "node_modules"));
	return [...depNames].sort();
}

function collectRuntimePackages(repoRoot) {
	const searchRoots = [join(repoRoot, "packages/backend/node_modules"), join(repoRoot, "node_modules")];
	const resolved = new Map();
	const queue = [...EXTERNAL_ROOT_PACKAGES];

	while (queue.length > 0) {
		const pkgName = queue.shift();
		if (resolved.has(pkgName)) continue;
		const pkgDir = findPackageDir(pkgName, searchRoots);
		if (!pkgDir) {
			if (EXTERNAL_ROOT_PACKAGES.includes(pkgName)) {
				throw new Error(`Required external runtime package not found in node_modules: ${pkgName}`);
			}
			continue;
		}
		resolved.set(pkgName, pkgDir);
		for (const depName of collectPackageDeps(pkgDir)) {
			if (!resolved.has(depName)) {
				const nested = findPackageDir(depName, [join(pkgDir, "node_modules"), ...searchRoots]);
				if (nested) queue.push(depName);
			}
		}
	}
	return resolved;
}

function copyDirClean(srcDir, dstDir, visited = new Set()) {
	const realSrc = realpathSync(srcDir);
	if (visited.has(realSrc)) return;
	const nextVisited = new Set(visited);
	nextVisited.add(realSrc);
	mkdirSync(dstDir, { recursive: true });
	for (const name of readdirSync(srcDir).sort()) {
		if (SKIP_COPY_NAMES.has(name) || name.startsWith("._")) continue;
		const srcPath = join(srcDir, name);
		const dstPath = join(dstDir, name);
		const lst = lstatSync(srcPath);
		if (lst.isSymbolicLink()) {
			let targetStat;
			try {
				targetStat = statSync(srcPath);
			} catch {
				// Skip dangling symlinks inside third-party node_modules.
				continue;
			}
			if (targetStat.isDirectory()) {
				copyDirClean(srcPath, dstPath, nextVisited);
			} else if (targetStat.isFile()) {
				cpSync(srcPath, dstPath, { dereference: true });
			}
			continue;
		}
		if (lst.isDirectory()) {
			copyDirClean(srcPath, dstPath, nextVisited);
		} else if (lst.isFile()) {
			cpSync(srcPath, dstPath);
		}
	}
}

function copyHarnessAgents(repoRoot, outDir) {
	const srcAgentsDir = join(repoRoot, "packages/harness/agents");
	const dstAgentsDir = join(outDir, "harness/agents");
	mkdirSync(dstAgentsDir, { recursive: true });
	const agents = {};
	const files = readdirSync(srcAgentsDir)
		.filter((name) => name.endsWith(".md"))
		.sort();
	if (files.length === 0) {
		throw new Error(`No harness agent markdown files found in ${srcAgentsDir}`);
	}
	for (const name of files) {
		const content = readFileSync(join(srcAgentsDir, name));
		writeFileSync(join(dstAgentsDir, name), content);
		agents[name] = sha256Buffer(content);
	}
	return agents;
}

function copyExtensionPackages(repoRoot, outDir, allowUnstagedExtensions) {
	const stagedDir = join(repoRoot, "packages/desktop/extension-packages/node_modules");
	const dstDir = join(outDir, "extension-packages/node_modules");
	if (!existsSync(stagedDir)) {
		if (!allowUnstagedExtensions) {
			throw new Error(
				`Staged extension packages not found at ${stagedDir}. Run "npm run stage:extension-packages" first (or pass --allow-unstaged-extensions for local smoke builds).`,
			);
		}
		mkdirSync(dstDir, { recursive: true });
		return false;
	}
	copyDirClean(stagedDir, dstDir);
	return true;
}

function runBundledSelfCheck(outDir, entryOutPath, entrySha256) {
	const selfCheckRaw = execFileSync(process.execPath, ["--disable-sigusr1", entryOutPath, "--self-check"], {
		cwd: outDir,
		env: {
			HOME: process.env.HOME ?? outDir,
			USERPROFILE: process.env.USERPROFILE ?? outDir,
			SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
			ComSpec: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
			TMPDIR: process.env.TMPDIR ?? outDir,
			TEMP: process.env.TEMP ?? outDir,
			TMP: process.env.TMP ?? outDir,
			DRONE_NSH_HOST_SHA256: entrySha256,
		},
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
	const selfCheck = JSON.parse(selfCheckRaw);
	if (!selfCheck.ok || selfCheck.mode !== "packaged" || selfCheck.entrySha256 !== entrySha256) {
		throw new Error(`Bundled nsh-host --self-check failed: ${selfCheckRaw}`);
	}
	return selfCheck;
}

async function loadRolldown(repoRoot) {
	const rootReq = createRequire(join(repoRoot, "package.json"));
	let resolved;
	try {
		resolved = rootReq.resolve("rolldown");
	} catch {
		const vitePkgPath = rootReq.resolve("vite/package.json");
		resolved = createRequire(vitePkgPath).resolve("rolldown");
	}
	const mod = await import(pathToFileURL(resolved).href);
	if (typeof mod.rolldown !== "function") {
		throw new Error(`Resolved rolldown module at ${resolved} does not export rolldown()`);
	}
	return mod.rolldown;
}

export async function buildNshHostBundle(options = {}) {
	const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
	const outDir = resolve(options.out || join(repoRoot, ".local/nsh-stage/host"));
	rmSync(outDir, { recursive: true, force: true });
	mkdirSync(outDir, { recursive: true });

	const rolldown = await loadRolldown(repoRoot);
	const entryOutPath = join(outDir, "nsh-host.mjs");
	const bundle = await rolldown({
		input: join(repoRoot, "packages/backend/src/nsh-host/cli.ts"),
		platform: "node",
		external: ROLLDOWN_EXTERNALS,
		logLevel: "silent",
	});
	try {
		await bundle.write({
			file: entryOutPath,
			format: "esm",
			codeSplitting: false,
			sourcemap: false,
			banner: [
				'import { createRequire as __droneCreateRequire } from "node:module";',
				"const require = __droneCreateRequire(import.meta.url);",
			].join("\n"),
		});
	} finally {
		await bundle.close();
	}

	const runtimePackages = collectRuntimePackages(repoRoot);
	const outNodeModules = join(outDir, "node_modules");
	for (const [pkgName, srcPkgDir] of runtimePackages) {
		const dstPkgDir = join(outNodeModules, ...pkgName.split("/"));
		mkdirSync(dirname(dstPkgDir), { recursive: true });
		copyDirClean(srcPkgDir, dstPkgDir);
	}

	const agents = copyHarnessAgents(repoRoot, outDir);
	const extensionsStaged = copyExtensionPackages(repoRoot, outDir, Boolean(options.allowUnstagedExtensions));
	const entrySha256 = sha256Buffer(readFileSync(entryOutPath));
	const manifestPath = join(outDir, "host-manifest.json");
	writeFileSync(
		manifestPath,
		`${JSON.stringify({ schemaVersion: 1, entry: "nsh-host.mjs", entrySha256, agents, builtAt: new Date().toISOString() }, null, 2)}\n`,
		"utf8",
	);
	const selfCheck = runBundledSelfCheck(outDir, entryOutPath, entrySha256);

	return {
		outDir,
		entryPath: entryOutPath,
		manifestPath,
		entrySha256,
		agents,
		extensionsStaged,
		runtimePackageCount: runtimePackages.size,
		selfCheck,
	};
}

async function main() {
	const opts = parseBuildHostArgs(process.argv.slice(2));
	const result = await buildNshHostBundle(opts);
	if (opts.json) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else {
		process.stdout.write(`DRONE_NSH_HOST_SHA256=${result.entrySha256}\n`);
	}
}

if (isMainModule(import.meta.url)) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
