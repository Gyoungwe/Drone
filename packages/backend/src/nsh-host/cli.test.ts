import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { parseCliArgs } from "./cli";
import { assertHostIntegrity, assertSecureNodeRuntime } from "./hardening";

it.each(["cli.ts", "jiti-register.mjs"])("rejects altered %s before attaching stdio", (name) => {
	expect(() =>
		assertHostIntegrity((url) => (url.pathname.endsWith(name) ? Buffer.from("altered") : readFileSync(url))),
	).toThrow("SHA-256 mismatch");
});

it("discards inherited overrides and rejects extra flags and script arguments", () => {
	const env: NodeJS.ProcessEnv = {
		HOME: "/home",
		PATH: "other",
		NODE_PATH: "other",
		LC_INSPECT: "x",
		EXTRA: "x",
	};
	const entry = fileURLToPath(new URL("./cli.ts", import.meta.url));
	const execArgv = [
		"--disable-sigusr1",
		"--import",
		new URL("../../../../node_modules/jiti/lib/jiti-register.mjs", import.meta.url).href,
	];
	assertSecureNodeRuntime({ env, entry, execArgv });
	expect(env).toEqual({ HOME: "/home", PATH: expect.any(String) });
	expect(env.PATH).not.toBe("other");
	expect(() => assertSecureNodeRuntime({ env, entry, execArgv: [...execArgv, "extra"] })).toThrow();
	expect(() => parseCliArgs(["extra"])).toThrow();
});

it("speaks private NDJSON outside the installation directory and exits on EOF", async () => {
	const home = await mkdtemp(`${tmpdir()}/nsh-cli-`);
	const child = spawn(
		process.execPath,
		[
			"--disable-sigusr1",
			"--import",
			new URL("../../../../node_modules/jiti/lib/jiti-register.mjs", import.meta.url).href,
			fileURLToPath(new URL("./cli.ts", import.meta.url)),
		],
		{
			cwd: home,
			env: {
				PATH: process.env.PATH,
				HOME: home,
				PI_CODING_AGENT_DIR: `${home}/agent`,
			},
		},
	);
	const closed = once(child, "close");
	let logs = "";
	child.stderr.on("data", (chunk) => {
		logs += chunk;
	});
	const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	try {
		child.stdin.write(
			`${JSON.stringify({ type: "hello", protocolVersion: 1, lastSeq: 0, clientInfo: { name: "native" } })}\n`,
		);
		const first = await frames.next();
		expect(JSON.parse(first.value ?? "null"), logs).toMatchObject({
			type: "welcome",
			protocolVersion: 1,
			hostPid: child.pid,
			currentSeq: 0,
		});
		child.stdin.end();
		expect(await closed).toEqual([0, null]);
		expect(logs).not.toContain("fatal");
		expect((await frames.next()).done).toBe(true);
	} finally {
		if (child.exitCode === null) child.kill();
		await closed;
		await rm(home, { recursive: true, force: true });
	}
}, 20_000);
