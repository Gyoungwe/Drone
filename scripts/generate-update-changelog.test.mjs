import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	buildCompactNotes,
	buildRollingNotes,
	MAX_ENTRIES,
	MAX_JSON_BYTES,
	MAX_NOTES_BYTES,
	mergeAndTrimChangelog,
	parseArgs,
	parseBilingualReleaseBody,
	readRepoCommits,
	runCli,
	safeJsonParse,
	sanitizeMarkdown,
} from "./generate-update-changelog.mjs";

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.com",
};

function initTempGitRepo(commits) {
	const dir = mkdtempSync(join(tmpdir(), "drone-changelog-git-"));
	const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: GIT_ENV }).trim();
	git("init", "-q");
	const shas = commits.map((msg, idx) => {
		writeFileSync(join(dir, `f${idx}.txt`), `${idx}\n`, "utf8");
		git("add", ".");
		git("commit", "-q", "-m", msg);
		return git("rev-parse", "HEAD");
	});
	return { dir, shas };
}

test("buildRollingNotes filters noise, groups commits, strips IDs, and falls back when empty", () => {
	const { notesZh, notesEn } = buildRollingNotes(
		[
			"chore(release): bump version",
			"ci: update cache",
			"test(backend): add unit test",
			"docs: update README",
			"style: format files",
			"build: tweak bundler",
			"Merge pull request #709 from Gyoungwe/main",
			"feat(harness,backend): strict tool gate (Item #627 Wave 1 M3A+M4) (#708)",
			"fix(updater): retry macOS relaunch on -600 [T762] (#711)",
			"perf(recall): speed up hybrid search (I627 Wave 2)",
			"refactor(host): simplify slot staging",
		],
		["feat(ui): artifact preview zoom/pan (Item #622 B) (#77)", "ui: refine sidebar update pill spacing"],
	);
	assert.match(notesZh, /### 能力增强\n- strict tool gate/);
	assert.match(notesZh, /### 问题修复与性能优化\n- retry macOS relaunch on -600\n- speed up hybrid search/);
	assert.match(
		notesZh,
		/### 体验与界面优化\n- simplify slot staging\n- artifact preview zoom\/pan\n- refine sidebar update pill/,
	);
	assert.match(notesEn, /### Enhancements\n- strict tool gate/);
	assert.match(notesEn, /### Fixes & Performance\n- retry macOS relaunch on -600/);
	assert.match(notesEn, /### UI & Experience\n- simplify slot staging/);
	assert.doesNotMatch(notesZh, /Item #627|#708|T762|I627|bump version|README|Merge pull/);

	const empty = buildRollingNotes(["chore: noop", "docs: typo", "Merge branch 'main'"], []);
	assert.match(empty.notesZh, /常规稳定性维护/);
	assert.match(empty.notesEn, /Routine stability improvements/);
});

test("readRepoCommits reads prevSha..HEAD and falls back to last 10 commits when prevSha is missing", () => {
	const msgs = Array.from({ length: 12 }, (_, i) => `feat: commit ${i + 1}`);
	const { dir, shas } = initTempGitRepo(msgs);
	try {
		assert.deepEqual(readRepoCommits(dir, shas[9]), ["feat: commit 12", "feat: commit 11"]);
		assert.deepEqual(readRepoCommits(dir, shas[11]), []);
		const unknown = readRepoCommits(dir, "deadbeef1234567890abcdef1234567890abcdef");
		assert.equal(unknown.length, 10);
		assert.equal(unknown[0], "feat: commit 12");
		assert.equal(unknown[9], "feat: commit 3");
		assert.equal(readRepoCommits(dir, "").length, 10);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("mergeAndTrimChangelog caps at 30 entries, <=256 KiB JSON, and <=2 KiB compact notes", () => {
	const ts = "2026-12-25T00:00:00.000Z";
	const existing = {
		schemaVersion: 1,
		channel: "rolling",
		entries: Array.from({ length: 35 }, (_, i) => ({
			version: "0.43.0",
			seq: 1000 - i,
			publishedAt: ts,
			notesZh: `条目 ${i}`,
			notesEn: `Entry ${i}`,
		})),
	};
	const capped = mergeAndTrimChangelog(
		existing,
		{ version: "0.43.0", seq: 1001, publishedAt: ts, notesZh: "最新", notesEn: "Latest" },
		"rolling",
	);
	assert.equal(capped.entries.length, MAX_ENTRIES);
	assert.equal(capped.entries[0].seq, 1001);
	assert.equal(capped.entries[MAX_ENTRIES - 1].seq, 1000 - (MAX_ENTRIES - 2));

	const bigZh = "更新说明测试".repeat(3000);
	const heavy = {
		schemaVersion: 1,
		channel: "stable",
		entries: Array.from({ length: 10 }, (_, i) => ({
			version: `0.42.${i}`,
			publishedAt: ts,
			notesZh: bigZh,
			notesEn: "a".repeat(20000),
		})),
	};
	const trimmed = mergeAndTrimChangelog(
		heavy,
		{ version: "0.43.0", publishedAt: ts, notesZh: bigZh, notesEn: "New release" },
		"stable",
	);
	assert.ok(Buffer.byteLength(`${JSON.stringify(trimmed, null, 2)}\n`, "utf8") <= MAX_JSON_BYTES);
	assert.equal(trimmed.entries[0].version, "0.43.0");
	assert.ok(trimmed.entries.length < 11);

	const compact = buildCompactNotes({
		version: "0.43.0",
		seq: 1766892410,
		commitSha: "16dca02da8ab",
		nshCommitSha: "82a12b6c41ef",
		notesZh: "中文摘要内容".repeat(400),
	});
	assert.ok(Buffer.byteLength(compact, "utf8") <= MAX_NOTES_BYTES);
	assert.ok(!compact.includes("\uFFFD"));
});

test("parseBilingualReleaseBody extracts <details lang='zh-CN'>, handles pure Chinese, and strips HTML", () => {
	const bilingual = [
		"<!-- English release notes -->",
		"### Enhancements",
		"- Silky background auto-update",
		'<script>alert("xss")</script>',
		'<iframe src="https://evil.example"></iframe>',
		"[click](javascript:alert(1))",
		'<details lang="zh-CN"><summary>中文</summary>',
		"### 能力增强",
		"- 丝滑后台自动更新",
		'<img src=x onerror="alert(1)">',
		"</details>",
	].join("\n");
	const parsed = parseBilingualReleaseBody(bilingual);
	assert.match(parsed.notesEn, /### Enhancements\n- Silky background auto-update/);
	assert.doesNotMatch(parsed.notesEn, /能力增强|<script|<iframe|javascript:|<!--/);
	assert.match(parsed.notesZh, /### 能力增强\n- 丝滑后台自动更新/);
	assert.doesNotMatch(parsed.notesZh, /<summary|<img|onerror|Enhancements/);

	const zhOnly = parseBilingualReleaseBody("### 更新亮点\n- 修复若干已知问题\n<script>bad()</script>");
	assert.equal(zhOnly.notesZh, "### 更新亮点\n- 修复若干已知问题");
	assert.equal(zhOnly.notesEn, zhOnly.notesZh);
});

test("safeJsonParse and mergeAndTrimChangelog are immune to prototype pollution", () => {
	const malicious =
		'{"__proto__":{"polluted":true},"constructor":{"prototype":{"evil":1}},"entries":[{"version":"0.42.0","__proto__":{"bad":1},"notesZh":"ok","notesEn":"ok"}]}';
	const parsed = safeJsonParse(malicious);
	assert.equal({}.polluted, undefined);
	assert.equal({}.evil, undefined);
	const merged = mergeAndTrimChangelog(
		parsed,
		{ version: "0.43.0", publishedAt: "2026-12-26T00:00:00.000Z", notesZh: "新版本", notesEn: "New" },
		"stable",
	);
	assert.equal({}.polluted, undefined);
	assert.equal(merged.entries.length, 2);
	assert.equal(Object.hasOwn(merged.entries[1], "__proto__"), false);
});

test("runCli supports rolling and stable modes end-to-end", () => {
	const tmp = mkdtempSync(join(tmpdir(), "drone-changelog-cli-"));
	const { dir: droneDir } = initTempGitRepo(["feat(core): add silky updater (#712)", "chore: lint"]);
	const { dir: nshDir } = initTempGitRepo(["feat(ui): add update modal (#78)"]);
	try {
		const hotOut = join(tmp, "hot-changelog.json");
		const notesOut = join(tmp, "notes.md");
		const rollingArgs = [
			"--mode",
			"rolling",
			"--version",
			"0.43.0",
			"--seq",
			"1766892410",
			"--drone-dir",
			droneDir,
			"--nsh-dir",
			nshDir,
			"--out",
			hotOut,
			"--notes-out",
			notesOut,
		];
		runCli(parseArgs(rollingArgs));
		const hotDoc = JSON.parse(readFileSync(hotOut, "utf8"));
		assert.equal(hotDoc.channel, "rolling");
		assert.match(hotDoc.entries[0].notesZh, /add silky updater/);
		assert.match(hotDoc.entries[0].notesZh, /add update modal/);
		assert.match(readFileSync(notesOut, "utf8"), /Rolling hot-update seq 1766892410/);

		const bodyFile = join(tmp, "v0.43.0.md");
		const body =
			'### Highlights\n- Fast\n<details lang="zh-CN"><summary>中文</summary>\n### 亮点\n- 快速\n</details>\n';
		writeFileSync(bodyFile, body);
		const stableOut = join(tmp, "release-notes.json");
		runCli(
			parseArgs(["--mode", "stable", "--version", "0.43.0", "--body-file", bodyFile, "--out", stableOut]),
		);
		const stableDoc = JSON.parse(readFileSync(stableOut, "utf8"));
		assert.equal(stableDoc.channel, "stable");
		assert.equal(stableDoc.entries[0].notesZh, "### 亮点\n- 快速");
		assert.equal(stableDoc.entries[0].notesEn, "### Highlights\n- Fast");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
		rmSync(droneDir, { recursive: true, force: true });
		rmSync(nshDir, { recursive: true, force: true });
	}
});

test("sanitizeMarkdown blocks tag recombination, obfuscated or non-https links, and stays idempotent", () => {
	const attacks = [
		"<<a>img src=x onerror=alert(1)>",
		"<scr<b>ipt>alert(1)</scr<b>ipt>",
		"[x](<javascript:alert(1)>)",
		"<javascript:alert(1)>",
		"[x](&#106;avascript:alert(1))",
		"[x](javascript&colon;alert(1))",
		"[x][1]\n\n[1]: javascript:alert(1)",
		"[](javascript:alert(1))",
		"[a [b] c](javascript:alert(1))",
		"[x](javascript\\:alert(1))",
		"[x](ms-msdt:/id PCWDiagnostic)",
		"[x](data:text/html,hi)",
	];
	for (const input of attacks) {
		const out = sanitizeMarkdown(input);
		assert.doesNotMatch(out, /<[a-z/]/i, input);
		assert.doesNotMatch(
			out,
			/\]\(\s*<?(?!https:)[a-z][\w+.\\-]*:|^\s*\[[^\]]*\]:\s*[a-z]+:|&#|&colon;/im,
			input,
		);
		assert.equal(sanitizeMarkdown(out), out, `not idempotent: ${input}`);
	}
	assert.equal(
		sanitizeMarkdown("[docs](https://example.com/a) &amp; `a < b`"),
		"[docs](https://example.com/a) &amp; `a < b`",
	);
});

test("sanitizeMarkdown, cleanCommitSubject and parseBilingualReleaseBody run in linear time", () => {
	const n = 120_000;
	const inputs = [
		`<a${" ".repeat(n)}`,
		"<!--".repeat(n / 4),
		"[".repeat(n),
		`<script${"<script".repeat(n / 7)}`,
	];
	const started = performance.now();
	for (const input of inputs) sanitizeMarkdown(input);
	buildRollingNotes([`feat: a${"-".repeat(n)}b`], []);
	parseBilingualReleaseBody(
		`<details ${"lang=zh-cn ".repeat(n / 11)}${'<details lang="zh-CN">'.repeat(n / 22)}`,
	);
	assert.ok(performance.now() - started < 1500, "pathological inputs must not backtrack quadratically");
});
