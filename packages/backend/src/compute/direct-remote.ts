import type { HostProfile } from "@drone/compute";
import { OpenSshRunnerTransport } from "./process-runner-transports";
import { isSafeSshToken } from "./ssh-host-config";

export const directProgram = `
import os,sys,json,signal,subprocess,time,shutil,stat
from pathlib import Path
req=json.load(sys.stdin)
op=req["op"]
def reply(**values):
    print(json.dumps(values),flush=True)
    sys.exit(0)
def inside(root,path):
    resolved=path.resolve()
    resolved.relative_to(root)
    return resolved
def tail(path):
    with path.open("rb") as stream:
        size=os.fstat(stream.fileno()).st_size
        stream.seek(max(0,size-32768))
        return stream.read(32768).decode("utf8","replace")
if op in ("probe","start"):
    scheduler=next((name for name in ("sbatch","qsub","bsub") if shutil.which(name)),None)
    if op=="probe":
        reply(direct=not scheduler)
    if scheduler:
        sys.exit(2)
os.umask(0o077)
root=Path(req["root"]).resolve(strict=True)
cwd=inside(root,Path(req["cwd"]))
os.chdir(cwd)
Path.cwd().relative_to(root)
folder=cwd/(".drone-"+req["id"])
status=folder/"status"
cancel=folder/"cancel"
log=folder/"log"
def save(**values):
    staging=folder/"status.tmp"
    with staging.open("x") as stream:
        json.dump(values,stream)
    staging.replace(status)
if op=="start":
    folder.mkdir(mode=0o700)
    save(state="running")
    if os.fork():
        reply(state="running")
    os.setsid()
    with open(os.devnull,"r+") as null:
        for fd in range(3):
            os.dup2(null.fileno(),fd)
    try:
        with log.open("xb") as output:
            child=subprocess.Popen(["/bin/sh","-c",req["command"]],start_new_session=True,
                stdin=subprocess.DEVNULL,stdout=output,stderr=subprocess.STDOUT)
            cancelled=False
            while child.poll() is None:
                if cancel.exists():
                    cancelled=True
                    try:
                        os.killpg(child.pid,signal.SIGTERM)
                        time.sleep(1)
                        os.killpg(child.pid,signal.SIGKILL)
                    except ProcessLookupError:
                        child.wait()
                    except PermissionError:
                        if child.poll() is None:
                            raise
                    break
                time.sleep(.25)
            code=child.wait()
            save(state="cancelled" if cancelled else ("failed" if code else "succeeded"),exitCode=code)
    except Exception:
        save(state="failed",exitCode=125)
    os._exit(0)
if folder.is_symlink() or not folder.is_dir() or status.is_symlink():
    sys.exit(3)
values=json.loads(status.read_text())
if op=="cancel" and values["state"]=="running":
    if not cancel.exists():
        cancel.touch(exist_ok=False)
if op in ("log","result"):
    path=inside(root,cwd/req["result"]) if op=="result" else inside(folder,log)
    if not stat.S_ISREG(path.stat().st_mode):
        sys.exit(4)
    values["text"]=tail(path)
reply(**values)
`;

export type DirectReply = {
	state: "running" | "cancelled" | "failed" | "succeeded";
	exitCode?: number;
	text?: string;
	direct?: boolean;
};

export async function runRemote(
	host: HostProfile,
	op: string,
	data: object,
	agentDir: string,
	accepted?: string,
) {
	if (!isSafeSshToken(host.host) || (host.username && !isSafeSshToken(host.username)))
		throw Error("Invalid host");
	const prompt: { fingerprint?: string } = {};
	const transport = new OpenSshRunnerTransport(
		host,
		{
			onUnknownHostKey: async ({ fingerprint }) => {
				prompt.fingerprint = fingerprint;
				return op === "probe" && accepted === fingerprint;
			},
		},
		agentDir,
		"",
		"",
	);
	try {
		const result = await transport.exec({
			argv: ["python3", "-c", directProgram],
			stdin: JSON.stringify({ ...data, op }),
			timeoutMs: 45000,
		});
		if (
			result.exitCode === 255 &&
			/HOST IDENTIFICATION HAS CHANGED|Host key verification failed/iu.test(
				Buffer.from(result.stderr).toString(),
			)
		)
			throw Error("Host key changed");
		if (result.exitCode !== 0) throw Error("Remote operation failed");
		return JSON.parse(Buffer.from(result.stdout).toString("utf8")) as DirectReply;
	} catch (error) {
		if (op === "probe" && error instanceof Error && /Host key .*changed/iu.test(error.message))
			return { changed: true };
		if (op === "probe" && prompt.fingerprint && !accepted) return { fingerprint: prompt.fingerprint };
		throw error;
	} finally {
		await transport.close();
	}
}
