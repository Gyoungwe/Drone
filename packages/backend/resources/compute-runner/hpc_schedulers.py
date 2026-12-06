"""HPC scheduler adapters (Slurm & PBS/Torque) and pipeline dry-run preflight.

Extracted from runner.py to keep the main runner below its line-count ratchet
while adding full Slurm accounting, PBS/Torque lifecycle, and Nextflow/Snakemake
dry-run preflight with automatic Apptainer/Singularity profile selection.
"""

import os
import re
import shlex
import shutil
import subprocess
import time
from pathlib import Path

SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
SAFE_PATH_RE = re.compile(r"^[A-Za-z0-9_./:@+][A-Za-z0-9_./:@+-]*$")
SLURM_ID_RE = re.compile(r"^[0-9]+(?:_[0-9]+)?$")
PBS_ID_RE = re.compile(r"^[0-9]+(?:\[\])?(?:\.[A-Za-z0-9._-]+)?$")

SLURM_TERMINAL = ("CANCELLED", "COMPLETED", "FAILED", "TIMEOUT", "OUT_OF_MEMORY", "NODE_FAIL")


def detect_scheduler(which=shutil.which):
    requested = os.environ.get("DRONE_RUNNER_SCHEDULER", "").strip().lower()
    if requested in ("direct", "slurm", "pbs"):
        return requested
    if all(which(cmd) for cmd in ("sbatch", "squeue", "sacct", "scancel")):
        return "slurm"
    if all(which(cmd) for cmd in ("qsub", "qstat", "qdel")):
        return "pbs"
    return "direct"


def detect_container_profile(which=shutil.which):
    for candidate in ("apptainer", "singularity"):
        if which(candidate):
            return candidate
    return None


def _write_batch_script(directory, filename, worker_cmd):
    path = Path(directory) / filename
    text = "#!/bin/sh\nexec %s\n" % " ".join(shlex.quote(item) for item in worker_cmd)
    path.write_text(text, encoding="utf-8")
    os.chmod(str(path), 0o700)
    return path


def _format_walltime(seconds):
    clamped = max(60, int(seconds))
    h, rem = divmod(clamped, 3600)
    m, s = divmod(rem, 60)
    return "%02d:%02d:%02d" % (h, m, s)


