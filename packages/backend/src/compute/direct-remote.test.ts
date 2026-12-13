import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { directProgram } from "./direct-remote";

it("signals the live session leader it created, never a pid supplied with the job", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-group-"));
	const fixture = `
import sys,os,json,shutil,subprocess,time,signal
from pathlib import Path
from unittest.mock import Mock
from types import SimpleNamespace
shutil.which=Mock(return_value=None)
os.fork=Mock(return_value=0)
os.setsid=Mock()
os.dup2=Mock()
os.killpg=Mock()
os._exit=Mock(side_effect=SystemExit)
time.sleep=Mock()
signal.SIGKILL=9
def start(*args,**options):
    assert options["start_new_session"] is True
    Path(".drone-fixture/cancel").touch()
    return SimpleNamespace(pid=401,poll=lambda:None,wait=lambda:-15)
subprocess.Popen=start
try:
    exec(sys.argv[1])
except SystemExit:
    print(json.dumps([call.args[0] for call in os.killpg.call_args_list]))
`;
	try {
		const input = JSON.stringify({
			root,
			cwd: root,
			op: "start",
			id: "fixture",
			pid: 777,
			command: "fixture",
		});
		const output = execFileSync("python3", ["-c", fixture, directProgram], { input, encoding: "utf8" });
		expect(JSON.parse(output)).toEqual([401, 401]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("enforces realpath containment, rejects symlink/.. escapes, handles duplicate cancel and 32 KiB result tail", async () => {
	const base = await mkdtemp(join(tmpdir(), "direct-contain-"));
	const root = join(base, "root");
	const outside = join(base, "outside");
	const jobFolder = join(root, ".drone-job1");
	await mkdir(root);
	await mkdir(outside);
	await mkdir(jobFolder);
	await writeFile(join(outside, "secret.txt"), "outside-secret");
	await writeFile(join(jobFolder, "status"), JSON.stringify({ state: "running" }));
	await writeFile(join(jobFolder, "log"), "hello log\n");
	await symlink(outside, join(root, "escape-dir"));
	await symlink(join(outside, "secret.txt"), join(root, "escape-file.txt"));
	await writeFile(join(root, "big.txt"), `${"X".repeat(40_000)}END_TAIL`);
	const run = (payload: Record<string, unknown>) =>
		spawnSync("python3", ["-c", directProgram], { input: JSON.stringify(payload), encoding: "utf8" });
	try {
		// Symlink cwd escape rejected
		expect(run({ op: "status", root, cwd: join(root, "escape-dir"), id: "job1" }).status).not.toBe(0);
		// Traversal in job id rejected
		expect(run({ op: "status", root, cwd: root, id: "../outside" }).status).not.toBe(0);
		// Symlink result escape & .. result rejected
		expect(run({ op: "result", root, cwd: root, id: "job1", result: "escape-file.txt" }).status).not.toBe(0);
		expect(
			run({ op: "result", root, cwd: root, id: "job1", result: "../outside/secret.txt" }).status,
		).not.toBe(0);
		// Duplicate cancel is idempotent (no FileExistsError crash)
		expect(run({ op: "cancel", root, cwd: root, id: "job1" }).status).toBe(0);
		expect(run({ op: "cancel", root, cwd: root, id: "job1" }).status).toBe(0);
		// Result returns strictly trailing 32 KiB
		const res = run({ op: "result", root, cwd: root, id: "job1", result: "big.txt" });
		expect(res.status).toBe(0);
		const parsed = JSON.parse(res.stdout) as { text: string };
		expect(Buffer.byteLength(parsed.text, "utf8")).toBe(32_768);
		expect(parsed.text.endsWith("END_TAIL")).toBe(true);
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

it("passes the approved command verbatim via JSON stdin without shell rewriting and survives stale status.tmp", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-verbatim-"));
	const exactCommand = "printf '%s\\n' \"$HOME\" '$(not_expanded)' ; echo 'a\"b'";
	const harness = `
import sys,os,json,shutil,subprocess,time
from pathlib import Path
from unittest.mock import Mock
from types import SimpleNamespace
shutil.which=Mock(return_value=None)
os.fork=Mock(return_value=0)
os.setsid=Mock()
os.dup2=Mock()
os._exit=Mock(side_effect=SystemExit)
seen=[]
def fake_popen(argv,**options):
    seen.append(argv)
    Path(".drone-verbatim/status.tmp").write_text("stale")
    return SimpleNamespace(pid=501,poll=lambda:0,wait=lambda:0)
subprocess.Popen=fake_popen
try:
    exec(sys.argv[1])
except SystemExit:
    status=json.loads(Path(".drone-verbatim/status").read_text())
    print(json.dumps({"argv":seen[0],"status":status}))
`;
	try {
		const input = JSON.stringify({
			root,
			cwd: root,
			op: "start",
			id: "verbatim",
			command: exactCommand,
		});
		const output = execFileSync("python3", ["-c", harness, directProgram], { input, encoding: "utf8" });
		const parsed = JSON.parse(output) as { argv: string[]; status: { state: string; exitCode: number } };
		expect(parsed.argv).toEqual(["/bin/sh", "-c", exactCommand]);
		expect(parsed.status).toEqual({ state: "succeeded", exitCode: 0 });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("rejects negative or malformed page cursors and aligns UTF-8 multibyte boundaries when paging", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-page-bounds-"));
	const jobFolder = join(root, ".drone-page1");
	await mkdir(jobFolder);
	await writeFile(join(jobFolder, "status"), JSON.stringify({ state: "succeeded", exitCode: 0 }));
	await writeFile(join(jobFolder, "log"), `${"中".repeat(12_000)}\nEND_MULTIBYTE\n`);
	const run = (payload: Record<string, unknown>) =>
		spawnSync("python3", ["-c", directProgram], { input: JSON.stringify(payload), encoding: "utf8" });
	try {
		expect(run({ op: "log", page: true, root, cwd: root, id: "page1", cursor: -1 }).status).not.toBe(0);
		expect(run({ op: "log", page: true, root, cwd: root, id: "page1", cursor: null }).status).toBe(0);
		const first = run({ op: "log", page: true, root, cwd: root, id: "page1" });
		expect(first.status).toBe(0);
		const p1 = JSON.parse(first.stdout) as { text: string; cursor?: string };
		expect(p1.text).toContain("END_MULTIBYTE");
		expect(p1.text).not.toContain("\uFFFD");
		expect(p1.cursor).toBeTruthy();
		const second = run({ op: "log", page: true, root, cwd: root, id: "page1", cursor: p1.cursor });
		expect(second.status).toBe(0);
		const p2 = JSON.parse(second.stdout) as { text: string; cursor?: string };
		expect(p2.text).not.toContain("\uFFFD");
		expect(`${p2.text}${p1.text}`).toBe(`${"中".repeat(12_000)}\nEND_MULTIBYTE\n`);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("rejects non-integer cursors (bool/float/oversized) and non-regular FIFO logs without blocking", async () => {
	if (process.platform === "win32") return;
	const root = await mkdtemp(join(tmpdir(), "direct-page-fifo-"));
	const jobFolder = join(root, ".drone-fifo1");
	await mkdir(jobFolder);
	await writeFile(join(jobFolder, "status"), JSON.stringify({ state: "succeeded", exitCode: 0 }));
	await writeFile(join(jobFolder, "log"), "regular log\n");
	const run = (payload: Record<string, unknown>) =>
		spawnSync("python3", ["-c", directProgram], {
			input: JSON.stringify(payload),
			encoding: "utf8",
		});
	try {
		expect(run({ op: "log", page: true, root, cwd: root, id: "fifo1", cursor: true }).status).not.toBe(0);
		expect(run({ op: "log", page: true, root, cwd: root, id: "fifo1", cursor: 3.5 }).status).not.toBe(0);
		expect(
			run({ op: "log", page: true, root, cwd: root, id: "fifo1", cursor: "1".repeat(20) }).status,
		).not.toBe(0);

		await rm(join(jobFolder, "log"));
		execFileSync("python3", ["-c", "import os,sys; os.mkfifo(sys.argv[1])", join(jobFolder, "log")]);
		const fifoRes = run({ op: "log", page: true, root, cwd: root, id: "fifo1" });
		expect(fifoRes.status).toBe(4);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
