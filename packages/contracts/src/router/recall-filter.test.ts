import { describe, expect, it } from "vitest";
import { cleanRecallTitles, isNoisyRecallText } from "./recall-filter.ts";

const VALID_TITLES = [
	"Python 环境约定",
	"python3 环境约定",
	"2026-12-24 实验记录",
	"修改 plot.R",
	"R 语言绘图标注规范",
	"Slurm 队列配置",
	"sbatch 队列参数约定",
	"pip 国内镜像源配置",
	"Rscript 绘图字体约定",
	"ssh 集群登录配置",
	"pytest 夹具约定",
	"npm 私有源配置",
	"Update plot.R parameters",
	"Select marker genes for clustering",
	"Import formatting rules for Seurat",
	"Function of TP53 in lung adenocarcinoma",
	"Class imbalance handling strategy",
	"Return policy for batch QC",
	"Let user confirm before overwriting",
	"[2026-12-24] 单细胞批次一记录",
	"[重点] 绘图口径 [已确认]",
];

const NOISY_ENTRIES = [
	"python3 script.py",
	"python3 /Users/alice/中文脚本.py",
	"chmod +x run.sh",
	"cd /tmp && ls",
	"$ npm run build",
	"% git status",
	"NODE_ENV=test pytest tests/",
	"sudo rm -rf /tmp/build",
	"grep -n 错误 app.log",
	"Rscript plot.R",
	"sbatch submit.slurm",
	"```bash\npython3 train.py --epochs 10\n```",
	"~~~\nconst x = 1;\n~~~",
	'{"a": 1, "b": "test"}',
	"[1, 2, 3]",
	'[{"id": 1}]',
	"2026-12-24 10:15:02 INFO worker started",
	"[2026-12-24 10:15:02] INFO worker started",
	"[10:15:02] INFO server listening",
	"10:15:02 ERROR connection refused",
	"Tool observation: bash; re-read original source",
	"import pandas as pd",
	"from pathlib import Path",
	"const x = 1;",
	"def run_qc(df):",
	"SELECT * FROM samples WHERE batch = 1",
	"UPDATE samples SET status = 1 WHERE id = 2",
	"./scripts/run.sh",
	"/Users/alice/run.py",
];

describe("recall-filter", () => {
	it("preserves genuine Chinese and English research/dev memory titles", () => {
		for (const title of VALID_TITLES) {
			expect(isNoisyRecallText(title), `expected valid title to be kept: ${title}`).toBe(false);
		}
		expect(cleanRecallTitles([...VALID_TITLES, VALID_TITLES[0] ?? ""])).toEqual(VALID_TITLES);
	});

	it("filters shell commands, fenced code blocks, bare JSON, code snippets, and timestamped logs", () => {
		for (const entry of NOISY_ENTRIES) {
			expect(isNoisyRecallText(entry), `expected noisy text to be filtered: ${entry}`).toBe(true);
		}
		expect(cleanRecallTitles(NOISY_ENTRIES)).toEqual([]);
	});

	it("runs in strictly linear O(N) time on 100KB adversarial inputs", () => {
		const inputs = [
			" ".repeat(100_000),
			"a ".repeat(50_000),
			`${"A=1 ".repeat(25_000)}hello`,
			"\"'`".repeat(33_334),
			`${"(".repeat(50_000)}${")".repeat(50_000)}`,
			"/a/b/c".repeat(16_667),
			":".repeat(100_000),
			"`".repeat(100_000),
			`{${'"k":"v",'.repeat(12_499)}"z":1}`,
			`{${'"k":"v",'.repeat(12_500)}`,
			`[2026-12-24 10:15:02] ${"x".repeat(100_000)}`,
			"ok\n".repeat(33_333),
			`python ${"arg ".repeat(25_000)}`,
			`${"sudo ".repeat(20_000)}hello`,
			`${"a".repeat(99_990)} && b`,
		];
		for (const input of inputs) {
			const startedAt = performance.now();
			isNoisyRecallText(input);
			expect(performance.now() - startedAt).toBeLessThan(150);
		}
	});
});
