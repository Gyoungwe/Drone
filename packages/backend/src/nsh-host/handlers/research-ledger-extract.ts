import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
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
	assertProjectTrusted,
	emitLedgerUpdated,
	enrichLedgerSnapshot,
	mapLedgerActionError,
	type PiInquiryLib,
	type ResearchLedgerActionDeps,
	requirePiInquiryLib,
} from "./research-ledger-actions";
import { type SessionDraftFinding, scanSessionMessagesForDrafts } from "./research-ledger-extract-scan";
import { isInsideDir } from "./research-plans";

const MAX_READ_BYTES = 8 * 1024 * 1024;

async function readTailJsonl(realFile: string): Promise<{
	readonly messages: Record<string, unknown>[];
	readonly scannedEntries: number;
	readonly truncated: boolean;
}> {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const handle = await open(realFile, flags);
	try {
		const st = await handle.stat();
		if (!st.isFile()) throw new NshHostError("INVALID_PATH", "Session file is not a regular file");
		const truncated = st.size > MAX_READ_BYTES;
		const len = truncated ? MAX_READ_BYTES : st.size;
		const buf = Buffer.allocUnsafe(len);
		await handle.read(buf, 0, len, truncated ? st.size - len : 0);
		let raw = buf.toString("utf8");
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
		const messages = live.map(asRecord).filter((m): m is Record<string, unknown> => m !== null);
		return { messages, scannedEntries: messages.length, truncated: false };
	}
	const realAgentDir = await realpath(ctx.agentDir);
	const stLink = await lstat(meta.sessionFile).catch(() => null);
	if (!stLink || stLink.isSymbolicLink()) {
		throw new NshHostError("INVALID_PATH", "Session file is missing or is a symbolic link");
	}
	const realFile = await realpath(meta.sessionFile);
	if (!isInsideDir(realAgentDir, realFile)) {
		throw new NshHostError("PATH_OUTSIDE_WORKSPACE", "Session file escapes agent directory");
	}
	return readTailJsonl(realFile);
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
			if (d.nullCheck) {
				nullChecks.push({ ...d.nullCheck, id: lib.nextLedgerId("N", nullChecks), recordedAt: now });
			}
			const { trackedFiles, fileFreshness } = await lib.collectTrackedDigests(dir, d.paths, now);
			const facts = lib.resolveEvidenceFourFacts({
				verifiedExecution: d.execution,
				fileFreshness: fileFreshness === "stale_file" ? "fresh" : fileFreshness,
				hasTrackedFiles: trackedFiles.length > 0,
				scientificVerdict: d.verdict,
				nullChecks,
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
			const rec = asRecord(raw);
			if (!rec) throw new NshHostError("INVALID_ARGUMENT", "extractFromSession params must be an object");
			const realProjectDir = await deps.resolveSafeProjectDir(ctx, rec.projectDir);
			assertProjectTrusted(ctx, realProjectDir);
			const sessionId = typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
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
