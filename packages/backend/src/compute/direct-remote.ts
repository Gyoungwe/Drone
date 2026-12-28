import { execFile } from "node:child_process";
import type { HostProfile } from "@drone/compute";
import { OpenSshRunnerTransport } from "./process-runner-transports";
import type { ComputeCredentialProvider } from "./runner-helpers";
import { isSafeSshToken } from "./ssh-host-config";
import { Ssh2RunnerTransport } from "./ssh2-runner-transport";

export const directProgram = `
import os,sys,json,signal,subprocess,time,shutil,stat,re
from pathlib import Path
req=json.load(sys.stdin)
op=req["op"]
def reply(**values):
    print(json.dumps(values),flush=True)
    sys.exit(0)
def no_parent(raw):
    if not isinstance(raw,str) or "\\0" in raw or ".." in Path(raw).parts:
        sys.exit(3)
def inside(root,path):
    resolved=path.resolve(strict=True)
    resolved.relative_to(root)
    return resolved
def open_reg(path):
    flags=os.O_RDONLY|getattr(os,"O_NONBLOCK",0)|getattr(os,"O_NOFOLLOW",0)
    try:
        fd=os.open(str(path),flags)
    except OSError:
        sys.exit(4)
    try:
        info=os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            os.close(fd)
            sys.exit(4)
        return os.fdopen(fd,"rb"),info
    except BaseException:
        try:
            os.close(fd)
        except OSError:
            pass
        raise
def tail(path):
    stream,info=open_reg(path)
    with stream:
        stream.seek(max(0,info.st_size-32768))
        return stream.read(32768).decode("utf8","replace")
if op in ("probe","start"):
    scheduler=next((name for name in ("sbatch","qsub","bsub") if shutil.which(name)),None)
    if op=="probe":
        reply(direct=not scheduler)
    if scheduler and not req.get("local"):
        sys.exit(2)
os.umask(0o077)
job_id=req.get("id","")
if not isinstance(job_id,str) or not re.fullmatch(r"[A-Za-z0-9._-]+",job_id):
    sys.exit(3)
no_parent(req.get("root"))
no_parent(req.get("cwd"))
if not os.path.isabs(req["root"]) or not os.path.isabs(req["cwd"]):
    sys.exit(3)
root=Path(req["root"]).resolve(strict=True)
if not root.is_dir():
    sys.exit(3)
cwd=inside(root,Path(req["cwd"]))
if not cwd.is_dir():
    sys.exit(3)
os.chdir(cwd)
Path.cwd().relative_to(root)
folder=cwd/(".drone-"+job_id)
if folder.parent!=cwd:
    sys.exit(3)
status=folder/"status"
cancel=folder/"cancel"
log=folder/"log"
def save(**values):
    staging=folder/f"status.{os.getpid()}.{time.monotonic_ns()}.tmp"
    try:
        with staging.open("x") as stream:
            json.dump(values,stream)
            stream.flush()
            os.fsync(stream.fileno())
        staging.replace(status)
    except Exception:
        staging.unlink(missing_ok=True)
        raise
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
                if cancel.exists() and not cancel.is_symlink():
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
if folder.is_symlink() or not folder.is_dir() or status.is_symlink() or cancel.is_symlink():
    sys.exit(3)
values=json.loads(status.read_text())
if op=="cancel" and values["state"]=="running":
    try:
        cancel.touch(exist_ok=False)
    except FileExistsError:
        if cancel.is_symlink():
            sys.exit(3)
if op in ("log","result"):
    if op=="result":
        rel=req.get("result","")
        no_parent(rel)
        if not rel or os.path.isabs(rel):
            sys.exit(3)
        path=inside(root,cwd/rel)
    else:
        path=inside(folder,log)
    if not stat.S_ISREG(path.stat().st_mode):
        sys.exit(4)
    if op=="log" and req.get("page"):
        stream,info=open_reg(path)
        with stream:
            size=info.st_size
            raw_cursor=req.get("cursor")
            if raw_cursor is None:
                end=size
            elif isinstance(raw_cursor,int) and not isinstance(raw_cursor,bool):
                end=raw_cursor
            elif isinstance(raw_cursor,str) and re.fullmatch(r"\\d{1,16}",raw_cursor):
                end=int(raw_cursor)
            else:
                sys.exit(3)
            if end<0:
                sys.exit(3)
            end=min(size,end)
            start=max(0,end-32768)
            stream.seek(start)
            data=stream.read(end-start)
            if start:
                cut=data.find(b"\\n",0,8192)+1
                while cut<len(data) and data[cut]&192==128:
                    cut+=1
                if cut<len(data):
                    start+=cut
                    data=data[cut:]
                values["cursor"]=str(start)
            values["text"]=data.decode("utf8","replace")
    else:
        values["text"]=tail(path)
reply(**values)
`;

export type DirectReply = {
	state: "running" | "cancelled" | "failed" | "succeeded";
	exitCode?: number;
	text?: string;
	cursor?: string;
	direct?: boolean;
};

function localJob(op: string, data: object) {
	return new Promise<DirectReply>((resolve, reject) => {
		const child = execFile("python3", ["-I", "-c", directProgram], { timeout: 15000 }, (error, stdout) => {
			if (error) return reject(Error("Local job unavailable"));
			try {
				resolve(JSON.parse(stdout));
			} catch (reason) {
				reject(reason);
			}
		});
		child.stdin?.on("error", reject).end(JSON.stringify({ ...data, op, local: true }));
	});
}
export async function runRemote(
	host: HostProfile,
	op: string,
	data: object,
	agentDir: string,
	accepted?: string,
	options?: { readonly credentials?: ComputeCredentialProvider; readonly useSsh2?: boolean },
) {
	if (host.host === "local" && host.alias === "local") return localJob(op, data);
	if (!isSafeSshToken(host.host) || (host.username && !isSafeSshToken(host.username)))
		throw Error("Invalid host");
	const prompt: { fingerprint?: string } = {};
	const transportOptions = {
		...(options?.credentials ? { credentials: options.credentials } : {}),
		onUnknownHostKey: async ({ fingerprint }: { fingerprint: string }) => {
			prompt.fingerprint = fingerprint;
			return op === "probe" && accepted === fingerprint;
		},
	};
	const transport = options?.useSsh2
		? new Ssh2RunnerTransport(host, transportOptions, agentDir, "", "")
		: new OpenSshRunnerTransport(host, transportOptions, agentDir, "", "");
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
		if (op === "probe" && prompt.fingerprint && !accepted) return { fingerprint: prompt.fingerprint };
		if (op === "probe" && error instanceof Error && /Host key .*changed|host verifier/iu.test(error.message))
			return { changed: true };
		throw error;
	} finally {
		await transport.close();
	}
}
