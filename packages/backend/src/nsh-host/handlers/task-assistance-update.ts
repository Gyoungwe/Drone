import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, lstatSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { LocalLayaStatusView, LocalLayaUpdateCheckResult, NshHostContext, RpcHandler } from "../types";
import { NshHostError } from "../types";
import { assertNoSymlinkAncestors, isWithinDirectory } from "./settings-guards";
import { fetchSafeHttpsBuffer, type SafeFetchOptions, safeJsonParse } from "./skills-fetch";
import { assertSafeBundleRelativePath, assertUniqueBundlePaths } from "./skills-security";

export const DEFAULT_LAYA_HF_MANIFEST_URL =
	"https://huggingface.co/Gyoungwe/laya-fastbrain-onnx/resolve/main/manifest.json";

const HF_ALLOWED_HOSTS = [
	"huggingface.co",
	"cdn-lfs.hf.co",
	"cdn-lfs-us-1.hf.co",
	"cas-bridge.xethub.hf.co",
] as const;

const HEX_SHA256_RE = /^[0-9a-f]{64}$/iu;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_MANIFEST_FILES = 32;
const MAX_MODEL_FILE_BYTES = 512 * 1024 * 1024;

interface RemoteManifestFile {
	readonly path: string;
	readonly url?: string;
	readonly sha256: string;
	readonly sizeBytes?: number;
}

interface RemoteLayaManifest {
	readonly version: string;
	readonly sha256?: string;
	readonly releaseNotes?: string;
	readonly files?: readonly RemoteManifestFile[];
}

interface CachedDigest {
	readonly mtimeMs: number;
	readonly size: number;
	readonly sha256Short: string;
}

const digestCache = new Map<string, CachedDigest>();

export function clearLocalLayaDigestCache(): void {
	digestCache.clear();
}

