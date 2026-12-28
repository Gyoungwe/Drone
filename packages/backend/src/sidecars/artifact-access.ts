import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import {
	assertNoSymlinkAncestors,
	assertNotProtectedDir,
	isWithinDirectory,
} from "../nsh-host/handlers/settings-guards";
import { NshHostError } from "../nsh-host/types";

const ARTIFACT_ID_PATTERN = /^art_[0-9a-f]{32}$/u;
export const DEFAULT_MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
	".pdf": "application/pdf",
	".csv": "text/csv; charset=utf-8",
	".tsv": "text/tab-separated-values; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".svg": "image/svg+xml",
};

export interface RegisteredArtifactMeta {
	readonly artifactId: string;
	readonly projectCwd: string;
	readonly canonicalPath: string;
	readonly filename: string;
	readonly mimeType: string;
	readonly label?: string;
}

export interface ArtifactReadResult {
	readonly artifactId: string;
	readonly filename: string;
	readonly mimeType: string;
	readonly size: number;
	readonly content: Buffer;
}

function inferMimeType(filePath: string, override?: string): string {
	const cleaned = override?.trim();
	if (cleaned && !hasControlChar(cleaned, { includeLineSeparators: true })) return cleaned;
	return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

async function resolveSafeProjectFile(
	projectCwd: string,
	rawFilePath: string,
): Promise<{
	readonly canonicalProject: string;
	readonly canonicalFile: string;
	readonly size: number;
}> {
	if (!projectCwd?.trim() || !rawFilePath?.trim()) {
		throw new NshHostError("INVALID_PATH", "Project root and file path are required");
	}
	const resolvedProject = resolve(projectCwd);
	await assertNoSymlinkAncestors(resolvedProject);
	const canonicalProject = await realpath(resolvedProject);
	assertNotProtectedDir(canonicalProject);

	const resolvedFile = resolve(canonicalProject, rawFilePath);
	await assertNoSymlinkAncestors(resolvedFile);
	const info = await lstat(resolvedFile).catch(() => null);
	if (!info?.isFile() || info.isSymbolicLink()) {
		throw new NshHostError("INVALID_PATH", "Artifact target must be a regular file");
	}
	const canonicalFile = await realpath(resolvedFile);
	assertNotProtectedDir(canonicalFile);
	if (!isWithinDirectory(canonicalFile, canonicalProject)) {
		throw new NshHostError("FORBIDDEN", "Artifact file escapes project boundary");
	}
	return { canonicalProject, canonicalFile, size: info.size };
}

/**
 * Maps pre-approved project files to opaque `artifactId` handles.
 * Browser clients never submit filesystem paths; every read re-verifies project ownership and symlink safety.
 */
export class ArtifactAccessRegistry {
	private readonly maxBytes: number;
	private readonly entries = new Map<string, RegisteredArtifactMeta>();

	constructor(maxBytes = DEFAULT_MAX_ARTIFACT_BYTES) {
		this.maxBytes = maxBytes;
	}

	async registerFile(options: {
		readonly projectCwd: string;
		readonly filePath: string;
		readonly mimeType?: string;
		readonly label?: string;
	}): Promise<RegisteredArtifactMeta> {
		const { canonicalProject, canonicalFile, size } = await resolveSafeProjectFile(
			options.projectCwd,
			options.filePath,
		);
		if (size > this.maxBytes) {
			throw new NshHostError("PAYLOAD_TOO_LARGE", `Artifact exceeds max size of ${this.maxBytes} bytes`);
		}
		const artifactId = `art_${randomBytes(16).toString("hex")}`;
		const meta: RegisteredArtifactMeta = {
			artifactId,
			projectCwd: canonicalProject,
			canonicalPath: canonicalFile,
			filename: basename(canonicalFile),
			mimeType: inferMimeType(canonicalFile, options.mimeType),
			...(options.label?.trim() ? { label: options.label.trim() } : {}),
		};
		this.entries.set(artifactId, meta);
		return meta;
	}

	getMetadata(artifactId: string): RegisteredArtifactMeta | undefined {
		if (!ARTIFACT_ID_PATTERN.test(artifactId)) return undefined;
		return this.entries.get(artifactId);
	}

	async readArtifact(
		artifactId: string,
		expectedProjectCwd: string | undefined,
	): Promise<ArtifactReadResult> {
		if (!ARTIFACT_ID_PATTERN.test(artifactId)) {
			throw new NshHostError("NOT_FOUND", "Unknown artifact handle");
		}
		const meta = this.entries.get(artifactId);
		if (!meta) {
			throw new NshHostError("NOT_FOUND", "Unknown artifact handle");
		}
		if (!expectedProjectCwd?.trim()) {
			throw new NshHostError("FORBIDDEN", "Project context is required to read artifact");
		}
		const expectedCanonical = await realpath(resolve(expectedProjectCwd)).catch(() => null);
		if (!expectedCanonical || expectedCanonical !== meta.projectCwd) {
			throw new NshHostError("FORBIDDEN", "Artifact does not belong to the active project");
		}
		// Re-verify symlink safety and file bounds at read time.
		const { canonicalFile, size } = await resolveSafeProjectFile(meta.projectCwd, meta.canonicalPath);
		if (canonicalFile !== meta.canonicalPath) {
			throw new NshHostError("FORBIDDEN", "Artifact path changed unexpectedly");
		}
		if (size > this.maxBytes) {
			throw new NshHostError("PAYLOAD_TOO_LARGE", `Artifact exceeds max size of ${this.maxBytes} bytes`);
		}
		const handle = await open(canonicalFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		let content: Buffer;
		try {
			const fdStat = await handle.stat();
			if (!fdStat.isFile()) {
				throw new NshHostError("INVALID_PATH", "Artifact target must be a regular file");
			}
			if (fdStat.size > this.maxBytes) {
				throw new NshHostError("PAYLOAD_TOO_LARGE", `Artifact exceeds max size of ${this.maxBytes} bytes`);
			}
			const chunks: Buffer[] = [];
			let total = 0;
			const buf = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, this.maxBytes)));
			for (;;) {
				const { bytesRead } = await handle.read(buf, 0, buf.length, null);
				if (bytesRead === 0) break;
				total += bytesRead;
				if (total > this.maxBytes) {
					throw new NshHostError("PAYLOAD_TOO_LARGE", `Artifact exceeds max size of ${this.maxBytes} bytes`);
				}
				chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
			}
			content = Buffer.concat(chunks, total);
		} finally {
			await handle.close();
		}
		return {
			artifactId: meta.artifactId,
			filename: meta.filename,
			mimeType: meta.mimeType,
			size: content.length,
			content,
		};
	}

	clear(): void {
		this.entries.clear();
	}
}
