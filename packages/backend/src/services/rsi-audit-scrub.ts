import * as fs from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { redactRecall, scrubSecrets } from "@gyoungwe/drone-contracts";
import type { RsiAuditBundle } from "./rsi-audit-scan";

export const RSI_MAX_SCANNED_SESSIONS = 50;
export const RSI_MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
export const RSI_MAX_TOTAL_READ_BYTES = 20 * 1024 * 1024;
export const RSI_MAX_BUNDLE_BYTES = 32 * 1024;
export const RSI_MAX_ERROR_CHARS = 300;
export const RSI_MAX_USER_SAMPLE_CHARS = 240;
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

const escapeRe = (value: string): string => value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

function redactPathsAndSecrets(raw: string, projectRoots: readonly string[]): string {
	let text = scrubSecrets(redactRecall(raw));
	const homes = new Set(
		[homedir(), process.env.HOME, process.env.USERPROFILE].filter((v): v is string => Boolean(v)),
	);
	for (const h of homes) {
		const norm = resolve(h);
		text = text.replaceAll(new RegExp(escapeRe(norm), "gi"), "<HOME>");
		const fwd = norm.replaceAll("\\", "/");
		if (fwd !== norm) text = text.replaceAll(new RegExp(escapeRe(fwd), "gi"), "<HOME>");
	}
	text = text
		.replaceAll(/[A-Za-z]:\\Users\\[^\\\s"'`<>|]+/gi, "<HOME>")
		.replaceAll(/\/(?:Users|home)\/[^/\s"'`<>|]+/g, "<HOME>");
	projectRoots.forEach((root, idx) => {
		if (!root) return;
		text = text.replaceAll(new RegExp(escapeRe(resolve(root)), "gi"), `<PROJECT_${idx + 1}>`);
	});
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip control chars
	return text.replaceAll(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ");
}

export function scrubRsiText(raw: string, limit: number, projectRoots: readonly string[] = []): string {
	const text = redactPathsAndSecrets(raw, projectRoots).replaceAll(/\s+/g, " ").trim();
	return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text;
}

export function scrubRsiMarkdown(raw: string, limit: number, projectRoots: readonly string[] = []): string {
	const text = redactPathsAndSecrets(raw, projectRoots).replaceAll(/\r\n?/g, "\n").trim();
	return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text;
}

export function lstatSafe(target: string): fs.Stats | null {
	try {
		return fs.lstatSync(target);
	} catch {
		return null;
	}
}

export function readBoundedFile(filePath: string, budget: { remaining: number }): string | null {
	const st = lstatSafe(filePath);
	if (
		!st ||
		st.isSymbolicLink() ||
		!st.isFile() ||
		st.size <= 0 ||
		st.size > RSI_MAX_SINGLE_FILE_BYTES ||
		st.size > budget.remaining
	) {
		return null;
	}
	let fd: number;
	try {
		fd = fs.openSync(filePath, READ_FLAGS);
	} catch {
		return null;
	}
	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || fst.size > RSI_MAX_SINGLE_FILE_BYTES || fst.size > budget.remaining) return null;
		const buf = Buffer.allocUnsafe(fst.size);
		let offset = 0;
		while (offset < fst.size) {
			const n = fs.readSync(fd, buf, offset, fst.size - offset, null);
			if (n <= 0) break;
			offset += n;
		}
		budget.remaining = Math.max(0, budget.remaining - offset);
		return buf.subarray(0, offset).toString("utf8");
	} finally {
		fs.closeSync(fd);
	}
}

export function listRecentFiles(
	dir: string,
	ext: string,
	cutoffMs: number,
	recursive: boolean,
): { path: string; mtimeMs: number }[] {
	const st = lstatSafe(dir);
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
	const out: { path: string; mtimeMs: number }[] = [];
	const walk = (cur: string, depth: number) => {
		if (depth > 4) return;
		for (const name of fs.readdirSync(cur)) {
			const full = join(cur, name);
			const fst = lstatSafe(full);
			if (!fst || fst.isSymbolicLink()) continue;
			if (fst.isDirectory() && recursive) walk(full, depth + 1);
			else if (fst.isFile() && name.endsWith(ext) && fst.mtimeMs >= cutoffMs) {
				out.push({ path: full, mtimeMs: fst.mtimeMs });
			}
		}
	};
	walk(dir, 0);
	return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
}

export function serializeAuditBundle(bundle: RsiAuditBundle): string {
	const clone: RsiAuditBundle = structuredClone(bundle);
	const trimLists = [
		clone.anomalies.repeatedToolErrors,
		clone.anomalies.shortUtteranceMisroutes,
		clone.anomalies.compactionReworks,
		clone.anomalies.tokenSpikes,
		clone.anomalies.manualOverrides,
		clone.synthesizedCases,
		clone.verifiedPassRuns,
	];
	let json = JSON.stringify(clone);
	while (Buffer.byteLength(json, "utf8") > RSI_MAX_BUNDLE_BYTES) {
		let trimmed = false;
		for (const list of trimLists) {
			if (list.length > 0) {
				list.pop();
				trimmed = true;
			}
		}
		if (!trimmed) break;
		json = JSON.stringify(clone);
	}
	return json;
}
