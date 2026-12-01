import { describe, expect, it } from "vitest";
import { shellWords } from "../src/permissions/command-words";
import { type IrreversibleKind, irreversibleCommand } from "../src/permissions/irreversible";

const kindOf = (command: string) => irreversibleCommand(command)?.kind;

// downloadExec has its own file: permission-download-exec.test.ts
const HITS: Record<Exclude<IrreversibleKind, "downloadExec">, string[]> = {
	deleteFolder: [
		"rm -rf build",
		"rm -fr build",
		"rm -r build",
		"rm -R -f build",
		"rm --recursive build",
		"rmdir empty",
		"find . -name '*.tmp' -delete",
		"find . -type d -exec rm -rf {} +",
		"find . -exec /bin/rm {} \\;",
		"git clean -fd",
		"git clean -xdf",
		"git clean -d -n",
	],
	discardChanges: [
		"git reset --hard HEAD~1",
		"git -C repo reset --hard",
		"git checkout -- .",
		"git checkout .",
		"git restore .",
		"git restore --source=HEAD~2 src/a.ts",
	],
	forcePush: [
		"git push --force",
		"git push -f origin main",
		"git push --force-with-lease origin feature",
		"git push origin +main",
		"git push --delete origin old",
		"git push origin :old",
	],
	clusterSubmit: ["sbatch job.sh", "srun -n 4 ./a.out", "salloc -N 1", "qsub run.pbs", "bsub < job.lsf"],
	clusterCancel: ["scancel 12345", "qdel 99", "bkill 7"],
	remoteDelete: [
		"ssh hpc 'rm -rf /scratch/run1'",
		'ssh -p 2222 -i ~/.ssh/id user@hpc "cd /data && rm old.bam"',
		"aws s3 rm s3://bucket/key",
		"aws s3 rb s3://bucket --force",
		"aws --profile prod s3 sync ./out s3://bucket/out --delete",
		"gsutil rm gs://b/o",
		"gsutil -m rm -r gs://b/dir",
		"gcloud storage rm gs://b/o",
		"rclone delete remote:path",
		"rclone purge remote:path",
		"rclone sync src remote:dst",
		"rsync -av --delete src/ host:dst/",
		"rsync -a --del src/ dst/",
		"kubectl delete pod web-1",
		"kubectl -n prod delete deployment api",
	],
	// Nested past any real command (7 levels of ssh or eval): asked rather than guessed
	tooDeep: [`${"ssh h ".repeat(7)}sbatch job.sh`, `${"eval ".repeat(7)}rm -rf x`],
};

const MISSES = [
	"rm file.txt",
	"rm -f build.log",
	"git push",
	"git push origin main",
	"ls -R",
	'find . -name "*.tmp"',
	"grep -r foo .",
	"squeue",
	"sinfo",
	"aws s3 ls",
	"rsync -av src/ dst/",
	"kubectl get pods",
	"git restore --staged a.ts",
	"git checkout -b feature",
	"git clean -n",
	"echo 'rm -rf build'",
	"ssh hpc squeue -u me",
	"rm -- -r",
	"rm -f *.log",
	"git push --tags",
	"git push -u origin feature",
	"squeue -u me",
	"rsync -av --progress src/ dst/",
	"chmod -R 755 dir",
	"cp -r a b",
	"git reset --soft HEAD~1",
	"git fetch --prune",
	"ssh -i key host tail -f log",
	"aws s3 sync src s3://b",
	"git -c alias.st=status st",
	"su -c 'ls /root'",
	"flock /tmp/l make",
	"case $x in a) echo a;; b) ls -R;; esac",
	"xargs --max-args 1 echo",
	"diff <(ls a) <(ls b)",
	"ssh host -- squeue",
	"rm --force a",
];

/** Bypass forms found by the independent review (T674). */
const REVIEW_BYPASSES = [
	"r''m -rf build",
	'"rm" -rf build',
	"rm --rec build",
	"rm\t-rf\tbuild",
	"cd x &&\nrm -rf build",
	"bash <<EOF\nrm -rf build\nEOF",
	"ssh host <<EOF\nrm -rf /data\nEOF",
	"ssh host -- rm -rf x",
	"xargs --max-args 1 rm -rf",
	"timeout --signal KILL 5 rm -rf x",
	"stdbuf -o0 rm -rf x",
	"busybox rm -rf x",
	"su -c 'rm -rf x'",
	"script -c 'rm -rf x' /dev/null",
	"flock /tmp/l rm -rf x",
	"flock /tmp/l -c 'git push -f'",
	"watch -n 1 rm -rf x",
	"parallel rm -rf ::: a b",
	"case x in x) rm -rf x;; esac",
	"f() { rm -rf x; }; f",
	"function f { git reset --hard; }",
	"cat <(rm -rf x)",
	"git -c alias.p='push -f' p",
	"git -c alias.c='!rm -rf x' c",
	"find . -name x -exec rm {} +",
];

