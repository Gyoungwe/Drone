import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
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
	handoff: NonNullable<PiBotsHandoffQueryReply["handoff"]>,
): Promise<{ ok: boolean; error?: string }> {
	const target = resolve(filePath);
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
	const diskDigest = createHash("sha256")
		.update(await readFile(target))
		.digest("hex");
	const matched = handoff.reviewedFiles?.some(
		(entry) =>
			typeof entry.path === "string" && resolve(entry.path) === target && entry.sha256 === diskDigest,
	);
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
		const hostCheck = await verifySignedReviewHandoff(events, filePath, res.handoff);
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
		const canonicalFilePath = await realpath(filePath);
		const query = await queryPiBotsReview(events, canonicalFilePath);
		if (!query.claimed) return { ok: true };
		for (const res of query.values) {
			const checked = await validateQueryReply(events, canonicalFilePath, res, getHostVerifierPresent);
			if (!checked.ok) return checked;
			if (checked.unsigned) unsignedReview = true;
			reviewed[filePath] = { independent: checked.independent === true };
		}
	}
	return { ok: true, reviewed, unsignedReview };
}
