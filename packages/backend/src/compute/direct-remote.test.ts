import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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
