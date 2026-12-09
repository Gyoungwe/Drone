import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const SHELL_ONLY_PACKAGES = new Set(["ssh2", "cpu-features", "electron"]);
export const INLINED_WORKSPACE_PACKAGES = new Set(
	"@drone/backend @drone/shared @drone/compute @gyoungwe/drone-harness".split(" "),
);
export const INLINED_DESKTOP_LEAF_PACKAGES = new Set(["@block65/webcrypto-web-push", "ws"]);
const SKIP_DEP_DIRS = new Set("test tests docs examples .bin .github .vscode dist-types".split(" "));
const SKIP_DEP_SUFFIXES = [".map", ".d.ts", ".d.mts", ".d.cts"];
const STRIPPED_SUBPATH_PREFIXES = [
	"node_modules/@earendil-works/pi-tui/native",
	"node_modules/quickjs-wasi/extensions",
];
const PRUNED_PDFJS_PREFIXES = "build web types image_decoders legacy/web legacy/image_decoders".split(" ");
const PRUNED_PDFJS_FILES = new Set(["webpack.mjs", "legacy/webpack.mjs"]);

/**
 * Shared pruning rule for `pdfjs-dist` under `extension-packages/node_modules`.
 * `@gyoungwe/pi-research` imports only `pdfjs-dist/legacy/build/pdf.mjs` and
 * `pdfjs-dist/legacy/build/pdf.worker.mjs`, plus optional runtime assets (`cmaps/`,
 * `standard_fonts/`, `wasm/`, `iccs/`, `package.json`, `LICENSE`).
 */
export function isPrunedPdfjsPath(relPathInExtNodeModules) {
	if (!relPathInExtNodeModules.startsWith("pdfjs-dist/")) return false;
	const sub = relPathInExtNodeModules.slice("pdfjs-dist/".length);
	if (PRUNED_PDFJS_FILES.has(sub)) return true;
	if (PRUNED_PDFJS_PREFIXES.some((p) => sub === p || sub.startsWith(`${p}/`))) return true;
	if (sub.startsWith("legacy/build/")) {
		const base = sub.slice("legacy/build/".length);
		return (
			base.endsWith(".min.mjs") ||
			base.endsWith(".map") ||
			base.endsWith(".d.mts") ||
			base.endsWith(".d.ts") ||
			base.startsWith("pdf.renderer") ||
			base.startsWith("pdf.sandbox")
		);
	}
	return false;
}

function resolveInLock(packages, fromKey, depName) {
	let cur = fromKey;
	while (true) {
		const candidate = cur ? `${cur}/node_modules/${depName}` : `node_modules/${depName}`;
		if (packages[candidate]) return candidate;
		if (!cur) return null;
		const idx = cur.lastIndexOf("/node_modules/");
		cur = idx >= 0 ? cur.slice(0, idx) : "";
	}
}

/**
 * Computes the deterministic production dependency closure for `packages/desktop`
 * from `package-lock.json`, excluding shell-only native packages and inlined workspace packages.
 */