def _run_text(argv, command_runner=subprocess.run, timeout=10):
    try:
        res = command_runner(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return ""
    if res.returncode != 0:
        return ""
    return res.stdout.decode("utf-8", "replace").strip()


# ---- Slurm adapter ----


def start_slurm(directory, spec, worker_cmd, execution_mode, write_status, utc_now, runner_error,
                command_runner=subprocess.run):
    job_id = spec.get("jobId")
    if not isinstance(job_id, str) or not SAFE_NAME_RE.match(job_id):
        raise runner_error("invalid-resource", "jobId is invalid")
    res_spec = spec.get("resources") or {}
    cpus, memory, wall = max(1, int(res_spec.get("cpus", 1))), int(res_spec.get("memoryBytes", 0)), int(res_spec.get("wallTimeSeconds", 86400))
    args = [
        "sbatch", "--parsable", "--job-name=drone-%s" % job_id, "--comment=%s" % job_id,
        "--cpus-per-task=%d" % cpus, "--time=%d" % max(1, int((wall + 59) / 60)),
    ]
    if memory > 0:
        args.append("--mem=%d" % max(1, int((memory + 1024 * 1024 - 1) / (1024 * 1024))))
    partition = spec.get("partition")
    if partition:
        if not SAFE_NAME_RE.match(partition):
            raise runner_error("invalid-resource", "partition is invalid")
        args.append("--partition=%s" % partition)
    args.append(str(_write_batch_script(directory, "slurm-job.sh", worker_cmd)))
    try:
        res = command_runner(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise runner_error("scheduler-unavailable", "sbatch could not be invoked: %s" % error, True)
    if res.returncode != 0:
        raise runner_error("scheduler-submit-failed", res.stderr.decode("utf-8", "replace").strip() or "sbatch failed", True)
    first = res.stdout.decode("utf-8", "replace").strip().splitlines()[0] if res.stdout else ""
    scheduler_id = first.split(";")[0].strip()
    if not scheduler_id or not SLURM_ID_RE.match(scheduler_id):
        raise runner_error("scheduler-submit-unknown", "sbatch did not return a valid job id", True)
    started = utc_now()
    record = {"jobId": spec["jobId"], "schedulerJobId": scheduler_id, "remoteId": scheduler_id,
              "processStartedAt": started, "executionMode": execution_mode, "scheduler": "slurm"}
    write_status(directory, "queued", **record)
    return record


def recover_slurm_submission(spec, utc_now, command_runner=subprocess.run):
    name = "drone-%s" % spec["jobId"]
    for argv in (["sacct", "-n", "-X", "--name=%s" % name, "--format=JobIDRaw,State"],
                 ["squeue", "-h", "--name=%s" % name, "-o", "%A %T"]):
        for line in _run_text(argv, command_runner, 10).splitlines():
            parts = line.strip().split()
            candidate = parts[0].split(".")[0] if parts else ""
            if SLURM_ID_RE.match(candidate):
                return {"jobId": spec["jobId"], "schedulerJobId": candidate, "remoteId": candidate,
                        "processStartedAt": utc_now(), "executionMode": "production", "scheduler": "slurm"}
    return None


def slurm_state(directory, current_status, write_status, utc_now, command_runner=subprocess.run):
    scheduler_id = current_status.get("schedulerJobId")
    if not scheduler_id:
        return current_status
    if not isinstance(scheduler_id, str) or not SLURM_ID_RE.fullmatch(scheduler_id):
        return write_status(directory, "unknown", message="invalid slurm scheduler job id")
    queue = _run_text(["squeue", "-j", scheduler_id, "-h", "-o", "%T|%M|%R"], command_runner, 10)
    if queue:
        parts = queue.splitlines()[0].strip().split("|")
        raw_state = parts[0].strip().upper() if parts else ""
        elapsed = parts[1].strip() if len(parts) > 1 and parts[1].strip() else None
        reason = parts[2].strip() if len(parts) > 2 and parts[2].strip() else None
        mapped = {
            "PENDING": "queued", "CONFIGURING": "queued", "RESIZING": "queued",
            "RUNNING": "running", "COMPLETING": "running", "SUSPENDED": "running",
        }.get(raw_state)
        if mapped:
            fields = {"schedulerState": raw_state, "scheduler": "slurm"}
            if elapsed:
                fields["elapsed"] = elapsed
            if reason:
                fields["schedulerReason"] = reason
            return write_status(directory, mapped, **fields)
    acct = _run_text(
        ["sacct", "-j", str(scheduler_id), "--parsable2", "--noheader",
         "-o", "JobID,State,ExitCode,MaxRSS,Elapsed"],
        command_runner,
        10,
    )
    if not acct:
        return write_status(directory, "unknown", message="scheduler state is unavailable")
    rows = [line.strip().split("|") for line in acct.splitlines() if line.strip()]
    row = next((r for r in rows if r[0] == str(scheduler_id)), rows[0] if rows else None)
    if not row or len(row) < 2:
        return write_status(directory, "unknown", message="unrecognized sacct output")
    raw_state = row[1].split()[0].upper().rstrip("+")
    raw_exit = row[2] if len(row) > 2 else ""
    max_rss = row[3].strip() if len(row) > 3 and row[3].strip() else None
    elapsed = row[4].strip() if len(row) > 4 and row[4].strip() else None
    exit_prefix = raw_exit.split(":")[0].strip()
    exit_code = int(exit_prefix) if exit_prefix.isdigit() else None
    extra = {"schedulerState": raw_state, "scheduler": "slurm"}
    if max_rss:
        extra["maxRss"] = max_rss
    if elapsed:
        extra["elapsed"] = elapsed
    if exit_code is not None:
        extra["exitCode"] = exit_code
    finished = current_status.get("finishedAt") or utc_now()
    if raw_state.startswith("COMPLETED"):
        extra.setdefault("exitCode", 0)
        return write_status(directory, "succeeded", finishedAt=finished, **extra)
    if raw_state.startswith("CANCELLED"):
        return write_status(directory, "cancelled", message=raw_state, finishedAt=finished, **extra)
    if raw_state.startswith(("FAILED", "TIMEOUT", "NODE_FAIL", "OUT_OF_MEMORY")):
        return write_status(directory, "failed", message=raw_state, finishedAt=finished, **extra)
    return write_status(directory, "unknown", message="unrecognized scheduler state %s" % raw_state, **extra)


def cleanup_slurm(submission, command_runner=subprocess.run):
    scheduler_id = submission.get("schedulerJobId")
    if not isinstance(scheduler_id, str) or not SLURM_ID_RE.fullmatch(scheduler_id):
        return "unknown"
    try:
        res = command_runner(["scancel", scheduler_id], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             timeout=5, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return "unknown"
    if res.returncode != 0:
        return "failed"
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        observations = []
        for argv in (
            ["sacct", "-n", "-X", "-j", scheduler_id, "--parsable2", "--format=JobIDRaw,State"],
            ["squeue", "-h", "-j", scheduler_id, "-o", "%i|%T"],
        ):
            try:
                res = command_runner(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     timeout=max(0.001, min(2, deadline - time.monotonic())), check=False)
            except (OSError, subprocess.TimeoutExpired):
                return "unknown"
            if res.returncode != 0:
                return "unknown"
            rows = [ln.strip().split("|") for ln in res.stdout.decode("utf-8", "replace").splitlines() if ln.strip()]
            if len(rows) > 1 or any(len(r) != 2 or r[0] != scheduler_id or not r[1].strip() for r in rows):
                return "unknown"
            observations.append(rows[0][1].split()[0].upper().rstrip("+") if rows else None)
        accounting, queue = observations
        if accounting in SLURM_TERMINAL and (queue is None or queue in SLURM_TERMINAL):
            return "confirmed"
        time.sleep(min(0.1, max(0, deadline - time.monotonic())))
    return "unknown"


# ---- PBS / Torque adapter ----


def start_pbs(directory, spec, worker_cmd, execution_mode, write_status, utc_now, runner_error,
              command_runner=subprocess.run):
    job_id = spec.get("jobId")
    if not isinstance(job_id, str) or not SAFE_NAME_RE.match(job_id):
        raise runner_error("invalid-resource", "jobId is invalid")
    res_spec = spec.get("resources") or {}
    cpus, memory, wall = max(1, int(res_spec.get("cpus", 1))), int(res_spec.get("memoryBytes", 0)), int(res_spec.get("wallTimeSeconds", 86400))
    res_items = ["ncpus=%d" % cpus, "walltime=%s" % _format_walltime(wall)]
    if memory > 0:
        res_items.append("mem=%dmb" % max(1, int((memory + 1024 * 1024 - 1) / (1024 * 1024))))
    args = ["qsub", "-N", ("drone-%s" % job_id)[:15], "-l", ",".join(res_items)]
    queue = spec.get("queue") or spec.get("partition")
    if queue:
        if not SAFE_NAME_RE.match(queue):
            raise runner_error("invalid-resource", "queue is invalid")
        args.extend(["-q", queue])
    args.append(str(_write_batch_script(directory, "pbs-job.sh", worker_cmd)))
    try:
        res = command_runner(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise runner_error("scheduler-unavailable", "qsub could not be invoked: %s" % error, True)
    if res.returncode != 0:
        raise runner_error("scheduler-submit-failed", res.stderr.decode("utf-8", "replace").strip() or "qsub failed", True)
    scheduler_id = res.stdout.decode("utf-8", "replace").strip().splitlines()[0].strip() if res.stdout else ""
    if not scheduler_id or not PBS_ID_RE.match(scheduler_id):
        raise runner_error("scheduler-submit-unknown", "qsub did not return a valid job id", True)
    started = utc_now()
    record = {"jobId": spec["jobId"], "schedulerJobId": scheduler_id, "remoteId": scheduler_id,
              "processStartedAt": started, "executionMode": execution_mode, "scheduler": "pbs"}
    write_status(directory, "queued", **record)
    return record


def pbs_state(directory, current_status, write_status, utc_now, command_runner=subprocess.run):
    scheduler_id = current_status.get("schedulerJobId")
    if not scheduler_id:
        return current_status
    if not isinstance(scheduler_id, str) or not PBS_ID_RE.fullmatch(scheduler_id):
        return write_status(directory, "unknown", message="invalid pbs scheduler job id")
    text = _run_text(["qstat", "-f", scheduler_id], command_runner, 10)
    if not text:
        return write_status(directory, "unknown", message="pbs scheduler state is unavailable")
    m_state = re.search(r"^\s*job_state\s*=\s*([A-Za-z])", text, re.MULTILINE)
    if not m_state:
        return write_status(directory, "unknown", message="unrecognized qstat output")
    raw_state = m_state.group(1).upper()
    m_wall = re.search(r"^\s*resources_used\.walltime\s*=\s*(\S+)", text, re.MULTILINE)
    m_mem = re.search(r"^\s*resources_used\.mem\s*=\s*(\S+)", text, re.MULTILINE)
    m_exit = re.search(r"^\s*Exit_status\s*=\s*(-?\d+)", text, re.MULTILINE)
    exit_code = int(m_exit.group(1)) if m_exit else None
    extra = {"schedulerState": raw_state, "scheduler": "pbs",
             **({"elapsed": m_wall.group(1)} if m_wall else {}),
             **({"maxRss": m_mem.group(1)} if m_mem else {}),
             **({"exitCode": exit_code} if exit_code is not None else {})}
    if raw_state in ("Q", "H", "W", "T"):
        return write_status(directory, "queued", **extra)
    if raw_state in ("R", "E", "S"):
        return write_status(directory, "running", **extra)
    if raw_state in ("C", "F"):
        state = "failed" if (exit_code is not None and exit_code != 0) else "succeeded"
        return write_status(directory, state, finishedAt=current_status.get("finishedAt") or utc_now(), **extra)
    return write_status(directory, "unknown", message="unrecognized pbs state %s" % raw_state, **extra)


def cleanup_pbs(submission, command_runner=subprocess.run):
    scheduler_id = submission.get("schedulerJobId")
    if not isinstance(scheduler_id, str) or not PBS_ID_RE.fullmatch(scheduler_id):
        return "unknown"
    try:
        res = command_runner(["qdel", scheduler_id], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             timeout=5, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return "unknown"
    return "confirmed" if res.returncode == 0 else "failed"


# ---- Nextflow / Snakemake dry-run preflight ----


def dry_run_pipeline(payload, command_runner=subprocess.run, which=shutil.which):
    if not isinstance(payload, dict):
        raise ValueError("dry_run payload must be an object")
    engine = payload.get("engine")
    entrypoint = payload.get("entrypoint", "")
    cwd = payload.get("cwd") or "."
    config_path = payload.get("configPath")
    if engine not in ("nextflow", "snakemake"):
        raise ValueError("engine must be 'nextflow' or 'snakemake'")
    if not isinstance(entrypoint, str) or not SAFE_PATH_RE.match(entrypoint) or ".." in entrypoint:
        raise ValueError("invalid pipeline entrypoint")
    if config_path is not None and (not isinstance(config_path, str) or not SAFE_PATH_RE.match(config_path) or ".." in config_path):
        raise ValueError("invalid pipeline configPath")
    container = payload.get("containerRuntime", "auto")
    if container not in ("auto", "none", "apptainer", "singularity"):
        raise ValueError("invalid containerRuntime")
    executable = payload.get("executable")
    if executable is None or executable == "":
        resolved_exec = engine
    else:
        if not isinstance(executable, str) or not SAFE_PATH_RE.match(executable) or ".." in executable:
            raise ValueError("invalid pipeline executable")
        if Path(executable).name != engine:
            raise ValueError("pipeline executable basename must match engine")
        resolved_exec = executable
    profile = None if container == "none" else (detect_container_profile(which) if container == "auto" else container)
    if engine == "nextflow":
        argv = [resolved_exec, "run", entrypoint, "-preview"]
        if config_path:
            argv.extend(["-c", config_path])
        if profile in ("apptainer", "singularity"):
            argv.extend(["--profile", profile])
    else:
        cores = max(1, int(payload.get("cores", 1)))
        argv = [resolved_exec, "--snakefile", entrypoint, "--dry-run", "--cores", str(cores)]
        if config_path:
            argv.extend(["--configfile", config_path])
        if profile in ("apptainer", "singularity"):
            argv.append("--use-singularity")
    res = command_runner(argv, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60, check=False)
    return {
        "ok": res.returncode == 0,
        "engine": engine,
        "containerProfile": profile,
        "command": argv,
        "exitCode": res.returncode,
        "stdout": res.stdout.decode("utf-8", "replace"),
        "stderr": res.stderr.decode("utf-8", "replace"),
    }
