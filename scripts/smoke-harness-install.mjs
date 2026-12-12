import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Pi supplies the SDK and typebox peers through its native extension loader.
if (process.argv[2] === "--load") {
	const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
	const pkg = join(process.cwd(), "node_modules/@gyoungwe/drone-harness");
	const { extensions, errors } = await discoverAndLoadExtensions([pkg], process.cwd());
	assert.deepEqual(errors, []);
	assert.ok(extensions.length >= 1);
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
		const pack = execFileSync("npm", ["pack", "--json", "--pack-destination", root], {
			cwd: new URL("../packages/harness/", import.meta.url),
			env,
			encoding: "utf8",
		});
		const [{ filename }] = JSON.parse(pack);
		const options = { cwd, env, stdio: "inherit" };
		execFileSync(
			"npm",
			["install", "--legacy-peer-deps", "--no-audit", "--no-fund", "--ignore-scripts", join(root, filename)],
			options,
		);
		execFileSync(process.execPath, [import.meta.filename, "--load"], options);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