export function resolveDesktopProdPackageKeys(repoRoot, rootKey = "packages/desktop") {
	const lockPath = join(repoRoot, "package-lock.json");
	if (!existsSync(lockPath)) {
		throw new Error(`Missing package-lock.json for dependency layer resolution: ${lockPath}`);
	}
	const lock = JSON.parse(readFileSync(lockPath, "utf8"));
	const packages = lock.packages ?? {};
	if (!packages[rootKey]) {
		throw new Error(`Workspace entry "${rootKey}" not found in package-lock.json`);
	}
	const visited = new Set();
	const collected = new Set();
	const queue = [rootKey];
	while (queue.length > 0) {
		const key = queue.shift();
		if (visited.has(key)) continue;
		visited.add(key);
		const meta = packages[key];
		if (!meta) continue;
		const deps = { ...(meta.dependencies ?? {}), ...(meta.optionalDependencies ?? {}) };
		for (const depName of Object.keys(deps).sort()) {
			if (SHELL_ONLY_PACKAGES.has(depName)) continue;
			if (key === rootKey && INLINED_DESKTOP_LEAF_PACKAGES.has(depName)) continue;
			const resolved = resolveInLock(packages, key, depName);
			if (!resolved) {
				if (!(meta.optionalDependencies && depName in meta.optionalDependencies)) {
					throw new Error(`Unresolved production dependency "${depName}" from "${key}"`);
				}
				continue;
			}
			const targetMeta = packages[resolved];
			if (targetMeta?.link && targetMeta.resolved) {
				queue.push(targetMeta.resolved);
				continue;
			}
			if (INLINED_WORKSPACE_PACKAGES.has(depName)) continue;
			if (!collected.has(resolved)) {
				collected.add(resolved);
				queue.push(resolved);
			}
		}
	}
	return [...collected].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function shouldSkipUnusedPackageSrc(pkgDir) {
	const pkgJsonPath = join(pkgDir, "package.json");
	if (!existsSync(pkgJsonPath)) return false;
	try {
		const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
		if (pkg.pi) return false;
		if (!pkg.main && !pkg.module && !pkg.exports) return false;
		const entryStr = JSON.stringify({
			main: pkg.main,
			module: pkg.module,
			exports: pkg.exports,
			bin: pkg.bin,
		});
		return !entryStr.includes("src");
	} catch {
		return false;
	}
}

function isStrippedSubpath(relPath) {
	return STRIPPED_SUBPATH_PREFIXES.some((prefix) => relPath === prefix || relPath.startsWith(`${prefix}/`));
}

function walkPackageDir(entries, absDir, relDir, isRoot, skipRootSrc, assertSafeInput) {
	for (const name of readdirSync(absDir).sort()) {
		if (name === "node_modules" || name === ".DS_Store" || name.startsWith("._")) continue;
		const abs = join(absDir, name);
		const rel = `${relDir}/${name}`;
		if (isStrippedSubpath(rel)) continue;
		const st = lstatSync(abs);
		if (st.isDirectory()) {
			if (SKIP_DEP_DIRS.has(name)) continue;
			if (isRoot && name === "src" && skipRootSrc) continue;
			assertSafeInput(rel, st);
			walkPackageDir(entries, abs, rel, false, false, assertSafeInput);
		} else if (st.isFile()) {
			if (SKIP_DEP_SUFFIXES.some((s) => name.endsWith(s))) continue;
			assertSafeInput(rel, st);
			if (entries.has(rel)) throw new Error(`Duplicate archive entry: ${rel}`);
			entries.set(rel, readFileSync(abs));
		} else if (st.isSymbolicLink()) {
			throw new Error(`Symlink forbidden in core update dependency layer: ${rel}`);
		} else {
			throw new Error(`Non-regular file forbidden in core update dependency layer: ${rel}`);
		}
	}
}

/**
 * Collects the closed production `node_modules/` dependency layer into `entries`
 * and verifies that every bundled package's `dependencies` resolve inside the slot.
 */
export function collectSlotNodeModules(entries, repoRoot, { assertSafeInput, rootKey = "packages/desktop" }) {
	const packageKeys = resolveDesktopProdPackageKeys(repoRoot, rootKey);
	for (const pkgKey of packageKeys) {
		const absDir = join(repoRoot, pkgKey);
		if (!existsSync(absDir)) {
			throw new Error(`Missing production dependency directory: ${pkgKey}`);
		}
		const st = lstatSync(absDir);
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new Error(`Production dependency is not a regular directory: ${pkgKey}`);
		}
		const skipRootSrc = shouldSkipUnusedPackageSrc(absDir);
		walkPackageDir(entries, absDir, pkgKey, true, skipRootSrc, assertSafeInput);
	}
	verifySlotDependencyClosure(entries);
	return { packageCount: packageKeys.length, packageKeys };
}

function resolveInPackageSet(pkgSet, fromPkgKey, depName) {
	let cur = fromPkgKey;
	while (true) {
		const candidate = cur ? `${cur}/node_modules/${depName}` : `node_modules/${depName}`;
		if (pkgSet.has(candidate)) return candidate;
		if (!cur) return null;
		const idx = cur.lastIndexOf("/node_modules/");
		cur = idx >= 0 ? cur.slice(0, idx) : "";
	}
}

/**
 * Build-time closure verification: ensures every package inside `slot/node_modules`
 * has 100% of its non-optional `dependencies` satisfied inside `slot/node_modules`
 * (excluding shell-only native packages and inlined workspace packages).
 */
export function verifySlotDependencyClosure(entries) {
	const pkgKeys = new Set();
	const pkgJsonByKey = new Map();
	for (const [relPath, buf] of entries) {
		if (!relPath.startsWith("node_modules/") || !relPath.endsWith("/package.json")) continue;
		const pkgKey = relPath.slice(0, -"/package.json".length);
		// Only treat real package roots (`node_modules/<pkg>` or `.../node_modules/<pkg>`),
		// not helper subpath package.json files like `node_modules/foo/dist/package.json`.
		const tail = pkgKey.slice(pkgKey.lastIndexOf("node_modules/") + "node_modules/".length);
		const segments = tail.split("/");
		const isPkgRoot =
			(segments[0]?.startsWith("@") && segments.length === 2) ||
			(!segments[0]?.startsWith("@") && segments.length === 1);
		if (!isPkgRoot) continue;
		pkgKeys.add(pkgKey);
		pkgJsonByKey.set(pkgKey, JSON.parse(buf.toString("utf8")));
	}

	const missing = [];
	for (const [pkgKey, pkg] of pkgJsonByKey) {
		const optional = new Set(Object.keys(pkg.optionalDependencies ?? {}));
		for (const depName of Object.keys(pkg.dependencies ?? {})) {
			if (
				SHELL_ONLY_PACKAGES.has(depName) ||
				INLINED_WORKSPACE_PACKAGES.has(depName) ||
				optional.has(depName)
			) {
				continue;
			}
			if (!resolveInPackageSet(pkgKeys, pkgKey, depName)) {
				missing.push(`${pkgKey} -> ${depName}`);
			}
		}
	}
	if (missing.length > 0) {
		throw new Error(
			`Slot node_modules closure incomplete (${missing.length} missing): ${missing.slice(0, 10).join(", ")}`,
		);
	}
	return { verifiedPackageCount: pkgKeys.size };
}