async function computeFileSha256(filePath: string): Promise<string> {
	return new Promise((resolveHash, rejectHash) => {
		const hash = createHash("sha256");
		const stream = createReadStream(filePath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", rejectHash);
		stream.on("end", () => resolveHash(hash.digest("hex")));
	});
}

async function readLocalManifest(modelDir: string): Promise<Record<string, unknown> | null> {
	const file = join(modelDir, "manifest.json");
	if (!existsSync(file)) return null;
	try {
		const raw = await readFile(file, "utf8");
		const parsed = safeJsonParse<unknown>(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

async function findPrimaryOnnxFile(modelDir: string): Promise<string | null> {
	const entries = await readdir(modelDir).catch(() => [] as string[]);
	const onnx = entries.filter((name) => name.toLowerCase().endsWith(".onnx")).sort();
	if (onnx.length === 0) return null;
	const preferred = onnx.find((name) => name.toLowerCase() === "model.onnx") ?? onnx[0];
	return preferred ? join(modelDir, preferred) : null;
}

async function computePrimarySha256Short(modelDir: string): Promise<string | null> {
	const onnxPath = await findPrimaryOnnxFile(modelDir);
	if (!onnxPath) return null;
	const info = await stat(onnxPath).catch(() => null);
	if (!info?.isFile()) return null;
	const cached = digestCache.get(onnxPath);
	if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
		return cached.sha256Short;
	}
	const hex = await computeFileSha256(onnxPath);
	const sha256Short = hex.slice(0, 8);
	digestCache.set(onnxPath, { mtimeMs: info.mtimeMs, size: info.size, sha256Short });
	return sha256Short;
}

export async function enrichLocalLayaStatus(status: LocalLayaStatusView): Promise<LocalLayaStatusView> {
	let source: "huggingface" | "local" | null =
		status.source ??
		(status.modelSource === "builtin-hf"
			? "huggingface"
			: status.modelSource === "custom-local"
				? "local"
				: null);
	let installedVersion: string | null = status.installedVersion ?? null;
	let installedSha256Short: string | null = status.installedSha256Short ?? null;

	if (status.modelDir && existsSync(status.modelDir)) {
		const manifest = await readLocalManifest(status.modelDir);
		if (manifest) {
			if (manifest.source === "huggingface" || manifest.source === "local") {
				source = manifest.source;
			}
			if (typeof manifest.version === "string" && manifest.version.trim()) {
				installedVersion = manifest.version.trim();
			}
			if (typeof manifest.sha256 === "string" && manifest.sha256.trim().length >= 8) {
				installedSha256Short = manifest.sha256.trim().toLowerCase().slice(0, 8);
			}
		}
		if (!installedSha256Short) {
			installedSha256Short = await computePrimarySha256Short(status.modelDir);
		}
	}

	return {
		...status,
		source,
		installedVersion,
		installedSha256Short,
	};
}

export interface LocalLayaUpdateOptions {
	readonly manifestUrl?: string;
	readonly fetchOpts?: SafeFetchOptions;
}

function parseRemoteManifest(raw: string): RemoteLayaManifest {
	const parsed = safeJsonParse<Record<string, unknown>>(raw);
	const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
	if (!version) throw new NshHostError("INVALID_RESPONSE", "Remote Laya manifest missing version");
	const sha256 =
		typeof parsed.sha256 === "string" && HEX_SHA256_RE.test(parsed.sha256.trim())
			? parsed.sha256.trim().toLowerCase()
			: undefined;
	const releaseNotes = typeof parsed.releaseNotes === "string" ? parsed.releaseNotes.trim() : undefined;
	let files: RemoteManifestFile[] | undefined;
	if (Array.isArray(parsed.files)) {
		files = [];
		for (const item of parsed.files) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const row = item as Record<string, unknown>;
			const relPath = typeof row.path === "string" ? assertSafeBundleRelativePath(row.path) : "";
			const fileSha = typeof row.sha256 === "string" ? row.sha256.trim().toLowerCase() : "";
			if (!relPath || relPath.toLowerCase() === "manifest.json" || !HEX_SHA256_RE.test(fileSha)) {
				throw new NshHostError("INVALID_RESPONSE", "Invalid file entry in remote Laya manifest");
			}
			files.push({
				path: relPath,
				url: typeof row.url === "string" ? row.url.trim() : undefined,
				sha256: fileSha,
				sizeBytes: typeof row.sizeBytes === "number" ? row.sizeBytes : undefined,
			});
			if (files.length > MAX_MANIFEST_FILES) {
				throw new NshHostError(
					"INVALID_RESPONSE",
					`Remote Laya manifest exceeds ${MAX_MANIFEST_FILES} files`,
				);
			}
		}
		assertUniqueBundlePaths(files.map((f) => f.path));
	}
	return { version, sha256, releaseNotes, files };
}

async function fetchRemoteLayaManifest(options: LocalLayaUpdateOptions): Promise<{
	manifest: RemoteLayaManifest;
	manifestUrl: string;
}> {
	const manifestUrl = options.manifestUrl ?? DEFAULT_LAYA_HF_MANIFEST_URL;
	const { buffer, url } = await fetchSafeHttpsBuffer(manifestUrl, {
		...options.fetchOpts,
		allowedHosts: options.fetchOpts?.allowedHosts ?? [...HF_ALLOWED_HOSTS],
		maxBytes: MAX_MANIFEST_BYTES,
		accept: "application/json",
	});
	return { manifest: parseRemoteManifest(buffer.toString("utf8")), manifestUrl: url };
}

function resolveRemoteSha256Short(manifest: RemoteLayaManifest): string | null {
	if (manifest.sha256) return manifest.sha256.slice(0, 8);
	const onnx = manifest.files?.find((f) => f.path.toLowerCase().endsWith(".onnx")) ?? manifest.files?.[0];
	return onnx ? onnx.sha256.slice(0, 8) : null;
}

async function stageAndVerifyFiles(
	stagingDir: string,
	manifestUrl: string,
	manifest: RemoteLayaManifest,
	options: LocalLayaUpdateOptions,
): Promise<void> {
	const files = manifest.files ?? [];
	if (files.length === 0) {
		throw new NshHostError("INVALID_RESPONSE", "Remote Laya manifest contains no downloadable files");
	}
	const baseUrl = manifestUrl.slice(0, manifestUrl.lastIndexOf("/") + 1);
	await mkdir(stagingDir, { recursive: true, mode: 0o700 });
	for (const file of files) {
		const targetPath = resolve(stagingDir, file.path);
		if (!isWithinDirectory(targetPath, stagingDir)) {
			throw new NshHostError("INVALID_PATH", `Unsafe manifest file path: ${file.path}`);
		}
		await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
		const fileUrl = file.url ?? `${baseUrl}${file.path}`;
		const { buffer } = await fetchSafeHttpsBuffer(fileUrl, {
			...options.fetchOpts,
			allowedHosts: options.fetchOpts?.allowedHosts ?? [...HF_ALLOWED_HOSTS],
			maxBytes: MAX_MODEL_FILE_BYTES,
		});
		const actualSha = createHash("sha256").update(buffer).digest("hex");
		if (actualSha !== file.sha256) {
			throw new NshHostError(
				"CHECKSUM_MISMATCH",
				`SHA-256 mismatch for ${basename(file.path)}: expected ${file.sha256.slice(0, 8)}, got ${actualSha.slice(0, 8)}`,
			);
		}
		await writeFile(targetPath, buffer, { mode: 0o600 });
	}
	const localManifest = {
		version: manifest.version,
		sha256: manifest.sha256 ?? files[0]?.sha256,
		source: "huggingface",
		updatedAt: new Date().toISOString(),
	};
	await writeFile(join(stagingDir, "manifest.json"), `${JSON.stringify(localManifest, null, 2)}\n`, {
		mode: 0o600,
	});
}

async function swapDirWithRollback<T>(
	targetDir: string,
	stagingDir: string,
	onActivate: (dir: string) => Promise<T>,
	onRollback?: () => Promise<void>,
): Promise<T> {
	const parentDir = dirname(targetDir);
	await mkdir(parentDir, { recursive: true, mode: 0o700 });
	await assertNoSymlinkAncestors(parentDir);
	const existingStat = lstatSync(targetDir, { throwIfNoEntry: false });
	if (existingStat?.isSymbolicLink()) {
		throw new NshHostError("INVALID_PATH", "Refusing to overwrite symlink Laya model directory");
	}
	const hadExisting = Boolean(existingStat);
	const backupDir = join(parentDir, `.laya-backup-${randomUUID()}`);
	if (hadExisting) await rename(targetDir, backupDir);
	try {
		await rename(stagingDir, targetDir);
		const result = await onActivate(targetDir);
		if (hadExisting) await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
		return result;
	} catch (error) {
		await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
		if (hadExisting && existsSync(backupDir)) {
			await rename(backupDir, targetDir).catch(() => undefined);
		}
		if (onRollback) await onRollback().catch(() => undefined);
		throw error;
	}
}

export async function checkLocalLayaUpdate(
	ctx: NshHostContext,
	options: LocalLayaUpdateOptions = {},
): Promise<LocalLayaUpdateCheckResult> {
	const rawStatus = ctx.backend.localLaya ? await ctx.backend.localLaya.getStatus() : null;
	const current = rawStatus ? await enrichLocalLayaStatus(rawStatus) : null;
	const { manifest } = await fetchRemoteLayaManifest(options);
	const currentVersion = current?.installedVersion ?? null;
	const currentSha256Short = current?.installedSha256Short ?? null;
	const latestVersion = manifest.version;
	const latestSha256Short = resolveRemoteSha256Short(manifest);
	const updateAvailable =
		!current?.installed ||
		Boolean(latestVersion && currentVersion !== latestVersion) ||
		Boolean(latestSha256Short && currentSha256Short !== latestSha256Short);
	return {
		currentVersion,
		latestVersion,
		currentSha256Short,
		latestSha256Short,
		updateAvailable,
		...(manifest.releaseNotes ? { releaseNotes: manifest.releaseNotes } : {}),
		checkedAt: new Date().toISOString(),
	};
}

export async function updateLocalLayaModel(
	ctx: NshHostContext,
	options: LocalLayaUpdateOptions = {},
): Promise<LocalLayaStatusView> {
	const laya = ctx.backend.localLaya;
	if (!laya) throw new NshHostError("SERVICE_UNAVAILABLE", "Local Laya service is unavailable");
	const current = await enrichLocalLayaStatus(await laya.getStatus());
	const { manifest, manifestUrl } = await fetchRemoteLayaManifest(options);
	const managedDir = join(ctx.agentDir, "drone", "laya", "model");
	const canReuseCurrentDir =
		current.source === "huggingface" &&
		Boolean(current.modelDir) &&
		isWithinDirectory(current.modelDir as string, ctx.agentDir);
	const targetDir = canReuseCurrentDir ? (current.modelDir as string) : managedDir;
	const stagingDir = join(dirname(targetDir), `.laya-stage-${randomUUID()}`);
	const restoreDir =
		current.installed && current.modelDir && existsSync(current.modelDir) ? current.modelDir : null;
	try {
		await stageAndVerifyFiles(stagingDir, manifestUrl, manifest, options);
		const updated = await swapDirWithRollback(
			targetDir,
			stagingDir,
			async (dir) => {
				await laya.dispose?.().catch(() => undefined);
				return laya.importLocalModelDir(dir);
			},
			async () => {
				if (restoreDir && existsSync(restoreDir)) {
					await laya.importLocalModelDir(restoreDir).catch(() => undefined);
				}
			},
		);
		clearLocalLayaDigestCache();
		return enrichLocalLayaStatus({
			...updated,
			source: "huggingface",
			installedVersion: manifest.version,
			installedSha256Short: resolveRemoteSha256Short(manifest),
		});
	} catch (error) {
		await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
		throw error;
	}
}

export async function hotSwapLocalLayaDir(
	ctx: NshHostContext,
	validatedDir: string,
): Promise<LocalLayaStatusView> {
	const laya = ctx.backend.localLaya;
	if (!laya) throw new NshHostError("SERVICE_UNAVAILABLE", "Local Laya service is unavailable");
	const previous = await laya.getStatus();
	const wasInstalled =
		previous.installed && (previous.state === "ready-idle" || previous.state === "running");
	if (wasInstalled) {
		await laya.dispose?.().catch(() => undefined);
	}
	try {
		const next = await laya.importLocalModelDir(validatedDir);
		clearLocalLayaDigestCache();
		return enrichLocalLayaStatus(next);
	} catch (error) {
		if (
			wasInstalled &&
			previous.modelDir &&
			previous.modelDir !== validatedDir &&
			existsSync(previous.modelDir)
		) {
			await laya.importLocalModelDir(previous.modelDir).catch(() => undefined);
		}
		throw error;
	}
}

export function createLocalLayaUpdateHandlers(
	ctx: NshHostContext,
	options: LocalLayaUpdateOptions = {},
): Record<string, RpcHandler> {
	return {
		"settings.checkLocalLayaUpdate": () => checkLocalLayaUpdate(ctx, options),
		"settings.updateLocalLaya": () => updateLocalLayaModel(ctx, options),
	};
}
