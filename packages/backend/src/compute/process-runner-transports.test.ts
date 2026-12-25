import {
	chmodSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { LocalRunnerTransport } from "./process-runner-transports";

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("tightens pre-existing 0644 destination file to 0600 on LocalRunnerTransport.upload", async () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-local-upload-"));
	roots.push(dir);
	const destination = resolve(dir, "payload.bin");
	writeFileSync(destination, "old", { mode: 0o644 });
	if (process.platform !== "win32") chmodSync(destination, 0o644);

	const transport = new LocalRunnerTransport(
		join(dir, "runner.py"),
		"python3",
		5_000,
		1024 * 1024,
		1024 * 1024,
		dir,
	);
	await transport.upload({
		destination,
		source: Buffer.from("secret-payload", "utf8"),
	});

	expect(readFileSync(destination, "utf8")).toBe("secret-payload");
	if (process.platform !== "win32") {
		expect(statSync(destination).mode & 0o777).toBe(0o600);
	}
});

it.runIf(process.platform !== "win32")(
	"replaces a symlinked destination instead of rewriting or chmod-ing the outside target",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "drone-local-upload-"));
		roots.push(dir);
		const outside = resolve(dir, "outside.txt");
		writeFileSync(outside, "outside", { mode: 0o644 });
		chmodSync(outside, 0o644);
		const destination = resolve(dir, "payload.bin");
		symlinkSync(outside, destination);

		const transport = new LocalRunnerTransport(join(dir, "runner.py"), "python3", 5_000, 1024, 1024, dir);
		await transport.upload({ destination, source: Buffer.from("secret-payload", "utf8") });

		expect(readFileSync(outside, "utf8")).toBe("outside");
		expect(statSync(outside).mode & 0o777).toBe(0o644);
		expect(lstatSync(destination).isFile()).toBe(true);
		expect(readFileSync(destination, "utf8")).toBe("secret-payload");
		expect(statSync(destination).mode & 0o777).toBe(0o600);
	},
);