/** Computes a deterministic SHA-256 over all sorted `node_modules/*` entries in `files`. */
export function computeDepsSha256(files) {
	const hash = createHash("sha256");
	const depKeys = Object.keys(files)
		.filter((k) => k.startsWith("node_modules/"))
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	for (const relPath of depKeys) {
		hash.update(`${relPath}:${files[relPath]}\n`, "utf8");
	}
	return hash.digest("hex");
}

const SAFE_VERSION_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Computes the subset of `entries` that are new or changed compared to `prevManifest.files`.
 * Returns null if `prevManifest` is invalid, not strictly older, or has an incompatible `shellAbi`.
 */
export function computeDeltaEntries(entries, files, prevManifest, currentMeta = null) {
	if (!prevManifest || typeof prevManifest !== "object") return null;
	const prevFiles = prevManifest.files;
	if (!prevFiles || typeof prevFiles !== "object" || Array.isArray(prevFiles)) return null;
	if (
		typeof prevManifest.version !== "string" ||
		!SAFE_VERSION_RE.test(prevManifest.version) ||
		typeof prevManifest.seq !== "number" ||
		!Number.isSafeInteger(prevManifest.seq) ||
		prevManifest.seq <= 0 ||
		typeof prevManifest.asset?.sha256 !== "string"
	) {
		return null;
	}
	if (currentMeta) {
		if (prevManifest.seq >= currentMeta.seq || prevManifest.version === currentMeta.version) return null;
		if (typeof prevManifest.shellAbi === "string" && prevManifest.shellAbi !== currentMeta.shellAbi) {
			return null;
		}
	}
	const deltaEntries = new Map();
	for (const [relPath, buf] of entries) {
		if (prevFiles[relPath] !== files[relPath]) {
			deltaEntries.set(relPath, buf);
		}
	}
	return {
		deltaEntries,
		fromVersion: prevManifest.version,
		fromSeq: prevManifest.seq,
		fromAssetSha256: prevManifest.asset.sha256,
	};
}

const TOKENIZER_FILES = ["package.json", "LICENSE", "dist/tokenizers.cjs", "dist/tokenizers.mjs"];

/** Collects `compute-runner/` and `laya-worker/` (with pure-JS tokenizers) into `entries`. */
export function collectResourceEntries(entries, cfg, { walkIntoEntries, collectFileEntry }) {
	walkIntoEntries(entries, cfg.computeRunnerDir, "compute-runner", {
		skipDir: (n, isDir) => isDir && n === "__pycache__",
		skipFile: (n) => n.endsWith(".pyc"),
	});
	walkIntoEntries(entries, cfg.layaWorkerDir, "laya-worker");
	if (existsSync(cfg.layaWorkerDir) && existsSync(cfg.tokenizersDir)) {
		for (const rel of TOKENIZER_FILES) {
			const src = join(cfg.tokenizersDir, rel);
			if (existsSync(src)) {
				collectFileEntry(entries, `laya-worker/node_modules/@huggingface/tokenizers/${rel}`, src);
			}
		}
	}
}

function readPrevManifestSafe(prevManifestPath) {
	if (!prevManifestPath || !existsSync(prevManifestPath)) return null;
	try {
		return JSON.parse(readFileSync(prevManifestPath, "utf8"));
	} catch {
		return null;
	}
}

/** Builds optional `layers` (`drone-core-app-*.tgz`) and `delta` (`drone-core-delta-*.tgz`) assets. */
export function buildOptionalLayersAndDelta(cfg, entries, files, fullSize, { createTarGz, sha256Hex }) {
	const hasDeps = [...entries.keys()].some((k) => k.startsWith("node_modules/"));
	let appTarball = null;
	let layers;
	if (hasDeps) {
		const appEntries = new Map([...entries].filter(([k]) => !k.startsWith("node_modules/")));
		const bytes = createTarGz(appEntries);
		const filename = `drone-core-app-${cfg.version}.tgz`;
		appTarball = { filename, bytes };
		layers = {
			app: { filename, size: bytes.byteLength, sha256: sha256Hex(bytes) },
			depsSha256: computeDepsSha256(files),
		};
	}
	let deltaTarball = null;
	let delta;
	const prev = readPrevManifestSafe(cfg.prevManifestPath);
	const info = computeDeltaEntries(entries, files, prev, cfg);
	if (info) {
		const bytes = createTarGz(info.deltaEntries);
		const maxAllowed = appTarball ? Math.min(fullSize, appTarball.bytes.byteLength) : fullSize;
		if (bytes.byteLength < maxAllowed) {
			const filename = `drone-core-delta-${info.fromVersion}-to-${cfg.version}.tgz`;
			deltaTarball = { filename, bytes };
			delta = {
				fromVersion: info.fromVersion,
				fromSeq: info.fromSeq,
				fromAssetSha256: info.fromAssetSha256,
				filename,
				size: bytes.byteLength,
				sha256: sha256Hex(bytes),
			};
		}
	}
	return { appTarball, layers, deltaTarball, delta };
}
