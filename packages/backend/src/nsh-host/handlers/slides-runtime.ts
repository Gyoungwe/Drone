import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { stripBom } from "@gyoungwe/drone-contracts";
import { atomicWriteFile } from "@gyoungwe/drone-contracts/atomic-write";
import type * as proto from "@gyoungwe/drone-contracts/nsh-protocol";
import { droneDir } from "../../storage/drone-dir";
import type { NshHostContext } from "../types";
import { assertNoSymlinkAncestors, isWithinDirectory } from "./settings-guards";
import { type SafeFetchOptions, safeJsonParse } from "./skills-fetch";
import { hasControlChars, sha256Hex } from "./skills-security";
import * as inst from "./slides-runtime-install";
import { assertPathWithinRoots, publicPath } from "./workspace";

export const MAX_SLIDE_TEMPLATE_BYTES = 50 * 1024 * 1024;
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const AGPL_CHECK =
	"import importlib.metadata, importlib.util, re, sys; mods=('fitz','pymupdf','pymupdfb','rapidocr','rapidocr_onnxruntime','flask','werkzeug'); deny={'pymupdf','fitz','pymupdf-fonts','pymupdfb','rapidocr','rapidocr-onnxruntime','flask','werkzeug'}; bad=any(importlib.util.find_spec(m) for m in mods) or any(re.sub(r'[-_.]+','-',(d.metadata.get('Name') or '').lower()) in deny for d in importlib.metadata.distributions()); sys.exit(1 if bad else 0)";
const SAFE_READ = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
const STRIP_ENV_RE = /^(?:PYTHON|PIP_|LD_|DYLD_)/u;

export type SlidesExecFn = (
	file: string,
	args: readonly string[],
	opts?: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number },
) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
export type SlidesRuntimePaths = ReturnType<typeof getSlidesRuntimePaths>;
export interface SlidesRuntimeDeps {
	readonly execImpl?: SlidesExecFn;
	readonly fetchOpts?: SafeFetchOptions;
	readonly platform?: NodeJS.Platform;
	readonly tarLimits?: inst.TarExtractLimits;
}

