import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { createWorkspaceHandlers } from "../src/nsh-host/handlers/workspace";
import {
	expandHomeTilde,
	matchesCanonicalOrDarwinAlias,
	unwrapLocalFileUri,
} from "../src/nsh-host/handlers/workspace-path-resolve";
import { MOBILE_WEB_CHAT_JS } from "../src/nsh-host/mobile-gateway/mobile-web-chat";
import { validateReceiptArtifact } from "../src/nsh-host/receipt-projection";
import type { NshHostContext, RpcHandler, WorkspaceEntry } from "../src/nsh-host/types";
import { createProjectRoster } from "../src/project/project-roster";

type WorkspaceListEntry = WorkspaceEntry & { readonly absolutePath?: string };

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

function makeTrust(
	trustedPaths: ReadonlySet<string>,
): NonNullable<NshHostContext["backend"]["projectTrust"]> {
	return {
		read: (cwd: string) => ({
			trusted: trustedPaths.has(cwd),
			decision: trustedPaths.has(cwd),
			source: "store",
			hasProjectResources: false,
		}),
	} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>;
}

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

async function trySymlink(target: string, linkPath: string, type?: "dir" | "file" | "junction") {
	try {
		await symlink(target, linkPath, type);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (process.platform === "win32" && (code === "EPERM" || code === "ENOTSUP" || code === "EACCES")) {
			return false;
		}
		throw error;
	}
}

function runExtractHostFilePaths(text: string): string[] {
	const fn = new Function(`${MOBILE_WEB_CHAT_JS}\nreturn extractHostFilePaths;`) as () => (
		input: string,
	) => string[];
	return fn()(text);
}

it("reads relative, ./, CJK/space, file://, and object-arg paths within trusted workspace and exposes absolutePath in listFiles", async () => {
	const [root, proj, other] = await Promise.all([
		makeTempDir("i576-root-"),
		makeTempDir("i576-proj-"),
		makeTempDir("i576-other-"),
	]);
	const agentDir = join(root, "agent");
	const subDir = join(proj, "中文 目录");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(subDir, { recursive: true })]);
	const filePath = join(subDir, "最终 报告.md");
	await writeFile(filePath, "# 分析完成\n", "utf8");
	await writeFile(join(proj, "README.md"), "root readme\n", "utf8");
	await writeFile(join(other, "sibling.txt"), "sibling\n", "utf8");

	const handlers = createWorkspaceHandlers({
		backend: { projectTrust: makeTrust(new Set([proj, other])) },
		agentDir,
		defaultCwd: proj,
		workspaceRoots: new Set([proj, other]),
		emitEvent: () => undefined,
	});

	expect(await invoke(handlers, "workspace.readFile", "README.md", proj)).toBe("root readme\n");
	expect(await invoke(handlers, "workspace.readFile", "./中文 目录/最终 报告.md", proj)).toBe("# 分析完成\n");
	expect(await invoke(handlers, "workspace.readFile", { path: "中文 目录/最终 报告.md", cwd: proj })).toBe(
		"# 分析完成\n",
	);
	expect(await invoke(handlers, "workspace.readFile", pathToFileURL(filePath).href)).toBe("# 分析完成\n");
	if (process.platform !== "win32") {
		const localhostUri = pathToFileURL(filePath).href.replace(/^file:\/\/\//, "file://localhost/");
		expect(await invoke(handlers, "workspace.readFile", localhostUri)).toBe("# 分析完成\n");
	}
	// Multiple active workspace roots require explicit cwd for relative reads.
	await expect(invoke(handlers, "workspace.readFile", "README.md")).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	// Relative traversal across sibling workspace root is blocked when cwd is specified.
	await expect(
		invoke(handlers, "workspace.readFile", `../${other.split(sep).at(-1)}/sibling.txt`, proj),
	).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});

	const entries = (await invoke(handlers, "workspace.listFiles", proj)) as WorkspaceListEntry[];
	const readmeEntry = entries.find((e) => e.name === "README.md");
	expect(readmeEntry).toMatchObject({
		path: "README.md",
		name: "README.md",
		kind: "file",
		absolutePath: join(proj, "README.md"),
	});
});

