import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import {
	assertNoSymlinks,
	literatureFilesDir,
	pageCachePath,
	resolveRecordSha,
} from "../nsh-host/handlers/literature-pdf";
import type { LiteratureRecord } from "../nsh-host/types";
import { droneDir } from "../storage/drone-dir";

export const LITERATURE_LOOKUP_TEXT_TOPIC = "drone:literature/lookup-text/v1";

const MAX_LITERATURE_JSON_BYTES = 8 * 1024 * 1024;
const MAX_PAGE_CACHE_BYTES = 8 * 1024 * 1024;
const PAGE_CACHE_FORMAT_VERSION = 2;

export interface LiteratureLookupTextResult {
	readonly abstractText?: string;
	readonly abstractEn?: string;
	readonly abstractZh?: string;
	readonly pages?: readonly string[];
}

interface LiteratureLookupPayload {
	v?: unknown;
	refId?: unknown;
	claim?: unknown;
	reply?: unknown;
}

function normalizeDoiValue(raw: string): string {
	return raw
		.trim()
		.replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "")
		.replace(/^doi:\s*/iu, "")
		.trim()
		.toLowerCase();
}

function normalizeLookupKey(raw: string): { kind: string; value: string } {
	const trimmed = raw.trim();
	const doiUrl = /^https?:\/\/(?:dx\.)?doi\.org\/(.+)$/iu.exec(trimmed);
	if (doiUrl?.[1]) return { kind: "doi", value: doiUrl[1].trim().toLowerCase() };
	const doiPref = /^doi:\s*(.+)$/iu.exec(trimmed);
	if (doiPref?.[1]) return { kind: "doi", value: doiPref[1].trim().toLowerCase() };
	if (/^10\.\d{4,9}\/\S+$/u.test(trimmed)) return { kind: "doi", value: trimmed.toLowerCase() };
	const pmidPref = /^pmid:\s*(\d+)$/iu.exec(trimmed);
	if (pmidPref?.[1]) return { kind: "pmid", value: pmidPref[1] };
	const pmcidPref = /^pmcid:\s*(pmc\d+)$/iu.exec(trimmed);
	if (pmcidPref?.[1]) return { kind: "pmcid", value: pmcidPref[1].toUpperCase() };
	if (/^pmc\d+$/iu.test(trimmed)) return { kind: "pmcid", value: trimmed.toUpperCase() };
	const vaultPref = /^vault:\s*(.+)$/iu.exec(trimmed);
	if (vaultPref?.[1]) return { kind: "id", value: vaultPref[1].trim().toLowerCase() };
	return { kind: "any", value: trimmed.toLowerCase() };
}

async function readSafeJsonFile(
	ancestors: readonly string[],
	filePath: string,
	maxBytes: number,
): Promise<unknown> {
	await assertNoSymlinks([...ancestors, filePath]);
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const handle = await open(filePath, flags);
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size > maxBytes) return null;
		return JSON.parse(await handle.readFile("utf8")) as unknown;
	} finally {
		await handle.close();
	}
}

function recordMatchesRef(
	record: LiteratureRecord & { pmid?: unknown; pmcid?: unknown },
	refId: string,
): boolean {
	const key = normalizeLookupKey(refId);
	if (!key.value) return false;
	const recDoi = typeof record.doi === "string" && record.doi.trim() ? normalizeDoiValue(record.doi) : "";
	const recId = typeof record.id === "string" ? record.id.trim().toLowerCase() : "";
	const recTitle = typeof record.title === "string" ? record.title.trim().toLowerCase() : "";
	const recPmid =
		typeof record.pmid === "string" || typeof record.pmid === "number" ? String(record.pmid).trim() : "";
	const recPmcid = typeof record.pmcid === "string" ? record.pmcid.trim().toUpperCase() : "";

	if (key.kind === "doi") return Boolean(recDoi && recDoi === key.value);
	if (key.kind === "pmid") {
		return (
			(Boolean(recPmid) && recPmid === key.value) ||
			recId === `pmid:${key.value}` ||
			(typeof record.previewPath === "string" && record.previewPath.includes(`/${key.value}`))
		);
	}
	if (key.kind === "pmcid") {
		return (
			(Boolean(recPmcid) && recPmcid === key.value) ||
			recId === key.value.toLowerCase() ||
			(typeof record.previewPath === "string" && record.previewPath.toUpperCase().includes(key.value))
		);
	}
	if (key.kind === "id") return recId === key.value;
	return (
		(Boolean(recDoi) && recDoi === key.value) ||
		(Boolean(recId) && recId === key.value) ||
		(Boolean(recTitle) && recTitle === key.value)
	);
}