const fail: (code: string, msg: string) => never = inst.fail;
export function getSlidesRuntimePaths(agentDir: string, platform: NodeJS.Platform = process.platform) {
	const root = resolve(agentDir);
	const skillsRoot = resolve(root, "skills");
	const venvDir = resolve(root, "venvs", inst.PPT_MASTER_SKILL_SLUG);
	const privateDir = resolve(droneDir(root), "slides");
	return {
		skillsRoot,
		skillDir: resolve(skillsRoot, inst.PPT_MASTER_SKILL_SLUG),
		venvDir,
		venvPython: resolve(venvDir, ...(platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"])),
		privateDir,
		lockPath: resolve(privateDir, "upstream-lock.json"),
		filteredReqPath: resolve(privateDir, "requirements.filtered.txt"),
		templatesDir: resolve(privateDir, "templates"),
	} as const;
}

export const defaultSlidesExec: SlidesExecFn = (file, args, opts) =>
	new Promise((done) => {
		const env = opts?.env ?? {
			...Object.fromEntries(
				Object.entries(process.env).filter(
					([k, v]) => v !== undefined && !STRIP_ENV_RE.test(k.toUpperCase()),
				),
			),
			PYTHONDONTWRITEBYTECODE: "1",
		};
		const cfg = { cwd: opts?.cwd, env, timeout: opts?.timeoutMs ?? 60_000, maxBuffer: 4 * 1024 * 1024 };
		execFile(file, [...args], cfg, (err, out, errOut) => {
			const exitCode = !err ? 0 : typeof err.code === "number" ? err.code : 1;
			done({ exitCode, stdout: String(out ?? ""), stderr: String(errOut ?? "") });
		});
	});

export function parseSkillVersion(raw: string): string | undefined {
	const norm = stripBom(raw).replaceAll("\r\n", "\n");
	const end = norm.startsWith("---\n") ? norm.indexOf("\n---", 4) : -1;
	const hit = end > 0 ? /^(?:version|\s+version):\s*(.+)$/mu.exec(norm.slice(4, end))?.[1] : undefined;
	return hit ? hit.trim().replaceAll(/^["']|["']$/gu, "") : undefined;
}

function readUpstreamLock(lockPath: string): inst.SlideUpstreamLock | null {
	try {
		const p = fs.existsSync(lockPath)
			? safeJsonParse<Partial<inst.SlideUpstreamLock>>(fs.readFileSync(lockPath, "utf8"))
			: null;
		return p?.version === 1 ? (p as inst.SlideUpstreamLock) : null;
	} catch {
		return null;
	}
}

async function probeTool(exec: SlidesExecFn, bin: string, arg: string): Promise<proto.SlideRuntimeToolProbe> {
	const res = await exec(bin, [arg], { timeoutMs: 5_000 });
	if (res.exitCode !== 0) return { available: false };
	const version = (res.stdout || res.stderr).trim().split(/\r?\n/u)[0]?.trim();
	return { available: true, ...(version ? { version } : {}), path: bin };
}

const isAgplClean = async (exec: SlidesExecFn, py: string) =>
	(await exec(py, ["-c", AGPL_CHECK], { timeoutMs: 10_000 })).exitCode === 0;
const pickPython = (p: SlidesRuntimePaths, plat?: NodeJS.Platform) =>
	fs.existsSync(p.venvPython) ? p.venvPython : plat === "win32" ? "python" : "python3";

export async function syncSlidesVenv(opts: {
	readonly paths: SlidesRuntimePaths;
	readonly filteredReqSha256: string | null;
	readonly prevFilteredReqSha256: string | null;
	readonly hasPackages: boolean;
	readonly execImpl: SlidesExecFn;
}): Promise<void> {
	const { paths, execImpl: exec } = opts;
	const uv = (args: readonly string[], timeoutMs: number) => exec("uv", args, { timeoutMs });
	const existed = fs.existsSync(paths.venvPython);
	if (!existed) {
		await mkdir(resolve(paths.venvDir, ".."), { recursive: true });
		let res = await uv(["venv", "--python", "3.11", paths.venvDir], 120_000);
		if (res.exitCode !== 0) res = await uv(["venv", paths.venvDir], 120_000);
		if (res.exitCode !== 0) fail("VENV_CREATE_FAILED", `uv venv failed: ${res.stderr || res.stdout}`.trim());
	}
	if (opts.hasPackages && (!existed || opts.prevFilteredReqSha256 !== opts.filteredReqSha256)) {
		const res = await uv(
			["pip", "install", "--python", paths.venvPython, "-r", paths.filteredReqPath],
			300_000,
		);
		if (res.exitCode !== 0)
			fail("VENV_INSTALL_FAILED", `uv pip install failed: ${res.stderr || res.stdout}`.trim());
	}
	if (!(await isAgplClean(exec, paths.venvPython))) {
		await uv(["pip", "uninstall", "--python", paths.venvPython, ...inst.SLIDE_VENV_DENYLIST], 60_000);
		if (!(await isAgplClean(exec, paths.venvPython)))
			fail("AGPL_VIOLATION", "Denylisted package remains in venv");
	}
}

export async function getSlidesRuntimeStatus(
	agentDir: string,
	deps: SlidesRuntimeDeps = {},
): Promise<proto.SlideRuntimeStatus> {
	const paths = getSlidesRuntimePaths(agentDir, deps.platform);
	const exec = deps.execImpl ?? defaultSlidesExec;
	const skillMd = join(paths.skillDir, "SKILL.md");
	const installed = fs.existsSync(skillMd) && !fs.lstatSync(skillMd).isSymbolicLink();
	const [uv, libreOffice, pdftoppm] = await Promise.all([
		probeTool(exec, "uv", "--version"),
		probeTool(exec, "soffice", "--version"),
		probeTool(exec, "pdftoppm", "-v"),
	]);
	const venvExists = fs.existsSync(paths.venvPython);
	const agplClean = venvExists ? await isAgplClean(exec, paths.venvPython) : true;
	let guardStatus: proto.SlideRuntimeStatus["guardStatus"] = installed ? "missing" : "not_installed";
	let guardMessage: string | undefined;
	const guardPath = installed ? inst.findAttributionGuardPath(paths.skillDir) : null;
	if (guardPath) {
		const res = await exec(pickPython(paths, deps.platform), [guardPath], {
			cwd: paths.skillDir,
			timeoutMs: 10_000,
		});
		guardStatus = res.exitCode === 0 ? "ok" : "failed";
		if (res.exitCode !== 0) guardMessage = (res.stderr || res.stdout).trim() || `exit code ${res.exitCode}`;
	}
	const skillVersion = installed ? parseSkillVersion(fs.readFileSync(skillMd, "utf8")) : undefined;
	const installedCommit = readUpstreamLock(paths.lockPath)?.commitSha ?? null;
	return {
		installed,
		skillDir: paths.skillDir,
		...(skillVersion ? { skillVersion } : {}),
		installedCommit,
		latestCommit: null,
		updateAvailable: false,
		guardStatus,
		...(guardMessage ? { guardMessage } : {}),
		venvReady: venvExists && agplClean,
		agplClean,
		uv,
		libreOffice,
		pdftoppm,
		templatesDir: paths.templatesDir,
	};
}

const emit = (
	ctx: NshHostContext,
	phase: proto.SlideRuntimeProgressEvent["phase"],
	percent: number,
	message: string,
) => ctx.emitEvent({ type: "slide_runtime_progress", phase, percent, message });

async function verifyStagedRuntime(
	ctx: NshHostContext,
	stagingDir: string,
	paths: SlidesRuntimePaths,
	prevReqSha: string | null,
	execImpl: SlidesExecFn,
	platform?: NodeJS.Platform,
): Promise<inst.StagedVerifyMeta> {
	emit(ctx, "verifying", 55, "正在校验上游完整性...");
	const guardPath = inst.findAttributionGuardPath(stagingDir);
	if (guardPath) {
		const res = await execImpl(pickPython(paths, platform), [guardPath], {
			cwd: stagingDir,
			timeoutMs: 10_000,
		});
		if (res.exitCode === 78)
			fail(
				"ATTRIBUTION_GUARD_FAILED",
				"演示引擎上游完整性校验未通过（退出码 78），已保留原有可用版本，未发生破坏性覆盖",
			);
		if (res.exitCode !== 0)
			fail("ATTRIBUTION_GUARD_FAILED", `演示引擎完整性校验失败（退出码 ${res.exitCode}）`);
	}
	emit(ctx, "venv", 80, "正在配置隔离 Python 环境（合规过滤 AGPL 依赖）...");
	const reqPath = join(stagingDir, "requirements.txt");
	let reqSha: string | null = null;
	let filteredSha: string | null = null;
	let removed: readonly string[] = [];
	if (fs.existsSync(reqPath)) {
		const rawReq = fs.readFileSync(reqPath, "utf8");
		const filtered = inst.filterRequirementsTxt(rawReq);
		reqSha = sha256Hex(rawReq);
		removed = filtered.removedPackages;
		filteredSha = sha256Hex(filtered.filteredText);
		await atomicWriteFile(paths.filteredReqPath, filtered.filteredText, { mode: 0o600, dirMode: 0o700 });
		await syncSlidesVenv({
			paths,
			filteredReqSha256: filteredSha,
			prevFilteredReqSha256: prevReqSha,
			hasPackages: filtered.keptLines.length > 0,
			execImpl,
		});
	}
	return {
		requirementsSha256: reqSha,
		filteredReqSha256: filteredSha,
		filteredPackages: removed,
		guardPresent: Boolean(guardPath),
	};
}

async function runInstallOrUpgrade(
	ctx: NshHostContext,
	input: proto.SlideRuntimeInstallInput | undefined,
	deps: SlidesRuntimeDeps,
): Promise<proto.SlideRuntimeStatus> {
	const paths = getSlidesRuntimePaths(ctx.agentDir, deps.platform);
	const exec = deps.execImpl ?? defaultSlidesExec;
	const prevReqSha = readUpstreamLock(paths.lockPath)?.filteredReqSha256 ?? null;
	try {
		emit(ctx, "downloading", 15, "正在获取演示引擎上游归档...");
		const archive = await inst.downloadPptMasterArchive(input?.ref, deps.fetchOpts);
		emit(ctx, "extracting", 35, "正在安全解压演示引擎文件...");
		await inst.installPptMasterAtomically({
			skillsRoot: paths.skillsRoot,
			skillDir: paths.skillDir,
			lockPath: paths.lockPath,
			files: inst.extractPptMasterTarGz(archive.buffer, deps.tarLimits),
			ref: archive.ref,
			commitSha: archive.commitSha,
			tarballSha256: archive.tarballSha256,
			onStaged: (dir) => verifyStagedRuntime(ctx, dir, paths, prevReqSha, exec, deps.platform),
		});
		emit(ctx, "ready", 100, "演示引擎准备就绪");
		const status = await getSlidesRuntimeStatus(ctx.agentDir, deps);
		const latest =
			archive.commitSha ??
			(await inst.resolveLatestPptMasterCommit(archive.ref, deps.fetchOpts).catch(() => null));
		return {
			...status,
			latestCommit: latest,
			updateAvailable: Boolean(latest && status.installedCommit && latest !== status.installedCommit),
		};
	} catch (error) {
		emit(ctx, "error", 0, error instanceof Error ? error.message : String(error));
		throw error;
	}
}

export async function listSlidesTemplates(agentDir: string, platform?: NodeJS.Platform) {
	const { templatesDir } = getSlidesRuntimePaths(agentDir, platform);
	if (!fs.existsSync(templatesDir)) return [] as proto.SlideTemplateInfo[];
	await assertNoSymlinkAncestors(templatesDir);
	const entries = await readdir(templatesDir, { withFileTypes: true });
	const out: proto.SlideTemplateInfo[] = [];
	for (const e of entries) {
		if (!e.isFile() || e.isSymbolicLink() || extname(e.name).toLowerCase() !== ".pptx") continue;
		const st = fs.lstatSync(resolve(templatesDir, e.name), { throwIfNoEntry: false });
		if (!st?.isFile() || st.isSymbolicLink()) continue;
		const id = e.name.slice(0, -5);
		out.push({
			id,
			name: e.name,
			relativePath: e.name,
			sizeBytes: st.size,
			updatedAt: Math.trunc(st.mtimeMs),
		});
	}
	return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function importSlidesTemplate(
	ctx: NshHostContext,
	input: proto.SlideImportTemplateInput | undefined,
	platform?: NodeJS.Platform,
): Promise<proto.SlideTemplateInfo> {
	const raw = input?.sourcePath?.trim();
	if (!raw || hasControlChars(raw)) fail("INVALID_ARGS", "Valid .pptx sourcePath required");
	const absSrc = resolve(raw);
	if (extname(absSrc).toLowerCase() !== ".pptx") fail("INVALID_FILE", "Only .pptx templates supported");
	await assertNoSymlinkAncestors(absSrc);
	const src = await publicPath(ctx, await assertPathWithinRoots(absSrc, ctx.workspaceRoots));
	const st = fs.lstatSync(src, { throwIfNoEntry: false });
	if (!st?.isFile() || st.isSymbolicLink()) fail("INVALID_PATH", "Template must be a regular file");
	if (st.size < 4 || st.size > MAX_SLIDE_TEMPLATE_BYTES) fail("FILE_TOO_LARGE", "Template exceeds 50 MiB");
	const fd = fs.openSync(src, SAFE_READ);
	let buf: Buffer;
	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || fst.size > MAX_SLIDE_TEMPLATE_BYTES) fail("FILE_TOO_LARGE", "Template invalid");
		buf = fs.readFileSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	if (buf.byteLength > MAX_SLIDE_TEMPLATE_BYTES || !buf.subarray(0, 4).equals(ZIP_MAGIC))
		fail("INVALID_FILE", "Invalid .pptx archive (missing PK\\x03\\x04 ZIP header)");
	const { templatesDir } = getSlidesRuntimePaths(ctx.agentDir, platform);
	await mkdir(templatesDir, { recursive: true, mode: 0o700 });
	await assertNoSymlinkAncestors(templatesDir);
	const id =
		basename(src, extname(src))
			.toLowerCase()
			.replaceAll(/[^a-z0-9._-]+/gu, "-")
			.replaceAll(/^-+|-+$/gu, "")
			.slice(0, 64) || "template";
	const name = `${id}.pptx`;
	const dest = resolve(templatesDir, name);
	if (!isWithinDirectory(dest, templatesDir) || dest === templatesDir)
		fail("INVALID_PATH", "Template escape");
	await atomicWriteFile(dest, buf, { mode: 0o600, dirMode: 0o700 });
	const fin = fs.lstatSync(dest);
	return { id, name, relativePath: name, sizeBytes: fin.size, updatedAt: Math.trunc(fin.mtimeMs) };
}

export const createSlidesRuntimeHandlers = (ctx: NshHostContext, deps: SlidesRuntimeDeps = {}) => ({
	getRuntimeStatus: () => getSlidesRuntimeStatus(ctx.agentDir, deps),
	installRuntime: (i?: proto.SlideRuntimeInstallInput) => runInstallOrUpgrade(ctx, i, deps),
	upgradeRuntime: (i?: proto.SlideRuntimeInstallInput) => runInstallOrUpgrade(ctx, i, deps),
	listTemplates: () => listSlidesTemplates(ctx.agentDir, deps.platform),
	importTemplate: (i?: proto.SlideImportTemplateInput) => importSlidesTemplate(ctx, i, deps.platform),
});
