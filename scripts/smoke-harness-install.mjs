import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Pi supplies the SDK and typebox peers through its native extension loader.
if (process.argv[2] === "--load") {
	const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
	const pkg = join(process.cwd(), "node_modules/@gyoungwe/drone-harness");
	const { extensions, errors } = await discoverAndLoadExtensions([pkg], process.cwd());
	assert.deepEqual(errors, []);
	const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
	const contracts = JSON.parse(readFileSync(join(pkg, "../drone-contracts/package.json"), "utf8"));
	assert.equal(contracts.version, manifest.dependencies[contracts.name]);
	assert.equal(contracts.pi, undefined);
	assert.deepEqual(contracts.dependencies ?? {}, {});
	assert.equal(extensions.length, manifest.pi.extensions.length);
	const service = await discoverAndLoadExtensions([join(pkg, manifest.exports["./services"])], process.cwd());
	assert.deepEqual(service.errors, []);
	assert.equal(service.extensions.length, 1);
	console.log({ extensions: extensions.length, errors });
} else {
	const root = mkdtempSync(join(tmpdir(), "harness-install-"));
	try {
		const cwd = join(root, "project");
		const env = {
			PATH: process.env.PATH,
			npm_config_cache: join(root, "cache"),
			HOME: join(root, "home"),
			PI_CODING_AGENT_DIR: join(root, "agent"),
		};
		for (const dir of [cwd, env.HOME, env.PI_CODING_AGENT_DIR]) mkdirSync(dir);
		const tarballs = ["contracts", "harness"].map((name) => {
			const pack = execFileSync("npm", ["pack", "--json", "--pack-destination", root], {
				cwd: new URL(`../packages/${name}/`, import.meta.url),
				env,
				encoding: "utf8",
			});
			const [{ filename }] = JSON.parse(pack);
			return join(root, filename);
		});
		const options = { cwd, env, stdio: "inherit" };
		execFileSync(
			"npm",
			["install", "--legacy-peer-deps", "--no-audit", "--no-fund", "--ignore-scripts", ...tarballs],
			options,
		);
		execFileSync(process.execPath, [import.meta.filename, "--load"], options);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
