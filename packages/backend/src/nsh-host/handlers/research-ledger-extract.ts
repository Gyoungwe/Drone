import { constants, type Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type {
	ResearchLedgerExtractFromSessionResult,
	ResearchLedgerFinding,
	ResearchLedgerNullCheck,
	ResearchLedgerVerdict,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { foldProjectPath } from "../../project/project-path";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import {
	asRecord,
	assertPlainRecord,
	assertProjectTrusted,
	emitLedgerUpdated,
	enrichLedgerSnapshot,
	mapLedgerActionError,
	ownProp,
	type PiInquiryLib,
	type ResearchLedgerActionDeps,
	requirePiInquiryLib,
} from "./research-ledger-actions";
import { type SessionDraftFinding, scanSessionMessagesForDrafts } from "./research-ledger-extract-scan";
import { isInsideDir } from "./research-plans";

const MAX_READ_BYTES = 8 * 1024 * 1024;

function rebaseRelWithinDir(baseDir: string, target: string): string | null {
	const rel = relative(resolve(baseDir), resolve(target));
	if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
	return rel;
}

async function resolveSafeSessionFile(
	rawAgentDir: string,
	sessionFile: string,
): Promise<{ readonly realFile: string; readonly leafStat: Stats }> {
	if (!sessionFile || hasControlChar(sessionFile)) {
		throw new NshHostError("INVALID_PATH", "Invalid session file path");
	}
	const realAgentDir = await realpath(rawAgentDir);
	const rel = rebaseRelWithinDir(realAgentDir, sessionFile) ?? rebaseRelWithinDir(rawAgentDir, sessionFile);
	if (!rel) throw new NshHostError("PATH_OUTSIDE_WORKSPACE", "Session file escapes agent directory");
	const segments = rel.split(sep).filter(Boolean);
	let cursor = realAgentDir;
	let leafStat: Stats | null = null;
	for (let i = 0; i < segments.length; i += 1) {
		cursor = join(cursor, segments[i] as string);
		const info = await lstat(cursor).catch(() => null);
		if (!info || info.isSymbolicLink()) {
			throw new NshHostError("INVALID_PATH", "Session file is missing or traverses a symbolic link");
		}
		if (i < segments.length - 1 && !info.isDirectory()) {
			throw new NshHostError("INVALID_PATH", "Invalid session file parent directory");
		}
		leafStat = info;
	}
	if (!leafStat?.isFile()) {
		throw new NshHostError("INVALID_PATH", "Session file is not a regular file");
	}
	const realFile = await realpath(cursor);
	if (!isInsideDir(realAgentDir, realFile)) {
		throw new NshHostError("PATH_OUTSIDE_WORKSPACE", "Session file escapes agent directory");
	}
	return { realFile, leafStat };
}

async function readTailJsonl(
	realFile: string,
	expectedStat: Stats,
): Promise<{
	readonly messages: Record<string, unknown>[];
	readonly scannedEntries: number;
	readonly truncated: boolean;
}> {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const handle = await open(realFile, flags);
	try {
		const st = await handle.stat();
		if (!st.isFile() || st.dev !== expectedStat.dev || st.ino !== expectedStat.ino) {
			throw new NshHostError("INVALID_PATH", "Session file is not a verified regular file");
		}
		const truncated = st.size > MAX_READ_BYTES;
		const len = truncated ? MAX_READ_BYTES : st.size;
		const startOffset = truncated ? st.size - len : 0;
		const buf = Buffer.alloc(len);
		let totalRead = 0;
		while (totalRead < len) {
			const { bytesRead } = await handle.read(buf, totalRead, len - totalRead, startOffset + totalRead);
			if (bytesRead <= 0) break;
			totalRead += bytesRead;
		}
		let raw = buf.subarray(0, totalRead).toString("utf8");
		if (truncated) raw = raw.includes("\n") ? raw.slice(raw.indexOf("\n") + 1) : "";
		const messages: Record<string, unknown>[] = [];
		let scannedEntries = 0;
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			scannedEntries += 1;
			try {
				const parsed = asRecord(JSON.parse(line));
				const msg = parsed?.type === "message" ? asRecord(parsed.message) : parsed;
				if (msg) messages.push(msg);
			} catch {
				// Skip malformed JSONL lines safely.
			}
		}
		return { messages, scannedEntries, truncated };
	} finally {
		await handle.close();
	}
}

function boundInMemoryMessages(live: readonly unknown[]) {
	const all = live.map(asRecord).filter((m): m is Record<string, unknown> => m !== null);
	const kept: Record<string, unknown>[] = [];
	let bytes = 0;
	let truncated = false;
	for (let i = all.length - 1; i >= 0; i -= 1) {
		const msg = all[i] as Record<string, unknown>;
		const size = Buffer.byteLength(JSON.stringify(msg), "utf8") + 1;
		if (bytes + size > MAX_READ_BYTES) {
			truncated = true;
			break;
		}
		bytes += size;
		kept.push(msg);
	}
	kept.reverse();
	return { messages: kept, scannedEntries: kept.length, truncated };
}

async function readBoundedMessages(ctx: NshHostContext, realProjectDir: string, sessionId: string) {
	const sessions = ctx.backend.sessions;
	if (!sessions) throw new NshHostError("SERVICE_UNAVAILABLE", "Session service is not initialized");
	const meta = sessions.findSessionMeta
		? await sessions.findSessionMeta(sessionId)
		: (await sessions.listAllSessions()).find((m) => m.sessionId === sessionId);
	if (!meta) throw new NshHostError("NOT_FOUND", `Session not found: ${sessionId}`);
	const realCwd = await realpath(meta.cwd).catch(() => null);
	if (
		!realCwd ||
		(foldProjectPath(realCwd) !== foldProjectPath(realProjectDir) && !isInsideDir(realProjectDir, realCwd))
	) {
		throw new NshHostError("PATH_OUTSIDE_WORKSPACE", "Session does not belong to projectDir");
	}
	if (!meta.sessionFile) {
		const live =
			(await sessions.peekSessionMessages?.(sessionId, meta)) ??
			(await sessions.getSessionMessages(sessionId));
		return boundInMemoryMessages(live);
	}
	const { realFile, leafStat } = await resolveSafeSessionFile(ctx.agentDir, meta.sessionFile);
	return readTailJsonl(realFile, leafStat);
}

async function persistDrafts(
	lib: PiInquiryLib,
	dir: string,
	sid: string,
	drafts: readonly SessionDraftFinding[],
	now: string,
) {
	if (drafts.length === 0) {
		const existing = (await lib.readResearchLedger(dir, false)) ?? lib.createEmptyResearchLedger(dir, now);
		return { ledger: existing, addedFindings: 0, addedCitations: 0 };
	}
	const { ledger, result } = await lib.mutateResearchLedger(dir, async (cur) => {
		const keys = new Set(cur.findings.map((f) => f.autoCaptureKey).filter(Boolean));
		const findings: ResearchLedgerFinding[] = [...cur.findings];
		const nullChecks: ResearchLedgerNullCheck[] = [...cur.nullChecks];
		let verdict: ResearchLedgerVerdict = cur.currentVerdict;
		let addedFindings = 0;
		let addedCitations = 0;
		const stamp = lib.createFindingScopeStamp(cur.activeScope, now);
		for (const d of drafts) {
			if (keys.has(d.key)) continue;
			let draftNullCheck: ResearchLedgerNullCheck | undefined;
			if (d.nullCheck) {
				draftNullCheck = { ...d.nullCheck, id: lib.nextLedgerId("N", nullChecks), recordedAt: now };
				nullChecks.push(draftNullCheck);
			}
			const { trackedFiles, fileFreshness } = await lib.collectTrackedDigests(dir, d.paths, now);
			const facts = lib.resolveEvidenceFourFacts({
				verifiedExecution: d.execution,
				fileFreshness: fileFreshness === "stale_file" ? "fresh" : fileFreshness,
				hasTrackedFiles: trackedFiles.length > 0,
				scientificVerdict: d.verdict,
				nullChecks: draftNullCheck ? [draftNullCheck] : [],
				explanation: d.explanation,
			});
			const scripts = d.paths.filter((p) => p.role === "script").map((p) => p.path);
			const figures = d.paths.filter((p) => p.role === "figure").map((p) => p.path);
			findings.push({
				id: lib.nextLedgerId("F", findings),
				claim: d.claim,
				verdictClass: facts.domainCheck === "signal" ? "supported" : "exploratory",
				...(d.statisticalSummary ? { statisticalSummary: d.statisticalSummary } : {}),
				...(scripts.length ? { scriptPaths: scripts } : {}),
				...(figures.length ? { figurePaths: figures } : {}),
				citations: d.citations,
				createdAt: now,
				origin: "session_extract",
				autoCaptureKey: d.key,
				trackedFiles,
				...(stamp ? { scopeStamp: stamp } : {}),
				facts,
			});
			keys.add(d.key);
			addedFindings += 1;
			addedCitations += d.citations.length;
			if (verdict === "not_tested" && d.verdict && d.verdict !== "not_tested") verdict = d.verdict;
		}
		return {
			ledger: {
				...cur,
				schemaVersion: 2,
				currentVerdict: verdict,
				findings,
				nullChecks,
				auditMeta: { ...cur.auditMeta, updatedAt: now, lastSessionId: sid },
			},
			result: { addedFindings, addedCitations },
		};
	});
	return { ledger, ...result };
}

export function createResearchLedgerExtractHandlers(
	ctx: NshHostContext,
	deps: ResearchLedgerActionDeps,
): Record<string, RpcHandler> {
	return {
		"researchLedger.extractFromSession": async (
			raw?: unknown,
		): Promise<ResearchLedgerExtractFromSessionResult> => {
			const rec = assertPlainRecord(raw, "extractFromSession params");
			const realProjectDir = await deps.resolveSafeProjectDir(ctx, ownProp(rec, "projectDir"));
			assertProjectTrusted(ctx, realProjectDir);
			const rawSessionId = ownProp(rec, "sessionId");
			const sessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
			if (!sessionId || sessionId.length > 128 || hasControlChar(sessionId)) {
				throw new NshHostError("INVALID_ARGUMENT", "sessionId must be a non-empty string");
			}
			const lib = await requirePiInquiryLib(ctx.extensionRoots);
			try {
				const { messages, scannedEntries, truncated } = await readBoundedMessages(
					ctx,
					realProjectDir,
					sessionId,
				);
				const now = new Date().toISOString();
				const drafts = scanSessionMessagesForDrafts(messages, sessionId, now);
				const persisted = await persistDrafts(lib, realProjectDir, sessionId, drafts, now);
				const snapshot = await enrichLedgerSnapshot(realProjectDir, persisted.ledger, ctx.extensionRoots);
				if (persisted.addedFindings > 0) {
					deps.ensureWatch(realProjectDir);
					emitLedgerUpdated(ctx, realProjectDir, snapshot);
				}
				return {
					snapshot,
					extractedCount: persisted.addedFindings,
					extractedFindings: persisted.addedFindings,
					extractedCitations: persisted.addedCitations,
					scannedEntries,
					truncated,
				};
			} catch (err) {
				mapLedgerActionError(err);
			}
		},
	};
}
