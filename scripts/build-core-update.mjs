#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	sign,
	verify,
} from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { isMainModule } from "./is-main-module.mjs";
import {
	buildOptionalLayersAndDelta,
	collectResourceEntries,
	collectSlotNodeModules,
	isPrunedPdfjsPath,
} from "./lib/core-update-deps.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_MIN_SHELL_VERSION = "0.39.3";
const TAR_BLOCK = 512;
const FORBIDDEN_EXTS = ".node .dylib .so .dll .exe .framework .app .ps1 .bat .cmd .com .msi .pkg .dmg".split(
	" ",
);
const REQUIRED_FILES =
	"main/core.js preload/index.cjs preload/pdf-render.cjs renderer/index.html renderer/pdf-render.html".split(
		" ",
	);
const PI_SUBPATHS =
	"docs examples README.md CHANGELOG.md package.json dist/core/export-html dist/modes/interactive/theme dist/modes/interactive/assets".split(
		" ",
	);
const HARNESS_TOPS = ["agents", "package.json", "skills", "src"];
const SKIP_EXT_DIRS = new Set(["test", "tests", "docs", "examples"]);
const SKIP_EXT_SUFFIXES = [".map", ".d.ts", ".d.mts", ".d.cts"];

const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");
const hasForbiddenExt = (relPath) =>
	relPath.split("/").some((seg) => FORBIDDEN_EXTS.some((ext) => seg.toLowerCase().endsWith(ext)));

export function deriveSeqFromSemver(version) {
	const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
	if (!match) throw new Error(`Invalid semver version: ${version}`);
	const seq = Number(match[1]) * 1_000_000 + Number(match[2]) * 1_000 + Number(match[3]);
	if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error(`Derived seq out of range: ${seq}`);
	return seq;
}

export function computeRepoShellAbi(repoRoot = REPO_ROOT) {
	const req = createRequire(join(repoRoot, "packages/desktop/package.json"));
	const script =
		"process.stdout.write(JSON.stringify({electron:process.versions.electron,modules:process.versions.modules}))";
	const raw = execFileSync(req("electron"), ["-e", script], {
		env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
		encoding: "utf8",
	}).trim();
	const { electron = "0", modules = "0" } = JSON.parse(raw);
	const ssh2Pkg = JSON.parse(readFileSync(req.resolve("ssh2/package.json"), "utf8"));
	const ssh2Ver =
		typeof ssh2Pkg.version === "string" && ssh2Pkg.version.trim() ? ssh2Pkg.version.trim() : "unknown";
	return `electron-${String(electron).split(".")[0] || "0"}-abi-${String(modules)}-ssh2-${ssh2Ver}`;
}

function assertSafeInput(relPath, st) {
	if (st.isSymbolicLink()) throw new Error(`Symlink forbidden in core update input: ${relPath}`);
	if (hasForbiddenExt(relPath)) throw new Error(`Forbidden file extension in core update input: ${relPath}`);
}

function collectFileEntry(entries, relPath, absPath) {
	const st = lstatSync(absPath);
	assertSafeInput(relPath, st);
	if (!st.isFile()) throw new Error(`Non-regular file forbidden in core update input: ${relPath}`);
	if (entries.has(relPath)) throw new Error(`Duplicate archive entry: ${relPath}`);
	entries.set(relPath, readFileSync(absPath));
}

function walkIntoEntries(entries, srcDir, targetPrefix, opts = {}) {
	if (!existsSync(srcDir)) return;
	const rootStat = lstatSync(srcDir);
	if (rootStat.isSymbolicLink()) throw new Error(`Symlink root forbidden: ${srcDir}`);
	if (rootStat.isFile()) return collectFileEntry(entries, targetPrefix, srcDir);
	for (const name of readdirSync(srcDir).sort()) {
		if (name.startsWith("._") || name === ".DS_Store") continue;
		const abs = join(srcDir, name);
		const rel = targetPrefix ? `${targetPrefix}/${name}` : name;
		const st = lstatSync(abs);
		assertSafeInput(rel, st);
		if (opts.skipDir?.(name, st.isDirectory(), rel)) continue;
		if (st.isDirectory()) walkIntoEntries(entries, abs, rel, opts);
		else if (st.isFile()) {
			if (!opts.skipFile?.(name, rel)) collectFileEntry(entries, rel, abs);
		} else throw new Error(`Non-regular file forbidden in core update input: ${rel}`);
	}
}

