import { describe, expect, it } from "vitest";
import { validateRemoteDirPath, validateRemoteFilePath } from "./remote-path";

describe("validateRemoteDirPath", () => {
	it("accepts valid absolute and home-relative directory paths", () => {
		expect(validateRemoteDirPath("/")).toBe("/");
		expect(validateRemoteDirPath("/data/project-1/")).toBe("/data/project-1");
		expect(validateRemoteDirPath("~")).toBe("~/");
		expect(validateRemoteDirPath("~/")).toBe("~/");
		expect(validateRemoteDirPath("~/scratch/run_01/")).toBe("~/scratch/run_01");
	});

	it("rejects empty, oversized, relative, traversal, ~otheruser, control, and shell metacharacter paths", () => {
		const invalid = [
			"",
			"   ",
			`/${"a".repeat(1025)}`,
			"relative/dir",
			"~otheruser/work",
			"~root",
			"/data/../etc",
			"~/work/./sub",
			"/data/a\0b",
			"/data/a\nb",
			"/data/work\n",
			"\r/data/work",
			"/data/work\r\n",
			"/data/work\t",
			"/data/work\u0085evil",
			"/data/work\u009b31m",
			"/data/work\u2028injected",
			"/data/work\u2029injected",
			"/data/work\u202etxt",
			"/data/\ufeffwork",
			"-oProxyCommand=id",
			"../etc",
			"a/../b",
			"/data/..",
			"~/..",
			"/data/$(whoami)",
			"/data/`id`",
			"/data/a;rm -rf /",
			"/data/a|cat",
			"/data/a&bg",
			"/data/a>out",
			"/data/a'quote",
			'/data/a"quote',
			"/data/a*glob",
			"/data/a#comment",
		];
		for (const input of invalid) {
			expect(() => validateRemoteDirPath(input), `expected reject: ${JSON.stringify(input)}`).toThrow();
		}
	});
});

describe("validateRemoteFilePath", () => {
	it("accepts valid regular file paths and rejects directory targets", () => {
		expect(validateRemoteFilePath("/data/results/summary.tsv")).toBe("/data/results/summary.tsv");
		expect(validateRemoteFilePath("~/work/plot.png")).toBe("~/work/plot.png");
		expect(() => validateRemoteFilePath("/")).toThrow();
		expect(() => validateRemoteFilePath("~/")).toThrow();
		expect(() => validateRemoteFilePath("/data/dir/")).toThrow();
		expect(() => validateRemoteFilePath("~otheruser/file.txt")).toThrow();
		expect(() => validateRemoteFilePath("/data/../secret.txt")).toThrow();
	});
});
