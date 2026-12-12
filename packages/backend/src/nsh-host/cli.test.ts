import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("speaks private NDJSON outside the installation directory and exits on EOF", async () => {
	const home = await mkdtemp(`${tmpdir()}/nsh-cli-`);
	const child = spawn(
		process.execPath,
		[
			"--disable-sigusr1",
			"--import",
			fileURLToPath(new URL("../../../../node_modules/jiti/lib/jiti-register.mjs", import.meta.url)),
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
		expect(JSON.parse(first.value ?? "null")).toMatchObject({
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
});