function createTarHeader(name, size, typeflag, prefix = "") {
	const header = Buffer.alloc(TAR_BLOCK, 0);
	const octalSize = size.toString(8).padStart(11, "0");
	header.write(name, 0, 100, "utf8");
	header.write(`0000644\x000000000\x000000000\x00${octalSize}\x0000000000000\x00`, 100, 48, "ascii");
	header.fill(0x20, 148, 156);
	header.write(typeflag, 156, 1, "ascii");
	header.write("ustar\x0000", 257, 8, "ascii");
	if (prefix) header.write(prefix, 345, 155, "utf8");
	let sum = 0;
	for (let i = 0; i < TAR_BLOCK; i += 1) sum += header[i];
	header.write(`${sum.toString(8).padStart(6, "0")}\x00 `, 148, 8, "ascii");
	return header;
}

function buildPaxPathRecord(relPath) {
	const tail = ` path=${relPath}\n`;
	let len = Buffer.byteLength(tail, "utf8") + String(Buffer.byteLength(tail, "utf8")).length;
	while (Buffer.byteLength(`${len}${tail}`, "utf8") !== len) len = Buffer.byteLength(`${len}${tail}`, "utf8");
	return Buffer.from(`${len}${tail}`, "utf8");
}

function splitUstarPath(relPath) {
	if (Buffer.byteLength(relPath, "utf8") <= 100) return { prefix: "", name: relPath };
	const idx = relPath.indexOf("/", Math.max(0, relPath.length - 101));
	if (idx > 0) {
		const [prefix, name] = [relPath.slice(0, idx), relPath.slice(idx + 1)];
		if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100)
			return { prefix, name };
	}
	return null;
}

const padTar = (buf) =>
	buf.length % TAR_BLOCK === 0
		? buf
		: Buffer.concat([buf, Buffer.alloc(TAR_BLOCK - (buf.length % TAR_BLOCK), 0)]);

