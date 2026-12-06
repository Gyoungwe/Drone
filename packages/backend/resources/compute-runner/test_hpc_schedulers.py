import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import hpc_schedulers


class FakeError(Exception):
    def __init__(self, code, message, retryable=False):
        super().__init__(message)
        self.code = code
        self.retryable = retryable


def _proc(returncode=0, stdout="", stderr=""):
    return SimpleNamespace(returncode=returncode, stdout=stdout.encode("utf-8"), stderr=stderr.encode("utf-8"))


class HpcSchedulersTest(unittest.TestCase):
    def test_slurm_submit_poll_accounting_and_cancel(self):
        with tempfile.TemporaryDirectory() as tmp:
            status_log = {}

            def write_status(_dir, state, **fields):
                status_log.clear()
                status_log.update({"state": state, **fields})
                return dict(status_log)

            calls = []

            def fake_run(argv, **_kwargs):
                calls.append(argv)
                cmd = argv[0]
                if cmd == "sbatch":
                    return _proc(0, "55102;cluster\n")
                if cmd == "squeue":
                    if "%T|%M|%R" in argv:
                        return _proc(0, "RUNNING|00:12:30|None\n")
                    return _proc(0, "")
                if cmd == "sacct":
                    if "MaxRSS" in " ".join(argv):
                        return _proc(0, "55102|COMPLETED|0:0|4096K|00:25:00\n")
                    return _proc(0, "55102|CANCELLED\n")
                if cmd == "scancel":
                    return _proc(0, "")
                return _proc(1, "", "unexpected")

            spec = {"jobId": "job1", "resources": {"cpus": 4, "memoryBytes": 2 * 1024**3, "wallTimeSeconds": 3600}}
            sub = hpc_schedulers.start_slurm(
                Path(tmp), spec, ["python3", "runner.py", "--worker", tmp], "production",
                write_status, lambda: "2026-12-06T00:00:00Z", FakeError, command_runner=fake_run,
            )
            self.assertEqual(sub["schedulerJobId"], "55102")
            self.assertEqual(sub["scheduler"], "slurm")

            running = hpc_schedulers.slurm_state(Path(tmp), sub, write_status, lambda: "2026-12-06T00:12:30Z", fake_run)
            self.assertEqual(running["state"], "running")
            self.assertEqual(running["elapsed"], "00:12:30")

            # Simulate job vanished from squeue -> sacct reconciliation
            def sacct_only(argv, **_kwargs):
                if argv[0] == "squeue":
                    return _proc(0, "")
                return _proc(0, "55102|COMPLETED|0:0|4096K|00:25:00\n")

            done = hpc_schedulers.slurm_state(Path(tmp), sub, write_status, lambda: "2026-12-06T00:25:00Z", sacct_only)
            self.assertEqual(done["state"], "succeeded")
            self.assertEqual(done["exitCode"], 0)
            self.assertEqual(done["maxRss"], "4096K")

            self.assertEqual(hpc_schedulers.cleanup_slurm(sub, fake_run), "confirmed")

    def test_pbs_submit_poll_and_cancel(self):
        with tempfile.TemporaryDirectory() as tmp:
            def write_status(_dir, state, **fields):
                return {"state": state, **fields}

            def fake_run(argv, **_kwargs):
                if argv[0] == "qsub":
                    return _proc(0, "8832.pbs01\n")
                if argv[0] == "qstat":
                    return _proc(0, "Job Id: 8832.pbs01\n    job_state = R\n    resources_used.walltime = 00:08:11\n    resources_used.mem = 1024mb\n")
                if argv[0] == "qdel":
                    return _proc(0, "")
                return _proc(1, "")

            spec = {"jobId": "pbs1", "queue": "short", "resources": {"cpus": 2, "wallTimeSeconds": 1800}}
            sub = hpc_schedulers.start_pbs(
                Path(tmp), spec, ["python3", "runner.py", "--worker", tmp], "production",
                write_status, lambda: "2026-12-06T00:00:00Z", FakeError, command_runner=fake_run,
            )
            self.assertEqual(sub["schedulerJobId"], "8832.pbs01")
            st = hpc_schedulers.pbs_state(Path(tmp), sub, write_status, lambda: "2026-12-06T00:08:11Z", fake_run)
            self.assertEqual(st["state"], "running")
            self.assertEqual(st["elapsed"], "00:08:11")
            self.assertEqual(st["maxRss"], "1024mb")
            self.assertEqual(hpc_schedulers.cleanup_pbs(sub, fake_run), "confirmed")

    def test_dry_run_pipeline_with_apptainer_and_singularity(self):
        nf = hpc_schedulers.dry_run_pipeline(
            {"engine": "nextflow", "entrypoint": "main.nf", "configPath": "nextflow.config"},
            command_runner=lambda argv, **_kw: _proc(0, "preview ok"),
            which=lambda cmd: "/usr/bin/apptainer" if cmd == "apptainer" else None,
        )
        self.assertTrue(nf["ok"])
        self.assertEqual(nf["containerProfile"], "apptainer")
        self.assertIn("-preview", nf["command"])
        self.assertEqual(nf["command"][-2:], ["--profile", "apptainer"])

        smk = hpc_schedulers.dry_run_pipeline(
            {"engine": "snakemake", "entrypoint": "Snakefile", "cores": 8},
            command_runner=lambda argv, **_kw: _proc(0, "dry run ok"),
            which=lambda cmd: "/usr/bin/singularity" if cmd == "singularity" else None,
        )
        self.assertTrue(smk["ok"])
        self.assertEqual(smk["containerProfile"], "singularity")
        self.assertIn("--dry-run", smk["command"])
        self.assertIn("--use-singularity", smk["command"])

    def test_rejects_flag_injection_and_arbitrary_executable(self):
        with self.assertRaises(ValueError):
            hpc_schedulers.dry_run_pipeline(
                {"engine": "nextflow", "entrypoint": "main.nf", "executable": "/bin/sh"},
                command_runner=lambda argv, **_kw: _proc(0, ""),
            )
        with self.assertRaises(ValueError):
            hpc_schedulers.dry_run_pipeline(
                {"engine": "nextflow", "entrypoint": "--version"},
                command_runner=lambda argv, **_kw: _proc(0, ""),
            )
        with tempfile.TemporaryDirectory() as tmp:
            st = hpc_schedulers.slurm_state(
                Path(tmp),
                {"schedulerJobId": "-u"},
                lambda _d, state, **kw: {"state": state, **kw},
                lambda: "2026-12-06T00:00:00Z",
                command_runner=lambda argv, **_kw: self.fail("should not invoke squeue"),
            )
            self.assertEqual(st["state"], "unknown")


if __name__ == "__main__":
    unittest.main()