describe("irreversibleCommand: the fixed list", () => {
	for (const [kind, commands] of Object.entries(HITS))
		it(`${kind}: every form hits`, () => {
			expect(commands.map((command) => [command, kindOf(command)])).toEqual(
				commands.map((command) => [command, kind]),
			);
		});

	it("ordinary commands do not hit", () => {
		expect(MISSES.filter((command) => kindOf(command) !== undefined)).toEqual([]);
	});

	it("finds the command inside chains, wrappers, prefixes and absolute paths", () => {
		const combined = [
			"ls | xargs rm -rf",
			"cd x && rm -rf build",
			"make; rm -rf build",
			"true || sbatch job.sh",
			"bash -c 'rm -rf build'",
			'sh -lc "cd /x; git push -f"',
			"ssh host \"bash -c 'rm -rf /x'\"",
			"FOO=1 BAR=2 rm -rf build",
			"sudo rm -rf /opt/app",
			"sudo -u root env -i PATH=/bin /bin/rm -rf /opt/app",
			"/bin/rm -rf build",
			"(cd x && rm -rf build)",
			"{ rm -rf build; }",
			"echo $(rm -rf build)",
			"if true; then git reset --hard; fi",
			"timeout 10 scancel 5",
			"eval 'kubectl delete ns x'",
			"\\rm -rf build",
		];
		expect(combined.filter((command) => kindOf(command) === undefined)).toEqual([]);
		expect(irreversibleCommand("cd x && rm -rf build")?.segment).toBe("rm -rf build");
		expect(kindOf("ssh hpc 'git push --force'")).toBe("forcePush");
		expect(kindOf("ssh hpc sbatch job.sh")).toBe("clusterSubmit");
	});

	it("a backslash-newline joins lines; an escaped backslash before the newline does not (T679 review)", () => {
		expect(kindOf("echo a;\\\nrm -rf build")).toBe("deleteFolder");
		expect(kindOf("echo a \\\\\nrm -rf build")).toBe("deleteFolder");
	});

	it("word split removes quotes and escapes", () => {
		expect(shellWords(`a 'b c' "d \\" e" f\\ g $'h'`)).toEqual(["a", "b c", 'd " e', "f g", "h"]);
	});

	it("runs in linear time on 100k-character commands", () => {
		const shapes = {
			longArgs: `rm -rf ${"a".repeat(100_000)}`,
			manySegments: "ls; ".repeat(25_000),
			manyWords: "echo a ".repeat(14_000),
			quotes: `echo ${"'x' ".repeat(25_000)}`,
			unclosed: `rm -rf "${"x".repeat(100_000)}`,
			sshChain: `ssh h '${"ls && ".repeat(16_000)}rm -rf x'`,
		};
		const timings: Record<string, number> = {};
		for (const [name, command] of Object.entries(shapes)) {
			const start = performance.now();
			irreversibleCommand(command);
			timings[name] = Math.round(performance.now() - start);
		}
		console.info(`[T674 perf] ${JSON.stringify(timings)}`);
		expect(Math.max(...Object.values(timings))).toBeLessThan(2000);
	});
});

describe("irreversibleCommand: review bypass forms", () => {
	it("quoting, tabs, heredocs, more wrappers, case/function bodies, process substitution and git -c aliases hit", () => {
		expect(REVIEW_BYPASSES.filter((command) => kindOf(command) === undefined)).toEqual([]);
	});

	it("an unfinished `case` or bare `function` word ends instead of looping", () => {
		expect(kindOf("case $x in\n a) rm -rf x;;\nesac")).toBe("deleteFolder");
		expect(kindOf("function")).toBeUndefined();
	});

	it("ssh option values are not the host: `-p 2222 hpc` runs sbatch on hpc", () => {
		expect(kindOf("ssh -p 2222 -l me hpc sbatch job.sh")).toBe("clusterSubmit");
	});
});