function createDeterministicTarGz(entries) {
	const chunks = [];
	for (const relPath of [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
		const data = entries.get(relPath);
		const split = splitUstarPath(relPath);
		if (split) chunks.push(createTarHeader(split.name, data.length, "0", split.prefix));
		else {
			const pax = buildPaxPathRecord(relPath);
			chunks.push(
				createTarHeader("PaxHeader", pax.length, "x"),
				padTar(pax),
				createTarHeader(relPath.slice(-100), data.length, "0"),
			);
		}
		chunks.push(padTar(data));
	}
	chunks.push(Buffer.alloc(TAR_BLOCK * 2, 0));
	return gzipSync(Buffer.concat(chunks), { level: 9 });
}

function resolveSigningKey(opts) {
	if (opts.dryRunEphemeralKey) {
		const pair = generateKeyPairSync("ed25519");
		return {
			privateKey: pair.privateKey,
			publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
			ephemeral: true,
		};
	}
	const raw = opts.privateKeyFile
		? readFileSync(opts.privateKeyFile, "utf8")
		: (opts.privateKeyPem ?? process.env.DRONE_CORE_UPDATE_PRIVATE_KEY ?? "");
	const trimmed = raw.trim();
	if (!trimmed)
		throw new Error(
			"Missing signing key: pass --private-key-file, DRONE_CORE_UPDATE_PRIVATE_KEY, or --dry-run-ephemeral-key",
		);
	const pem = trimmed.includes("BEGIN PRIVATE KEY")
		? trimmed
		: Buffer.from(trimmed, "base64").toString("utf8");
	const privateKey = createPrivateKey(pem);
	return {
		privateKey,
		publicKeyPem: createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString(),
		ephemeral: false,
	};
}

function collectCoreEntries(cfg) {
	const entries = new Map();
	if (existsSync(join(cfg.desktopOutDir, "main/chunks"))) {
		throw new Error("main/chunks must not exist: core.js must be self-contained");
	}
	for (const rel of ["main/core.js", "preload/index.cjs", "preload/pdf-render.cjs"]) {
		collectFileEntry(entries, rel, join(cfg.desktopOutDir, rel));
	}
	if (/from\s*["']\.\/chunks\//.test(entries.get("main/core.js")?.toString("utf8") ?? "")) {
		throw new Error("main/core.js imports shared ./chunks/* and cannot run standalone");
	}
	walkIntoEntries(entries, join(cfg.desktopOutDir, "renderer"), "renderer", {
		skipFile: (n) => n.endsWith(".map"),
	});
	const extPrefix = "extension-packages/node_modules/";
	walkIntoEntries(entries, cfg.extensionPackagesDir, "extension-packages/node_modules", {
		skipDir: (n, isDir, rel) =>
			(isDir && SKIP_EXT_DIRS.has(n)) ||
			n === ".package-lock.json" ||
			isPrunedPdfjsPath(rel.slice(extPrefix.length)),
		skipFile: (n, rel) =>
			n === ".package-lock.json" ||
			SKIP_EXT_SUFFIXES.some((s) => n.endsWith(s)) ||
			isPrunedPdfjsPath(rel.slice(extPrefix.length)),
	});
	for (const top of HARNESS_TOPS) {
		walkIntoEntries(
			entries,
			join(cfg.harnessDir, top),
			`harness-package/node_modules/@gyoungwe/drone-harness/${top}`,
			{ skipFile: (n) => n.endsWith(".map") },
		);
	}
	const shared = join(cfg.repoRoot, "packages/shared");
	const dest = "harness-package/node_modules/@drone/shared";
	collectFileEntry(entries, `${dest}/package.json`, join(shared, "package.json"));
	walkIntoEntries(entries, join(shared, "src/harness-contracts"), `${dest}/src/harness-contracts`);
	for (const entry of ["index", "node"])
		if (!entries.has(`${dest}/src/harness-contracts/${entry}.ts`))
			throw new Error(`Missing harness contract: ${entry}`);
	collectResourceEntries(entries, cfg, { walkIntoEntries, collectFileEntry });
	let piSdkMode = "excluded";
	if (cfg.includePiSdk && existsSync(cfg.piPackageSourceDir)) {
		for (const sub of PI_SUBPATHS) {
			walkIntoEntries(entries, join(cfg.piPackageSourceDir, sub), `pi-package/${sub}`, {
				skipFile: (n) => n.endsWith(".map"),
			});
		}
		piSdkMode = "resources-only";
	}
	let nodeModulesPackageCount = 0;
	if (cfg.includeNodeModules) {
		nodeModulesPackageCount = collectSlotNodeModules(entries, cfg.repoRoot, {
			assertSafeInput,
		}).packageCount;
	}
	for (const reqFile of REQUIRED_FILES) {
		if (!entries.has(reqFile)) throw new Error(`Missing required core update file: ${reqFile}`);
	}
	return { entries, piSdkMode, nodeModulesPackageCount };
}

function resolveBuildConfig(rawOpts) {
	const repoRoot = resolve(rawOpts.repoRoot ?? REPO_ROOT);
	const desktopPkg = JSON.parse(readFileSync(join(repoRoot, "packages/desktop/package.json"), "utf8"));
	const version = rawOpts.version ?? desktopPkg.version;
	const seq = rawOpts.seq ?? deriveSeqFromSemver(version);
	const ttlDays = rawOpts.ttlDays ?? 180;
	if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error(`Invalid seq: ${seq}`);
	if (!Number.isFinite(ttlDays) || ttlDays <= 0) throw new Error(`Invalid ttlDays: ${ttlDays}`);
	const p = (v, fallback) => resolve(v ?? join(repoRoot, fallback));
	const minShell =
		typeof desktopPkg.droneMinShellVersion === "string" ? desktopPkg.droneMinShellVersion.trim() : "";
	return {
		repoRoot,
		version,
		seq,
		ttlDays,
		keyId: rawOpts.keyId ?? "v1",
		minShellVersion: rawOpts.minShellVersion ?? (minShell || DEFAULT_MIN_SHELL_VERSION),
		shellAbi: rawOpts.shellAbi ?? computeRepoShellAbi(repoRoot),
		outDir: p(rawOpts.outDir, "packages/desktop/dist/core-update"),
		desktopOutDir: p(rawOpts.desktopOutDir, "packages/desktop/out"),
		extensionPackagesDir: p(rawOpts.extensionPackagesDir, "packages/desktop/extension-packages/node_modules"),
		harnessDir: p(rawOpts.harnessDir, "packages/harness"),
		piPackageSourceDir: p(rawOpts.piPackageSourceDir, "node_modules/@earendil-works/pi-coding-agent"),
		computeRunnerDir: p(rawOpts.computeRunnerDir, "packages/backend/resources/compute-runner"),
		layaWorkerDir: p(rawOpts.layaWorkerDir, "packages/backend/resources/laya-worker"),
		tokenizersDir: p(rawOpts.tokenizersDir, "node_modules/@huggingface/tokenizers"),
		includePiSdk: rawOpts.includePiSdk ?? true,
		includeNodeModules: rawOpts.includeNodeModules ?? true,
		prevManifestPath: rawOpts.prevManifestPath ? resolve(rawOpts.prevManifestPath) : null,
	};
}

function writeCoreUpdateOutputs(
	cfg,
	{ tarballFilename, tarballBytes, appTarball, deltaTarball, manifestBytes, sigBase64 },
) {
	mkdirSync(cfg.outDir, { recursive: true });
	const [tarballPath, manifestPath, sigPath] = [
		tarballFilename,
		"core-manifest.json",
		"core-manifest.sig",
	].map((name) => join(cfg.outDir, name));
	const appTarballPath = appTarball ? join(cfg.outDir, appTarball.filename) : null;
	const deltaTarballPath = deltaTarball ? join(cfg.outDir, deltaTarball.filename) : null;
	writeFileSync(tarballPath, tarballBytes);
	if (appTarballPath && appTarball) writeFileSync(appTarballPath, appTarball.bytes);
	if (deltaTarballPath && deltaTarball) writeFileSync(deltaTarballPath, deltaTarball.bytes);
	writeFileSync(manifestPath, manifestBytes);
	writeFileSync(sigPath, `${sigBase64}\n`, "utf8");
	return { tarballPath, appTarballPath, deltaTarballPath, manifestPath, sigPath };
}

export function buildCoreUpdate(rawOpts = {}) {
	const cfg = resolveBuildConfig(rawOpts);
	const { entries, piSdkMode, nodeModulesPackageCount } = collectCoreEntries(cfg);
	const tarballBytes = createDeterministicTarGz(entries);
	const tarballFilename = `drone-core-${cfg.version}.tgz`;
	const sortedKeys = [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const files = Object.fromEntries(sortedKeys.map((k) => [k, sha256Hex(entries.get(k))]));
	const { appTarball, layers, deltaTarball, delta } = buildOptionalLayersAndDelta(
		cfg,
		entries,
		files,
		tarballBytes.byteLength,
		{ createTarGz: createDeterministicTarGz, sha256Hex },
	);
	const issuedDate = new Date(rawOpts.nowMs ?? Date.now());
	const expiresDate = new Date(issuedDate.getTime() + cfg.ttlDays * 86_400_000);
	const manifest = {
		schemaVersion: 1,
		version: cfg.version,
		seq: cfg.seq,
		keyId: cfg.keyId,
		issuedAt: issuedDate.toISOString(),
		expiresAt: expiresDate.toISOString(),
		shellAbi: cfg.shellAbi,
		minShellVersion: cfg.minShellVersion,
		asset: { filename: tarballFilename, size: tarballBytes.byteLength, sha256: sha256Hex(tarballBytes) },
		...(layers ? { layers } : {}),
		...(delta ? { delta } : {}),
		files,
	};
	const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	const keyInfo = resolveSigningKey(rawOpts);
	const sigBase64 = sign(null, manifestBytes, keyInfo.privateKey).toString("base64");
	if (!verify(null, manifestBytes, keyInfo.publicKeyPem, Buffer.from(sigBase64, "base64"))) {
		throw new Error("Self-verification of generated Ed25519 signature failed");
	}
	const paths = writeCoreUpdateOutputs(cfg, {
		tarballFilename,
		tarballBytes,
		appTarball,
		deltaTarball,
		manifestBytes,
		sigBase64,
	});
	return {
		...paths,
		tarballBytes: tarballBytes.byteLength,
		appTarballBytes: appTarball?.bytes.byteLength ?? null,
		deltaTarballBytes: deltaTarball?.bytes.byteLength ?? null,
		fileCount: entries.size,
		nodeModulesPackageCount,
		manifest,
		sigBase64,
		publicKeyPem: keyInfo.publicKeyPem,
		ephemeralKey: keyInfo.ephemeral,
		piSdkMode,
	};
}

function parseCliArgs(argv) {
	const opts = {};
	const strFlags = new Map(
		"--out-dir:outDir --version:version --key-id:keyId --shell-abi:shellAbi --min-shell-version:minShellVersion --private-key-file:privateKeyFile --desktop-out-dir:desktopOutDir --extension-packages-dir:extensionPackagesDir --harness-dir:harnessDir --pi-package-dir:piPackageSourceDir --prev-manifest:prevManifestPath"
			.split(" ")
			.map((pair) => pair.split(":")),
	);
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (strFlags.has(arg)) opts[strFlags.get(arg)] = argv[++i];
		else if (arg === "--seq") opts.seq = Number(argv[++i]);
		else if (arg === "--ttl-days") opts.ttlDays = Number(argv[++i]);
		else if (arg === "--include-pi-sdk") opts.includePiSdk = true;
		else if (arg === "--no-include-pi-sdk") opts.includePiSdk = false;
		else if (arg === "--include-node-modules") opts.includeNodeModules = true;
		else if (arg === "--no-include-node-modules") opts.includeNodeModules = false;
		else if (arg === "--dry-run-ephemeral-key") opts.dryRunEphemeralKey = true;
		else throw new Error(`Unknown CLI option: ${arg}`);
	}
	return opts;
}

if (isMainModule(import.meta.url)) {
	const r = buildCoreUpdate(parseCliArgs(process.argv.slice(2)));
	const s = { ok: true, version: r.manifest.version, seq: r.manifest.seq, shellAbi: r.manifest.shellAbi };
	console.log(
		JSON.stringify({
			...s,
			tarballBytes: r.tarballBytes,
			appTarballBytes: r.appTarballBytes,
			deltaTarballBytes: r.deltaTarballBytes,
			fileCount: r.fileCount,
			nodeModulesPackageCount: r.nodeModulesPackageCount,
			piSdkMode: r.piSdkMode,
		}),
	);
}
