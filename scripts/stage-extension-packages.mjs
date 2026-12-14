// Stage the pure Pi extensions the desktop installer ships (packages/desktop/extension-packages).
//
//   node scripts/stage-extension-packages.mjs          fetch the locked Release assets with `gh`, verify, npm ci
//   node scripts/stage-extension-packages.mjs --check  verify the staged tree only (no network)
//
// extensions.lock.json names each package's exact Release tag, asset and SHA-256 plus the source commit
// every tag must point at (a package may pin its own `commit` when it was released later). There is no "newest release" lookup: prereleases are taken by exact tag.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { isMainModule } from "./is-main-module.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const EXTENSION_PACKAGES_DIR = join(root, "packages/desktop/extension-packages");
const ENTRY = /^\.\/dist\/(?:index(?:\.readonly)?|extension)\.mjs$/u;
const LEGACY = ["plugin.manifest.json", "ui"];

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The SHA-256 a Release's SHA256SUMS lists for one asset; exactly one row must name it. */
export function sumFor(sums, asset) {
	const rows = sums
		.split(/\r?\n/u)
		.map((line) => line.trim().split(/\s+\*?/u))
		.filter(([hash, name]) => /^[0-9a-f]{64}$/u.test(hash ?? "") && name === asset);
	if (rows.length !== 1) throw new Error(`SHA256SUMS must list ${asset} exactly once`);
	return rows[0][0];
}

/** Entry filter: only lab-tools ships an additional provider; fastbrain uses status.readonly.mjs. */
export function checkEntries(name, extensions) {
	if (!Array.isArray(extensions) || !extensions.length) throw new Error(`${name} declares no pi.extensions`);
	const isFastbrainReadonly = (entry) =>
		name === "@gyoungwe/pi-fastbrain" && entry === "./dist/status.readonly.mjs";
	const odd = extensions.filter(
		(entry) =>
			!ENTRY.test(entry) &&
			!(name === "@gyoungwe/pi-lab-tools" && entry === "./dist/agy.provider.mjs") &&
			!isFastbrainReadonly(entry),
	);
	if (odd.length) throw new Error(`${name} declares entries outside the allowed set: ${odd.join(", ")}`);
	const hasReadonly =
		extensions.includes("./dist/index.readonly.mjs") || extensions.some(isFastbrainReadonly);
	if (!hasReadonly) throw new Error(`${name} has no read-only entry`);
}

/** Regular files of an npm tarball keyed by their path inside the package (`package/` stripped). */
export function tarballFiles(tgz) {
	const bytes = gunzipSync(tgz);
	const files = new Map();
	let paxPath;
	for (let at = 0; at + 512 <= bytes.length; ) {
		const header = bytes.subarray(at, at + 512);
		if (header.every((byte) => byte === 0)) break;
		const field = (start, length) =>
			header
				.subarray(start, start + length)
				.toString("utf8")
				.replace(/\0.*$/su, "");
		const size = Number.parseInt(field(124, 12).trim() || "0", 8);
		const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
		const body = bytes.subarray(at + 512, at + 512 + size);
		at += 512 + Math.ceil(size / 512) * 512;
		if (type === "x") {
			paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/u.exec(body.toString("utf8"))?.[1];
			continue;
		}
		const prefix = field(345, 155);
		const name = paxPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
		paxPath = undefined;
		if (type === "0") files.set(name.replace(/^[^/]+\//u, ""), Buffer.from(body));
	}
	return files;
}

function packageFiles(dir, base = dir, found = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!(dir === base && entry.name === "node_modules")) packageFiles(path, base, found);
		} else found.push(relative(base, path).split(sep).join("/"));
	}
	return found;
}

/** A staged package must hold exactly its locked tarball's files, byte for byte (no stale install). */
function checkInstalledFiles(name, pkgRoot, tarball) {
	const files = tarballFiles(readFileSync(tarball));
	for (const [rel, data] of files) {
		const path = join(pkgRoot, rel);
		if (!existsSync(path) || !readFileSync(path).equals(data))
			throw new Error(
				`${name} differs from its locked tarball: ${rel}. Run: npm run stage:extension-packages`,
			);
	}
	const extra = packageFiles(pkgRoot).filter((rel) => !files.has(rel));
	if (extra.length) throw new Error(`${name} has files outside its locked tarball: ${extra.join(", ")}`);
}

function findSymlinks(dir, base, found = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isSymbolicLink()) found.push(relative(base, path));
		else if (entry.isDirectory()) findSymlinks(path, base, found);
	}
	return found;
}

