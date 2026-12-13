import { expect, it } from "vitest";
import { defaultExecFile } from "./antigravity-exec";

function runNode(script: string, commandDeadlineMs: number) {
	const timeout = commandDeadlineMs;
	return defaultExecFile(process.execPath, ["-e", script], { timeout });
}

it("bounds each UTF-8 output stream in bytes", async () => {
	const result = await runNode(
		'process.stdout.write("界".repeat(70000));process.stderr.write("x".repeat(70000))',
		3000,
	);
	expect(result.stdout).toBe("界".repeat(21845));
	expect(result.stderr.length).toBe(65536);
});
it("escalates a trapped TERM to KILL", async () => {
	const script = 'process.on("SIGTERM",()=>process.stdout.write("term"));setInterval(()=>{},100)';
	await expect(runNode(script, 1000)).rejects.toMatchObject({
		code: "ETIMEDOUT",
		killed: true,
		...(process.platform === "win32" ? {} : { signal: "SIGKILL", stdout: "term" }),
	});
});