it("resolves unique workspace root without cwd and expands ~/ only within trusted boundaries", async () => {
	const [root, proj] = await Promise.all([makeTempDir("i576-uniq-"), makeTempDir("i576-home-proj-")]);
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(proj, "summary.csv"), "k,v\na,1\n", "utf8");
	await writeFile(join(agentDir, "secret.json"), '{"key":"secret"}', "utf8");

	const handlers = createWorkspaceHandlers({
		backend: { projectTrust: makeTrust(new Set([proj])) },
		agentDir,
		defaultCwd: proj,
		workspaceRoots: new Set([proj]),
		emitEvent: () => undefined,
	});

	expect(await invoke(handlers, "workspace.readFile", "./summary.csv")).toBe("k,v\na,1\n");
	expect(await invoke(handlers, "workspace.readFile", "summary.csv")).toBe("k,v\na,1\n");

	// Expand ~/ into a temp directory under homedir only if homedir contains a writable scratch dir; otherwise test helper + rejection.
	const homeReal = await realpath(homedir());
	expect(expandHomeTilde("~/foo/bar.md", homeReal)).toBe(join(homeReal, "foo", "bar.md"));
	expect(expandHomeTilde("~other/foo.md", homeReal)).toBe("~other/foo.md");

	const homeSub = join(homeReal, ".drone-i576-tmp-check");
	if (existsSync(homeReal)) {
		try {
			await mkdir(homeSub, { recursive: true });
			onTestFinished(() => rm(homeSub, { recursive: true, force: true }));
			const homeFile = join(homeSub, "说明.md");
			await writeFile(homeFile, "inside home workspace", "utf8");
			const homeHandlers = createWorkspaceHandlers({
				backend: { projectTrust: makeTrust(new Set([homeSub])) },
				agentDir,
				defaultCwd: homeSub,
				workspaceRoots: new Set([homeSub]),
				emitEvent: () => undefined,
			});
			expect(await invoke(homeHandlers, "workspace.readFile", "~/.drone-i576-tmp-check/说明.md")).toBe(
				"inside home workspace",
			);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "EACCES" && code !== "EPERM" && code !== "EROFS") throw err;
		}
	}

	await expect(invoke(handlers, "workspace.readFile", "~/.ssh/id_rsa")).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	await expect(invoke(handlers, "workspace.readFile", join(agentDir, "secret.json"))).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	await expect(invoke(handlers, "workspace.readFile", "../outside.txt")).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	if (process.platform !== "win32") {
		await expect(invoke(handlers, "workspace.readFile", "/etc/passwd")).rejects.toMatchObject({
			code: "PATH_OUTSIDE_WORKSPACE",
		});
	}
	await expect(
		invoke(handlers, "workspace.readFile", "file://evil.example/etc/passwd"),
	).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	await expect(invoke(handlers, "workspace.readFile", "file:///tmp/a%00b.txt")).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	await expect(invoke(handlers, "workspace.readFile", "file:///tmp/a%2fb.txt")).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	await expect(invoke(handlers, "workspace.readFile", "bad\npath.txt")).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
});

function toDarwinAlias(dir: string): string {
	return process.platform === "darwin" && dir.startsWith("/private/var/")
		? `${dir.slice("/private".length)}/`
		: `${dir}/`;
}

