import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("speaks private NDJSON on real stdio, with clean EOF and no secret output", async () => {
	const token = randomBytes(32).toString("hex");
	const home = await mkdtemp(`${tmpdir()}/nsh-cli-`);
	const child = spawn(
		process.execPath,
		["--import", "jiti/register", fileURLToPath(new URL("./cli.ts", import.meta.url))],
		{
			env: {
				PATH: process.env.PATH,
				HOME: home,
				PI_CODING_AGENT_DIR: `${home}/agent`,
				DRONE_NSH_PIPE_TOKEN: token,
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
		child.stdin.write(`${JSON.stringify({ type: "hello", token })}\n`);
		const first = await frames.next();
		expect(JSON.parse(first.value ?? "null")).toMatchObject({
			type: "welcome",
			protocolVersion: 1,
			hostPid: child.pid,
		});
		child.stdin.end();
		expect(await closed).toEqual([0, null]);
		expect(logs).not.toContain(token);
		expect((await frames.next()).done).toBe(true);
	} finally {
		if (child.exitCode === null) child.kill();
		await closed;
		await rm(home, { recursive: true, force: true });
	}
});