async function readCachedPages(agentDir: string, sha256: string): Promise<readonly string[] | undefined> {
	const dDir = droneDir(agentDir);
	const nshDir = join(dDir, "nsh");
	const filesDir = literatureFilesDir({ agentDir });
	const cacheFile = pageCachePath({ agentDir }, sha256);
	try {
		const parsed = await readSafeJsonFile([dDir, nshDir, filesDir], cacheFile, MAX_PAGE_CACHE_BYTES);
		if (!parsed || typeof parsed !== "object") return undefined;
		const rec = parsed as { formatVersion?: unknown; pages?: unknown };
		if (
			rec.formatVersion === PAGE_CACHE_FORMAT_VERSION &&
			Array.isArray(rec.pages) &&
			rec.pages.every((p) => typeof p === "string")
		) {
			return rec.pages;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/**
 * Read-only lookup into `~/.pi/agent/drone/nsh/literature.json` and cached PDF pages
 * (`~/.pi/agent/drone/nsh/literature-files/<sha256>.pages.json`).
 * Never throws: missing files, symlink escapes, or malformed JSON safely return `null`.
 */
export async function lookupLiteratureVaultText(
	agentDir: string,
	refId: string,
): Promise<LiteratureLookupTextResult | null> {
	if (typeof refId !== "string" || !refId.trim()) return null;
	const dDir = droneDir(agentDir);
	const nshDir = join(dDir, "nsh");
	const litPath = join(nshDir, "literature.json");
	let rawRecords: unknown;
	try {
		rawRecords = await readSafeJsonFile([dDir, nshDir], litPath, MAX_LITERATURE_JSON_BYTES);
	} catch {
		return null;
	}
	if (!Array.isArray(rawRecords)) return null;
	const matched = rawRecords.find(
		(item): item is LiteratureRecord =>
			Boolean(item && typeof item === "object") && recordMatchesRef(item as LiteratureRecord, refId),
	);
	if (!matched) return null;

	const abstractEn =
		typeof matched.abstractEn === "string" && matched.abstractEn.trim()
			? matched.abstractEn.trim()
			: undefined;
	const abstractZh =
		typeof matched.abstractZh === "string" && matched.abstractZh.trim()
			? matched.abstractZh.trim()
			: undefined;
	const abstractText = [abstractEn, abstractZh].filter(Boolean).join("\n\n") || undefined;
	const sha = resolveRecordSha(matched);
	const pages = sha ? await readCachedPages(agentDir, sha) : undefined;
	if (!abstractText && (!pages || pages.length === 0)) return null;
	return {
		...(abstractText ? { abstractText } : {}),
		...(abstractEn ? { abstractEn } : {}),
		...(abstractZh ? { abstractZh } : {}),
		...(pages && pages.length > 0 ? { pages } : {}),
	};
}

/**
 * Bridge `pi-inquiry`'s `drone:literature/lookup-text/v1` request to Drone's read-only Literature Vault.
 */
export function answerLiteratureLookupText(bus: EventBus, agentDir: string): () => void {
	return bus.on(LITERATURE_LOOKUP_TEXT_TOPIC, (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as LiteratureLookupPayload;
		if (payload.v !== 1 || typeof payload.refId !== "string" || typeof payload.reply !== "function") return;
		if (typeof payload.claim === "function") {
			try {
				(payload.claim as () => void)();
			} catch {
				return;
			}
		}
		const reply = payload.reply as (result: Promise<LiteratureLookupTextResult | null>) => void;
		try {
			reply(lookupLiteratureVaultText(agentDir, payload.refId).catch(() => null));
		} catch {
			// Ignore reply callback errors from untrusted/closed callers.
		}
	});
}