/** Throws when the staged tree is missing, stale or not shippable. Returns the staged versions. */
export function verifyStaged(dir = EXTENSION_PACKAGES_DIR) {
	const lock = readJson(join(dir, "extensions.lock.json"));
	const manifest = readJson(join(dir, "package.json"));
	const modules = join(dir, "node_modules");
	const versions = {};
	for (const [name, pin] of Object.entries(lock.packages)) {
		if (manifest.dependencies?.[name] !== `file:tarballs/${pin.asset}`)
			throw new Error(`package.json must install ${name} from tarballs/${pin.asset}`);
		const tarball = join(dir, "tarballs", pin.asset);
		if (!existsSync(tarball) || sha256(readFileSync(tarball)) !== pin.sha256)
			throw new Error(
				`${pin.asset} is missing or differs from the locked SHA-256. Run: npm run stage:extension-packages`,
			);
		const pkgRoot = join(modules, name);
		if (!existsSync(join(pkgRoot, "package.json"))) throw new Error(`${name} is not staged in ${modules}`);
		const staged = readJson(join(pkgRoot, "package.json"));
		if (staged.version !== pin.version)
			throw new Error(`${name} is ${staged.version}, locked ${pin.version}`);
		checkEntries(name, staged.pi?.extensions);
		for (const entry of staged.pi.extensions)
			if (!existsSync(join(pkgRoot, entry))) throw new Error(`${name} entry missing: ${entry}`);
		for (const legacy of LEGACY)
			if (existsSync(join(pkgRoot, legacy))) throw new Error(`${name} ships retired ${legacy}`);
		checkInstalledFiles(name, pkgRoot, tarball);
		versions[name] = staged.version;
	}
	const links = findSymlinks(modules, modules);
	if (links.length) throw new Error(`Bundled extensions must not contain symlinks: ${links.join(", ")}`);
	return versions;
}

const gh = (args) => execFileSync("gh", args, { encoding: "utf8" });

/** Download one locked asset by exact tag and check tag commit, SHA256SUMS and the locked hash. */
function fetchAsset(lock, pin, dir) {
	const ref = JSON.parse(gh(["api", `repos/${lock.repo}/git/ref/tags/${pin.tag}`]));
	const commit =
		ref.object.type === "tag"
			? JSON.parse(gh(["api", `repos/${lock.repo}/git/tags/${ref.object.sha}`])).object.sha
			: ref.object.sha;
	const locked = pin.commit ?? lock.commit;
	if (commit !== locked) throw new Error(`${pin.tag} points at ${commit}, locked ${locked}`);
	const scratch = join(dir, "tarballs", `.${pin.tag}`);
	rmSync(scratch, { recursive: true, force: true });
	gh(["release", "download", pin.tag, "-R", lock.repo, "-D", scratch, "-p", pin.asset, "-p", "SHA256SUMS"]);
	const actual = sha256(readFileSync(join(scratch, pin.asset)));
	if (
		actual !== pin.sha256 ||
		sumFor(readFileSync(join(scratch, "SHA256SUMS"), "utf8"), pin.asset) !== actual
	)
		throw new Error(`${pin.asset} does not match the locked SHA-256 and its Release SHA256SUMS`);
	writeFileSync(join(dir, "tarballs", pin.asset), readFileSync(join(scratch, pin.asset)));
	rmSync(scratch, { recursive: true, force: true });
}

export const STAGE_NPM_CI_ARGS = [
	"ci",
	"--omit=dev",
	"--omit=optional",
	"--ignore-scripts",
	"--legacy-peer-deps",
	"--no-audit",
	"--no-fund",
];

export function stage(dir = EXTENSION_PACKAGES_DIR) {
	const lock = readJson(join(dir, "extensions.lock.json"));
	mkdirSync(join(dir, "tarballs"), { recursive: true });
	for (const pin of Object.values(lock.packages)) fetchAsset(lock, pin, dir);
	rmSync(join(dir, "node_modules"), { recursive: true, force: true });
	const windows = process.platform === "win32";
	execFileSync(windows ? "npm.cmd" : "npm", STAGE_NPM_CI_ARGS, {
		cwd: dir,
		stdio: "inherit",
		shell: windows,
	});
	// npm's bin shims are symlinks and nothing in the app runs them.
	rmSync(join(dir, "node_modules", ".bin"), { recursive: true, force: true });
	return verifyStaged(dir);
}

if (isMainModule(import.meta.url)) {
	const versions = process.argv.includes("--check") ? verifyStaged() : stage();
	console.log(
		`[stage-extension-packages] ${Object.entries(versions)
			.map(([name, version]) => `${name}@${version}`)
			.join(", ")}`,
	);
}
