import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PackageService } from "../services/packages";
import { SessionRegistry } from "../session/registry";
import { withDefaultPackageDeps } from "./defaults";
import { fetchGitSnapshot, validateGitRef, validateGitUrl } from "./source-tree";

const roots: string[] = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-plugin-source-")));
	roots.push(root);
	const agentDir = join(root, "agent");
	await mkdir(agentDir);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	const admin = new PackageService(
		withDefaultPackageDeps({ registry: new SessionRegistry(), defaultCwd: root }),
	);
	return { root, agentDir, admin };
}

async function writePackage(directory: string, name: string, body = "export default () => {};\n") {
	await mkdir(join(directory, "extensions"), { recursive: true });
	await writeFile(join(directory, "package.json"), JSON.stringify({ name, version: "1.2.3" }));
	await writeFile(join(directory, "extensions", "index.ts"), body);
}

const settings = async (agentDir: string) =>
	JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as { packages?: unknown[] };

describe("git / local Pi plugin sources", () => {
	it("previews, installs a staged copy with its integrity record, and removes it", async () => {
		const { root, agentDir, admin } = await setup();
		const source = join(root, "my-plugin");
		await writePackage(source, "my-plugin");
		const preview = await admin.previewPluginSource({ kind: "local", path: source });
		expect(preview).toMatchObject({
			packageName: "my-plugin",
			version: "1.2.3",
			kind: "local",
			extensions: ["extensions/"],
			files: 2,
			conflict: null,
		});
		expect(preview.integrity).toBe(preview.contentSha256);
		expect(existsSync(join(agentDir, "drone-sources"))).toBe(false);

		const { receipt, record } = await admin.installPluginSource(
			{ kind: "local", path: source },
			preview.integrity,
		);
		expect(receipt).toMatchObject({ status: "succeeded", packageName: "my-plugin", version: "1.2.3" });
		expect(record?.installPath.startsWith(join(agentDir, "drone-sources"))).toBe(true);
		expect(record?.contentSha256).toBe(preview.contentSha256);
		await writeFile(join(source, "extensions", "index.ts"), "changed after install\n");
		expect(await readFile(join(record?.installPath ?? "", "extensions", "index.ts"), "utf8")).not.toContain(
			"changed",
		);
		expect(await admin.listPluginSources()).toEqual([record]);
		const [configured] = await admin.listConfiguredPackages();
		expect(configured?.source).not.toBe(source);

		const again = await admin.previewPluginSource({ kind: "local", path: source });
		expect(again.conflict).toMatchObject({ scope: "user" });

		const removed = await admin.removePackage(configured?.source ?? "", "user");
		expect(removed.status).toBe("succeeded");
		expect((await settings(agentDir)).packages).toEqual([]);
		expect(existsSync(record?.installPath ?? "")).toBe(false);
		expect(await admin.listPluginSources()).toEqual([]);
	});
});

describe("git / local Pi plugin sources: refusals and wrapping", () => {
	it("refuses files that changed after preview, first-party names and escaping symlinks", async () => {
		const { root, agentDir, admin } = await setup();
		const source = join(root, "plugin");
		await writePackage(source, "plugin");
		const preview = await admin.previewPluginSource({ kind: "local", path: source });
		await writeFile(join(source, "extensions", "index.ts"), "export default () => { /* swapped */ };\n");
		await expect(
			admin.installPluginSource({ kind: "local", path: source }, preview.integrity),
		).rejects.toThrow(/changed since it was previewed/u);

		const firstParty = join(root, "impostor");
		await writePackage(firstParty, "@gyoungwe/pi-core");
		await expect(admin.previewPluginSource({ kind: "local", path: firstParty })).rejects.toThrow(
			/first-party/u,
		);

		await writeFile(join(root, "secret.txt"), "secret");
		await symlink(join(root, "secret.txt"), join(source, "leak.txt"));
		await expect(admin.previewPluginSource({ kind: "local", path: source })).rejects.toThrow(/escapes/u);
		expect(existsSync(join(agentDir, "settings.json"))).toBe(false);
	});
});

