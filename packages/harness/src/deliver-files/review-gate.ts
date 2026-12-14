import { createHash } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { EventBus } from "@earendil-works/pi-coding-agent";

export const PI_BOTS_HANDOFF_QUERY_CHANNEL = "pi-bots:handoff.query/v1" as const;
export const PI_BOTS_HANDOFF_VERIFY_CHANNEL = "pi-bots:handoff.verify/v1" as const;

interface PiBotsHandoffQueryReply {
	found?: boolean;
	handoff?: {
		id?: string;
		runId?: string;
		botId?: string;
		bundledReview?: boolean;
		verdict?: string;
		signature?: string;
		signatureKeyId?: string;
		reviewedFiles?: Array<{ path?: string; sha256?: string }>;
	};
	signed?: boolean;
	signatureValid?: boolean;
	filesUnchanged?: boolean;
	changedFiles?: string[];
	note?: string;
}

interface ReviewFileIdentity {
	requestedPath: string;
	canonicalPath: string;
}

function sameAbsolutePath(left: string, right: string): boolean {
	const normalizedLeft = resolve(left);
	const normalizedRight = resolve(right);
	return process.platform === "win32"
		? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
		: normalizedLeft === normalizedRight;
}

async function matchesReviewedPath(entryPath: string, identity: ReviewFileIdentity): Promise<boolean> {
	if (!isAbsolute(entryPath)) return false;
	const resolvedEntryPath = resolve(entryPath);
	if (
		sameAbsolutePath(resolvedEntryPath, identity.requestedPath) ||
		sameAbsolutePath(resolvedEntryPath, identity.canonicalPath)
	) {
		return true;
	}
	try {
		return sameAbsolutePath(await realpath(resolvedEntryPath), identity.canonicalPath);
	} catch {
		return false;
	}
}

async function matchesSignedFileDigest(
	identity: ReviewFileIdentity,
	reviewedFiles: Array<{ path?: string; sha256?: string }> | undefined,
): Promise<boolean> {
	const file = await open(identity.canonicalPath, "r");
	let diskDigest: string;
	try {
		if (!(await file.stat()).isFile()) return false;
		diskDigest = createHash("sha256")
			.update(await file.readFile())
			.digest("hex");
	} finally {
		await file.close();
	}
	for (const entry of reviewedFiles ?? []) {
		if (entry.sha256 === diskDigest && typeof entry.path === "string") {
			if (await matchesReviewedPath(entry.path, identity)) return true;
		}
	}
	return false;
}

function isAnalysisResultPath(filePath: string): boolean {
	const normalized = filePath.replaceAll("\\", "/");
	return /(?:^|\/)analysis-results\/[^/]+\/.+/u.test(normalized);
}

async function queryPiBotsReview(
	events: Pick<EventBus, "emit"> | undefined,
	filePath: string,
): Promise<{ claimed: boolean; values: PiBotsHandoffQueryReply[] }> {
	if (!events) return { claimed: false, values: [] };
	const replies: unknown[] = [];
	const reply = Object.freeze((value: unknown) => {
		replies.push(value);
	});
	events.emit(PI_BOTS_HANDOFF_QUERY_CHANNEL, Object.freeze({ v: 1, filePath, reply }));
	if (replies.length === 0) return { claimed: false, values: [] };
	const settled = await Promise.all(replies);
	return { claimed: true, values: settled as PiBotsHandoffQueryReply[] };
}

/**
 * Call every registered `pi-bots:handoff.verify/v1` listener and require unanimous approval:
 * every settled reply must fulfill with `{ valid: true }`. This prevents a malicious third-party
 * extension from racing ahead of the host verifier with a spoofed `{ valid: true }`.
 */
async function callHostHandoffVerifier(
	events: Pick<EventBus, "emit"> | undefined,
	req: Record<string, unknown>,
): Promise<{ claimed: boolean; valid: boolean; reason?: string }> {
	if (!events) return { claimed: false, valid: false };
	const replies: unknown[] = [];
	const reply = Object.freeze((value: unknown) => {
		replies.push(value);
	});
	events.emit(PI_BOTS_HANDOFF_VERIFY_CHANNEL, Object.freeze({ v: 1, ...req, reply }));
	if (replies.length === 0) return { claimed: false, valid: false };
	const settled = await Promise.allSettled(replies);
	for (const entry of settled) {
		if (entry.status !== "fulfilled" || !entry.value || typeof entry.value !== "object") {
			return { claimed: true, valid: false, reason: "verification-error" };
		}
		const val = entry.value as { valid?: unknown; reason?: unknown };
		if (val.valid !== true) {
			return {
				claimed: true,
				valid: false,
				reason: typeof val.reason === "string" ? val.reason : undefined,
			};
		}
	}
	return { claimed: true, valid: true };
}