it("normalizes trailing slashes and macOS /var aliases in projects.json while blocking archived, untrusted, and agentDir roots", async () => {
	const [root, other, proj, archivedProj, untrustedProj] = await Promise.all([
		makeTempDir("i576-persist-"),
		makeTempDir("i576-other-p-"),
		makeTempDir("i576-proj-p-"),
		makeTempDir("i576-arch-p-"),
		makeTempDir("i576-untrust-p-"),
	]);
	const agentDir = join(root, "agent");
	await mkdir(join(agentDir, "drone", "nsh"), { recursive: true });
	await Promise.all([
		writeFile(join(proj, "result.txt"), "trusted persisted", "utf8"),
		writeFile(join(archivedProj, "old.txt"), "archived", "utf8"),
		writeFile(join(untrustedProj, "no.txt"), "untrusted", "utf8"),
		writeFile(join(agentDir, "creds.json"), "private", "utf8"),
	]);
	await createProjectRoster({ agentDir, listSessionCwds: async () => [] }).add(proj);
	const savedProjCwd = toDarwinAlias(proj);
	await writeFile(
		join(agentDir, "drone", "nsh", "projects.json"),
		JSON.stringify([
			{ id: "p-1", name: "Proj", cwd: savedProjCwd, archived: false },
			{ id: "p-2", name: "Arch", cwd: toDarwinAlias(archivedProj), archived: true },
			{ id: "p-3", name: "Untrusted", cwd: `${untrustedProj}/`, archived: false },
			{ id: "p-4", name: "Agent", cwd: `${agentDir}/`, archived: false },
		]),
	);
	const handlers = createWorkspaceHandlers({
		backend: { projectTrust: makeTrust(new Set([proj, archivedProj, agentDir])) },
		agentDir,
		defaultCwd: other,
		workspaceRoots: new Set([other]),
		emitEvent: () => undefined,
	});
	expect(await invoke(handlers, "workspace.readFile", "result.txt", savedProjCwd)).toBe("trusted persisted");
	expect(await invoke(handlers, "workspace.readFile", join(savedProjCwd, "result.txt"))).toBe(
		"trusted persisted",
	);
	for (const p of [
		join(archivedProj, "old.txt"),
		join(untrustedProj, "no.txt"),
		join(agentDir, "creds.json"),
	]) {
		await expect(invoke(handlers, "workspace.readFile", p)).rejects.toMatchObject({
			code: "PATH_OUTSIDE_WORKSPACE",
		});
	}
	const nested = createWorkspaceHandlers({
		backend: { projectTrust: makeTrust(new Set([root])) },
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	});
	await expect(invoke(nested, "workspace.readFile", join(agentDir, "creds.json"))).rejects.toMatchObject({
		code: "PRIVATE_PATH",
	});
});

it("blocks symlink escapes and validates darwin alias and Windows file URI helpers", async () => {
	const [root, proj, outside] = await Promise.all([
		makeTempDir("i576-sym-root-"),
		makeTempDir("i576-sym-proj-"),
		makeTempDir("i576-sym-out-"),
	]);
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(outside, "secret.txt"), "outside secret", "utf8");
	const dirLinkType = process.platform === "win32" ? "junction" : "dir";
	const linkedDir = await trySymlink(outside, join(proj, "escape-dir"), dirLinkType);
	const linkedFile = await trySymlink(join(outside, "secret.txt"), join(proj, "escape-file.txt"));
	const handlers = createWorkspaceHandlers({
		backend: { projectTrust: makeTrust(new Set([proj])) },
		agentDir,
		defaultCwd: proj,
		workspaceRoots: new Set([proj]),
		emitEvent: () => undefined,
	});
	if (linkedDir) {
		await expect(invoke(handlers, "workspace.readFile", "escape-dir/secret.txt", proj)).rejects.toMatchObject(
			{ code: "PATH_OUTSIDE_WORKSPACE" },
		);
	}
	if (linkedFile) {
		await expect(invoke(handlers, "workspace.readFile", "escape-file.txt", proj)).rejects.toMatchObject({
			code: "PATH_OUTSIDE_WORKSPACE",
		});
	}
	if (process.platform === "darwin") {
		const fold = (s: string) => s.toLowerCase();
		expect(matchesCanonicalOrDarwinAlias("/var/folders/ab/proj", "/private/var/folders/ab/proj", fold)).toBe(
			true,
		);
		expect(matchesCanonicalOrDarwinAlias("/Users/me/fake/proj", "/Users/me/real/proj", fold)).toBe(false);
	}
	expect(unwrapLocalFileUri("file:///C:/Users/demo/%E4%B8%AD%E6%96%87.md", "win32")).toBe(
		"C:\\Users\\demo\\中文.md",
	);
});

