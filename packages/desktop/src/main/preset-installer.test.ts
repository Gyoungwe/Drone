// @vitest-environment node
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { bundledPresetDir, installBundledPresetOnFirstRun, type PresetPackage } from "./preset-installer";

type Entry = { path: string; body?: string; type?: string; link?: string };
const temp = { root: "", presetDir: "", userDataDir: "", agentDir: "" };

beforeEach(async () => {
	temp.root = await mkdtemp(join(tmpdir(), "drone-preset-"));
	temp.presetDir = join(temp.root, "bundled-preset");
	temp.userDataDir = join(temp.root, "user data");
	temp.agentDir = join(temp.root, "agent");
	await Promise.all([temp.presetDir, temp.userDataDir].map((path) => mkdir(path, { recursive: true })));
});
afterEach(async () => {
	await rm(temp.root, { recursive: true, force: true });
});

function tarball(entries: readonly Entry[]): Buffer {
	const blocks: Buffer[] = [];
	for (const { path, body = "", type = "0", link = "" } of entries) {
		const data = Buffer.from(body);
		const header = Buffer.alloc(512);
		header.write(path, 0, 100, "utf8");
		header.write("0000644\0", 100, 8, "ascii");
		header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
		header.write(type, 156, 1, "ascii");
		header.write(link, 157, 100, "utf8");
		header.fill(32, 148, 156);
		const checksum = header.reduce((sum, byte) => sum + byte, 0);
		header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
	}
	return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

function pkg(prefix: string, json: Record<string, unknown>, extra: Entry[] = []): Entry[] {
	return [
		{ path: `${prefix}package.json`, body: JSON.stringify(json) },
		{ path: `${prefix}index.mjs`, body: "export default () => {};\n" },
		...extra,
	];
}

const suite = { name: "@fixture/suite", version: "1.0.0", bundleDependencies: ["beta"] };
const suiteEntries = [
	{ path: "package/", type: "5" },
	...pkg("package/", suite),
	...pkg("package/node_modules/@fixture/alpha/", { name: "@fixture/alpha", version: "0.2.0" }, [
		{ path: "package/node_modules/@fixture/alpha/plugin.manifest.json", body: "{}" },
	]),
	...pkg("package/node_modules/beta/", { name: "beta", version: "0.3.0" }),
	...pkg("package/node_modules/helper/", { name: "helper", version: "0.4.0" }),
];

async function stage(
	entries: readonly Entry[] = suiteEntries,
	overrides: Partial<PresetPackage> = {},
	presetVersion = "1.0.0",
) {
	const bytes = tarball(entries);
	const archive = overrides.archive ?? "suite-1.0.0.tgz";
	await writeFile(join(temp.presetDir, archive), bytes);
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const packages = [{ name: suite.name, version: suite.version, archive, sha256, ...overrides }];
	const preset = { version: 1, presetId: "starter", presetVersion, packages };
	await writeFile(join(temp.presetDir, "preset.json"), JSON.stringify(preset));
}

const install = () =>
	installBundledPresetOnFirstRun({
		presetDir: temp.presetDir,
		userDataDir: temp.userDataDir,
		agentDir: temp.agentDir,
		now: () => new Date("2026-11-29T00:00:00.000Z"),
	});
const readJson = async (...parts: string[]) => JSON.parse(await readFile(join(...parts), "utf8"));
const modules = (...name: string[]) => join(temp.agentDir, "npm", "node_modules", ...name);
const markerPath = () => join(temp.userDataDir, "preset-install.json");

async function expectUntouched() {
	await expect(access(join(temp.agentDir, "npm"))).rejects.toMatchObject({ code: "ENOENT" });
	await expect(access(join(temp.agentDir, "settings.json"))).rejects.toMatchObject({ code: "ENOENT" });
	await expect(access(markerPath())).rejects.toMatchObject({ code: "ENOENT" });
}

it("uses the packaged resource and only an explicit directory in development", () => {
	expect(bundledPresetDir(true, "/app/Resources", {})).toBe(join("/app/Resources", "bundled-preset"));
	expect(bundledPresetDir(false, "/app/Resources", {})).toBeUndefined();
	expect(bundledPresetDir(false, "/app/Resources", { DRONE_BUNDLED_PRESET_DIR: "/dev/preset" })).toBe(
		"/dev/preset",
	);
});

it("is a silent no-op without a preset directory or preset.json", async () => {
	const options = { userDataDir: temp.userDataDir, agentDir: temp.agentDir };
	await expect(installBundledPresetOnFirstRun(options)).resolves.toEqual({ status: "absent" });
	await expect(install()).resolves.toEqual({ status: "absent" });
	await expectUntouched();
});

it("installs the preset, promotes bundled plugins and registers each package", async () => {
	await mkdir(temp.agentDir, { recursive: true });
	await writeFile(join(temp.agentDir, "settings.json"), JSON.stringify({ packages: ["npm:other"] }));
	await stage();
	await expect(install()).resolves.toEqual({
		status: "installed",
		presetId: "starter",
		installed: ["@fixture/suite", "@fixture/alpha", "beta"],
		skipped: [],
	});
	await expect(readJson(modules("@fixture", "suite", "package.json"))).resolves.toMatchObject(suite);
	await expect(readJson(modules("@fixture", "alpha", "package.json"))).resolves.toMatchObject({
		version: "0.2.0",
	});
	await expect(access(modules("@fixture", "alpha", "plugin.manifest.json"))).resolves.toBeUndefined();
	await expect(access(modules("beta", "index.mjs"))).resolves.toBeUndefined();
	await expect(access(modules("helper"))).rejects.toMatchObject({ code: "ENOENT" });
	await expect(access(modules("@fixture", "suite", "node_modules", "helper"))).resolves.toBeUndefined();
	expect((await readdir(modules())).filter((name) => name.startsWith("."))).toEqual([]);
	await expect(readJson(temp.agentDir, "settings.json")).resolves.toEqual({
		packages: ["npm:other", "npm:@fixture/suite", "npm:@fixture/alpha", "npm:beta"],
	});
	await expect(readJson(temp.agentDir, "npm", "package.json")).resolves.toEqual({
		name: "pi-extensions",
		private: true,
		dependencies: { "@fixture/suite": "1.0.0", "@fixture/alpha": "0.2.0", beta: "0.3.0" },
	});
	await expect(readJson(markerPath())).resolves.toEqual({
		version: 1,
		presets: {
			starter: {
				version: "1.0.0",
				installedAt: "2026-11-29T00:00:00.000Z",
				packages: ["@fixture/suite", "@fixture/alpha", "beta"],
			},
		},
	});
});

it("never reinstalls a recorded preset after an uninstall or an upgraded presetVersion", async () => {
	await stage();
	await install();
	await rm(modules(), { recursive: true });
	await writeFile(join(temp.agentDir, "settings.json"), JSON.stringify({ packages: [] }));
	const marker = await readFile(markerPath(), "utf8");
	await expect(install()).resolves.toEqual({ status: "recorded", presetId: "starter" });
	await stage(suiteEntries, {}, "2.0.0");
	await expect(install()).resolves.toEqual({ status: "recorded", presetId: "starter" });
	await expect(access(modules())).rejects.toMatchObject({ code: "ENOENT" });
	await expect(readJson(temp.agentDir, "settings.json")).resolves.toEqual({ packages: [] });
	expect(await readFile(markerPath(), "utf8")).toBe(marker);
});

it("fails closed on a SHA-256 mismatch without touching the user directory", async () => {
	await stage(suiteEntries, { sha256: "0".repeat(64) });
	await expect(install()).rejects.toThrow("SHA-256 did not match");
	await expectUntouched();
});

it("rejects traversal, absolute paths, links and identity mismatches before writing", async () => {
	const cases: Entry[][] = [
		[...suiteEntries, { path: "package/../escape.txt", body: "x" }],
		[...suiteEntries, { path: "/tmp/escape.txt", body: "x" }],
		[...suiteEntries, { path: "package/link", type: "2", link: "/etc/passwd" }],
		[...suiteEntries, { path: "package/hard", type: "1", link: "package/package.json" }],
		pkg("package/", { ...suite, version: "9.9.9" }),
	];
	for (const entries of cases) {
		await stage(entries);
		await expect(install()).rejects.toThrow("Bundled preset rejected");
		await expectUntouched();
	}
});

it("refuses archive names that leave the preset directory and symlinked archives", async () => {
	await stage(suiteEntries, { archive: "../suite.tgz" });
	await expect(install()).rejects.toThrow("archive must be a plain .tgz file name");
	await stage(suiteEntries, { archive: "real.tgz" });
	await symlink(join(temp.presetDir, "real.tgz"), join(temp.presetDir, "linked.tgz"));
	const preset = await readJson(temp.presetDir, "preset.json");
	preset.packages[0].archive = "linked.tgz";
	await writeFile(join(temp.presetDir, "preset.json"), JSON.stringify(preset));
	await expect(install()).rejects.toMatchObject({ code: "ELOOP" });
	await expectUntouched();
});

it("keeps a package the user already installed under the same name", async () => {
	await mkdir(modules("@fixture", "alpha"), { recursive: true });
	const mine = JSON.stringify({ name: "@fixture/alpha", version: "7.0.0" });
	await writeFile(modules("@fixture", "alpha", "package.json"), mine);
	await stage();
	await expect(install()).resolves.toMatchObject({
		installed: ["@fixture/suite", "beta"],
		skipped: ["@fixture/alpha"],
	});
	expect(await readFile(modules("@fixture", "alpha", "package.json"), "utf8")).toBe(mine);
	await expect(access(modules("@fixture", "alpha", "plugin.manifest.json"))).rejects.toMatchObject({
		code: "ENOENT",
	});
	await expect(readJson(temp.agentDir, "settings.json")).resolves.toEqual({
		packages: ["npm:@fixture/suite", "npm:beta"],
	});
});

it("leaves the user's configuration untouched when every package is already installed", async () => {
	await mkdir(modules("@fixture", "suite"), { recursive: true });
	await mkdir(modules("@fixture", "alpha"), { recursive: true });
	await mkdir(modules("beta"), { recursive: true });
	await stage();
	await expect(install()).resolves.toMatchObject({
		installed: [],
		skipped: ["@fixture/suite", "@fixture/alpha", "beta"],
	});
	await expect(access(join(temp.agentDir, "settings.json"))).rejects.toMatchObject({ code: "ENOENT" });
	await expect(access(join(temp.agentDir, "npm", "package.json"))).rejects.toMatchObject({ code: "ENOENT" });
	await expect(readJson(markerPath())).resolves.toMatchObject({ presets: { starter: { packages: [] } } });
});

it("does not reinstall over a corrupt marker", async () => {
	await stage();
	await writeFile(markerPath(), "{");
	await expect(install()).rejects.toThrow();
	await expect(access(join(temp.agentDir, "npm"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("rolls back placed packages without mutating npm/package.json when settings.json is corrupt", async () => {
	await mkdir(temp.agentDir, { recursive: true });
	await writeFile(join(temp.agentDir, "settings.json"), "{");
	await stage();
	await expect(install()).rejects.toThrow();
	await expect(access(modules("@fixture", "suite"))).rejects.toMatchObject({ code: "ENOENT" });
	await expect(access(join(temp.agentDir, "npm", "package.json"))).rejects.toMatchObject({ code: "ENOENT" });
	await expect(access(markerPath())).rejects.toMatchObject({ code: "ENOENT" });
});