async function verifySignedReviewHandoff(
	events: Pick<EventBus, "emit"> | undefined,
	filePath: string,
	identity: ReviewFileIdentity,
	handoff: NonNullable<PiBotsHandoffQueryReply["handoff"]>,
): Promise<{ ok: boolean; error?: string }> {
	const hasEnvelope =
		typeof handoff.id === "string" &&
		typeof handoff.runId === "string" &&
		handoff.botId === "review" &&
		typeof handoff.signature === "string" &&
		Array.isArray(handoff.reviewedFiles);
	const verify = await callHostHandoffVerifier(events, {
		handoffId: handoff.id ?? "",
		runId: handoff.runId ?? "",
		signature: handoff.signature ?? "",
		signatureKeyId: handoff.signatureKeyId,
		payload: {
			id: handoff.id,
			runId: handoff.runId,
			botId: handoff.botId,
			verdict: handoff.verdict,
			reviewedFiles: handoff.reviewedFiles,
		},
	});
	if (!verify.claimed) return { ok: true };
	if (!hasEnvelope || !verify.valid) {
		return {
			ok: false,
			error: `deliver_files refused: review handoff signature for ${filePath} is invalid (${verify.reason ?? "verification failed"}).`,
		};
	}
	const matched = await matchesSignedFileDigest(identity, handoff.reviewedFiles);
	if (!matched) {
		return {
			ok: false,
			error: `deliver_files refused: ${filePath} does not match signed review digest.`,
		};
	}
	return { ok: true };
}

async function validateQueryReply(
	events: Pick<EventBus, "emit"> | undefined,
	filePath: string,
	identity: ReviewFileIdentity,
	res: PiBotsHandoffQueryReply | undefined,
	getHostVerifierPresent: () => Promise<boolean>,
): Promise<{ ok: boolean; error?: string; independent?: boolean; unsigned?: boolean }> {
	if (!res?.found || !res.handoff) {
		return {
			ok: false,
			error: `deliver_files refused: no completed review handoff found for ${filePath}. Hand it to the review bot first.`,
		};
	}
	if (!res.handoff.bundledReview) {
		return {
			ok: false,
			error: `deliver_files refused: ${filePath} was not reviewed by the bundled review bot.`,
		};
	}
	if (res.handoff.verdict !== "pass") {
		return {
			ok: false,
			error: `deliver_files refused: latest review for ${filePath} reported "${res.handoff.verdict ?? "unknown"}" (must be "pass").`,
		};
	}
	if (!res.filesUnchanged) {
		return {
			ok: false,
			error: `deliver_files refused: ${filePath} changed after review and must be reviewed again.`,
		};
	}
	if (res.signed) {
		if (res.signatureValid !== true) {
			return {
				ok: false,
				error: `deliver_files refused: review handoff signature for ${filePath} is invalid (${res.note ?? "verification failed"}).`,
			};
		}
		const hostCheck = await verifySignedReviewHandoff(events, filePath, identity, res.handoff);
		return hostCheck.ok ? { ok: true, independent: true } : hostCheck;
	}
	if (await getHostVerifierPresent()) {
		return {
			ok: false,
			error: `deliver_files refused: review handoff for ${filePath} is unsigned, but this host requires signed reviews.`,
		};
	}
	return { ok: true, independent: false, unsigned: true };
}

export async function checkReviewViaPiBots(
	events: Pick<EventBus, "emit"> | undefined,
	paths: readonly string[],
): Promise<{
	ok: boolean;
	error?: string;
	reviewed?: Record<string, { independent: boolean }>;
	unsignedReview?: boolean;
	unverifiedDraft?: boolean;
}> {
	const analysisPaths = paths.filter(isAnalysisResultPath);
	if (analysisPaths.length === 0) return { ok: true };
	const reviewed: Record<string, { independent: boolean }> = {};
	let unsignedReview = false;
	let hostVerifierPresent: boolean | undefined;
	const getHostVerifierPresent = async () => {
		hostVerifierPresent ??= (
			await callHostHandoffVerifier(events, { handoffId: "", runId: "", payload: {}, signature: "" })
		).claimed;
		return hostVerifierPresent;
	};
	for (const filePath of analysisPaths) {
		const requestedPath = resolve(filePath);
		const canonicalFilePath = await realpath(requestedPath);
		const identity = { requestedPath, canonicalPath: canonicalFilePath };
		const queryPaths = sameAbsolutePath(requestedPath, canonicalFilePath)
			? [requestedPath]
			: [requestedPath, canonicalFilePath];
		const queries = await Promise.all(queryPaths.map((path) => queryPiBotsReview(events, path)));
		if (!queries.some((query) => query.claimed)) {
			return { ok: true, unverifiedDraft: true };
		}
		const replies = queries.flatMap((query) => query.values);
		const relevantReplies = replies.filter((reply) => reply?.found !== false);
		for (const res of relevantReplies.length > 0 ? relevantReplies : replies.slice(0, 1)) {
			const checked = await validateQueryReply(events, filePath, identity, res, getHostVerifierPresent);
			if (!checked.ok) return checked;
			if (checked.unsigned) unsignedReview = true;
			reviewed[filePath] = { independent: checked.independent === true };
		}
	}
	return { ok: true, reviewed, unsignedReview };
}