it("extracts CJK, root, ./, ~/, and scientific extensions in mobile-web-chat while filtering globs", () => {
	const msg = [
		"请查看 README.md、summary.csv 和分析结果：中文报告/2026分析_v1.2.xlsx。",
		"补充文件 ./输出/图表.svg 与 ~/论文/初稿.docx 及 slides.pptx、index.html、nb.ipynb、script.R。",
		"忽略通配符 reports/07_*.md、templates/{a,b}.csv、figs/plot?.png、https://evil.example/a.pdf、../secret.md。",
	].join(" ");
	const paths = runExtractHostFilePaths(msg);
	expect(paths).toContain("README.md");
	expect(paths).toContain("summary.csv");
	expect(paths).toContain("中文报告/2026分析_v1.2.xlsx");
	expect(paths).toContain("./输出/图表.svg");
	expect(paths).toContain("~/论文/初稿.docx");
	expect(paths).toContain("slides.pptx");
	expect(paths).toContain("index.html");
	expect(paths).toContain("nb.ipynb");

	const extras = runExtractHostFilePaths("补充 script.R data.xls chart.webp run.sh report.tsv");
	expect(extras).toEqual(["script.R", "data.xls", "chart.webp", "run.sh", "report.tsv"]);

	const globs = runExtractHostFilePaths(
		"不要打开 reports/07_*.md 或 templates/{a,b}.csv 或 templates/{a}.csv 或 figs/plot?.png 或 https://evil.example/a.pdf 或 ../secret.md",
	);
	expect(globs).toEqual([]);
	expect(runExtractHostFilePaths("Did you open README.md?")).toEqual(["README.md"]);
});

it("validates ./, CJK/space, and local file:// artifacts in receipt-projection while blocking escapes and sensitive hidden segments", async () => {
	const [proj, other] = await Promise.all([makeTempDir("i576-rcpt-"), makeTempDir("i576-rcpt-other-")]);
	const reportDir = join(proj, "中文 目录");
	await Promise.all([
		mkdir(reportDir, { recursive: true }),
		mkdir(join(proj, ".git"), { recursive: true }),
		mkdir(join(proj, ".ssh"), { recursive: true }),
		mkdir(join(proj, ".pi"), { recursive: true }),
	]);
	const reportFile = join(reportDir, "结果 报告.md");
	await writeFile(reportFile, "# ok\n", "utf8");
	await writeFile(join(proj, ".env"), "SECRET=1\n", "utf8");
	await writeFile(join(proj, ".git", "config"), "git", "utf8");
	await writeFile(join(proj, ".ssh", "id_rsa"), "ssh", "utf8");
	await writeFile(join(proj, ".pi", "settings.json"), "pi", "utf8");
	await writeFile(join(other, "outside.md"), "outside", "utf8");
	const dirLinkType = process.platform === "win32" ? "junction" : "dir";
	const linkedDir = await trySymlink(other, join(proj, "escape-dir"), dirLinkType);

	expect(validateReceiptArtifact({ path: "./中文 目录/结果 报告.md", kind: "report" }, proj)).toEqual([
		{ path: "中文 目录/结果 报告.md", kind: "report" },
	]);
	expect(validateReceiptArtifact({ path: "中文 目录/结果 报告.md", summary: "中文摘要" }, proj)).toEqual([
		{ path: "中文 目录/结果 报告.md", summary: "中文摘要" },
	]);
	expect(validateReceiptArtifact({ path: pathToFileURL(reportFile).href }, proj)).toEqual([
		{ path: "中文 目录/结果 报告.md" },
	]);
	if (process.platform !== "win32") {
		const localhostUri = pathToFileURL(reportFile).href.replace(/^file:\/\/\//, "file://localhost/");
		expect(validateReceiptArtifact({ path: localhostUri }, proj)).toEqual([
			{ path: "中文 目录/结果 报告.md" },
		]);
	}

	const rejected = [
		"../outside.md",
		join(other, "outside.md"),
		pathToFileURL(join(other, "outside.md")).href,
		"file://evil.example/etc/passwd",
		`file://${process.platform === "win32" ? "/" : ""}${proj.replaceAll("\\", "/")}/%2e%2e/outside.md`,
		".env",
		"./.env",
		".git/config",
		".ssh/id_rsa",
		".pi/settings.json",
		"bad\nname.txt",
		"bad\u200bname.txt",
		"bad\u202ename.txt",
		"C:/secret.txt",
		"..\\secret.txt",
		"https://evil.example/a.md",
		...(linkedDir ? ["escape-dir/outside.md"] : []),
	];
	for (const badPath of rejected) {
		expect(validateReceiptArtifact({ path: badPath }, proj)).toEqual([]);
	}
});