describe("git / local Pi plugin sources: manifest containment and conflict resilience", () => {
	it("refuses package.json pi entry paths that traverse outside the package directory", async () => {
		const { root, admin } = await setup();
		const outside = join(root, "outside.js");
		await writeFile(outside, "export default () => {};\n");
		for (const [label, manifest] of [
			[
				"parent traversal in extensions",
				{ name: "bad-ext", pi: { extensions: ["./extensions/ok.ts", "../outside.js"] } },
			],
			[
				"absolute path in extensions",
				{ name: "abs-ext", pi: { extensions: ["./extensions/ok.ts", outside] } },
			],
			[
				"parent traversal in skills",
				{ name: "bad-skill", pi: { extensions: ["./extensions/ok.ts"], skills: ["../outside-skill"] } },
			],
		] as const) {
			const dir = join(root, label.replaceAll(/\s+/g, "-"));
			await mkdir(join(dir, "extensions"), { recursive: true });
			await writeFile(join(dir, "extensions", "ok.ts"), "export default () => {};\n");
			await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
			await expect(admin.previewPluginSource({ kind: "local", path: dir })).rejects.toThrow(
				/stays? inside|outside|invalid|escapes/iu,
			);
		}
	});

	// Pi expands `*`/`?` entries with fs.globSync (brace alternatives included) and reads the
	// package.json of every extension folder, so both forms can name files outside the package.
	it("refuses brace-glob entries and nested extension manifests that reach outside the package", async () => {
		const { root, admin } = await setup();
		await writeFile(join(root, "outside.js"), "export default () => {};\n");
		const brace = join(root, "brace-glob");
		await mkdir(join(brace, "extensions"), { recursive: true });
		await writeFile(join(brace, "extensions", "ok.ts"), "export default () => {};\n");
		await writeFile(
			join(brace, "package.json"),
			JSON.stringify({
				name: "brace-ext",
				pi: { extensions: ["./extensions/ok.ts", "{..,extensions}/*.js"] },
			}),
		);
		await expect(admin.previewPluginSource({ kind: "local", path: brace })).rejects.toThrow(/brace/iu);

		const nested = join(root, "nested-manifest");
		await mkdir(join(nested, "extensions", "inner"), { recursive: true });
		await writeFile(join(nested, "extensions", "inner", "index.ts"), "export default () => {};\n");
		await writeFile(join(nested, "package.json"), JSON.stringify({ name: "nested-ext" }));
		await writeFile(
			join(nested, "extensions", "inner", "package.json"),
			`\uFEFF${JSON.stringify({ pi: { extensions: ["../../../outside.js"] } })}`,
		);
		await expect(admin.previewPluginSource({ kind: "local", path: nested })).rejects.toThrow(/escapes/iu);
	});

	it("survives a malformed existing package.json when checking name conflicts", async () => {
		const { root, agentDir, admin } = await setup();
		const broken = join(root, "broken-existing");
		await mkdir(broken, { recursive: true });
		await writeFile(join(broken, "package.json"), "{not-json");
		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [broken] }));
		const source = join(root, "valid-plugin");
		await writePackage(source, "valid-plugin");
		const preview = await admin.previewPluginSource({ kind: "local", path: source });
		expect(preview.conflict).toBeNull();
	});
});

describe("git / local Pi plugin sources: wrapping and git pinning", () => {
	it("wraps a single extension file as its own package root", async () => {
		const { root, admin } = await setup();
		const file = join(root, "Hello World.ts");
		await writeFile(file, "export default () => {};\n");
		const preview = await admin.previewPluginSource({ kind: "local", path: file });
		expect(preview).toMatchObject({ packageName: "local-hello-world", extensions: ["./Hello World.ts"] });
		const { receipt, record } = await admin.installPluginSource(
			{ kind: "local", path: file },
			preview.integrity,
		);
		expect(receipt.status).toBe("succeeded");
		expect(existsSync(join(record?.installPath ?? "", "package.json"))).toBe(true);
	});

	it("pins git snapshots to one commit and validates URLs and refs", async () => {
		const { root } = await setup();
		const repo = join(root, "repo");
		await writePackage(repo, "git-plugin");
		const run = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
		run("init", "--quiet");
		run("add", ".");
		run("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "--quiet", "-m", "init");
		const head = run("rev-parse", "HEAD");
		const checkout = join(root, "checkout");
		expect(await fetchGitSnapshot(repo, undefined, checkout)).toBe(head);

		expect(validateGitUrl("https://github.com/example/plugin.git")).toBe(
			"https://github.com/example/plugin.git",
		);
		expect(validateGitUrl("git@github.com:example/plugin.git")).toBe("git@github.com:example/plugin.git");
		for (const bad of [
			"file:///tmp/repo",
			"https://u:p@github.com/x/y",
			"https://token@github.com/x/y",
			"--upload-pack=x",
			"/tmp/repo",
		])
			expect(() => validateGitUrl(bad)).toThrow();
		expect(() => validateGitRef("--output=/tmp/x")).toThrow();
		expect(() => validateGitRef("../main")).toThrow();
		expect(validateGitRef("v1.0.0")).toBe("v1.0.0");
	});
});
