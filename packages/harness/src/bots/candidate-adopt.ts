import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const CANDIDATE_ADOPT_EVENT = "pi-bots:candidate.adopt/v1" as const;
export const RESEARCH_NOTES_DIR = "research-notes";
const MAX_NAMES = 100;
const CREATE_NEW = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

interface AdoptCandidatePayload {
	id?: string;
	kind?: string;
	title?: string;
	summary?: string;
	payload?: Record<string, unknown>;
	evidence?: Array<{ path?: string; quote?: string; note?: string }>;
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const absent = (error: unknown): undefined => {
	if (codeOf(error) === "ENOENT") return undefined;
	throw error;
};

export function noteSlug(title: string): string {
	const dashed = title
		.toLowerCase()
		.replaceAll(/[^\p{L}\p{N}]+/gu, "-")
		.replaceAll(/^-+|-+$/gu, "");
	const slug = Array.from(dashed).slice(0, 60).join("").replace(/-+$/u, "");
	return slug || "note";
}

async function ensureNotesDir(cwd: string): Promise<string> {
	const dir = join(await realpath(cwd), RESEARCH_NOTES_DIR);
	const before = await lstat(dir).catch(absent);
	if (!before) {
		await mkdir(dir).catch((error: unknown) => {
			if (codeOf(error) !== "EEXIST") throw error;
		});
	}
	const info = await lstat(dir);
	if (info.isSymbolicLink() || !info.isDirectory()) {
		throw new Error(`research-notes-unsafe: ${RESEARCH_NOTES_DIR} must be a real directory`);
	}
	return dir;
}

async function isSameFile(dir: string, name: string, handle: FileHandle): Promise<boolean> {
	const [made, found] = await Promise.all([handle.stat(), lstat(join(dir, name)).catch(absent)]);
	return found?.dev === made.dev && found.ino === made.ino;
}

async function writeResearchNoteFile(
	cwd: string,
	title: string,
	content: string,
): Promise<{ path: string; sha256: string }> {
	const dir = await ensureNotesDir(cwd);
	const slug = noteSlug(title);
	for (let n = 1; n <= MAX_NAMES; n++) {
		const name = n === 1 ? `${slug}.md` : `${slug}-${n}.md`;
		const handle = await open(join(dir, name), CREATE_NEW, 0o644).catch((error: unknown) => {
			if (codeOf(error) === "EEXIST" || codeOf(error) === "ELOOP") return undefined;
			throw error;
		});
		if (!handle) continue;
		try {
			await handle.writeFile(content, "utf8");
			if (!(await isSameFile(dir, name, handle)) || (await realpath(dir)) !== dir) {
				throw new Error(`research-notes-unsafe: ${RESEARCH_NOTES_DIR} changed while writing`);
			}
		} catch (error) {
			await handle.truncate(0);
			if (await isSameFile(dir, name, handle)) await rm(join(dir, name), { force: true });
			throw error;
		} finally {
			await handle.close();
		}
		return {
			path: `${RESEARCH_NOTES_DIR}/${name}`,
			sha256: createHash("sha256").update(content, "utf8").digest("hex"),
		};
	}
	throw new Error(`research-notes-full: ${MAX_NAMES} notes named ${slug} already exist`);
}

function formatNoteMarkdown(handoffId: string, candidate: AdoptCandidatePayload): string {
	const title = candidate.title?.trim() || "Research Note";
	const body =
		typeof candidate.payload?.body === "string" && candidate.payload.body.trim()
			? candidate.payload.body.trim()
			: (candidate.summary?.trim() ?? "");
	const sources = (candidate.evidence ?? [])
		.map((ev) => [ev.path, ev.note ?? ev.quote].filter(Boolean).join(" — "))
		.filter(Boolean);
	return [
		`# ${title}`,
		"",
		body,
		...(sources.length ? ["", "## Sources", ...sources.map((s) => `- ${s}`)] : []),
		"",
		`> Adopted from handoff ${handoffId} (${candidate.id ?? "candidate"}).`,
		"",
	].join("\n");
}

async function handleAdoption(
	cwd: string,
	handoffId: string,
	candidate: AdoptCandidatePayload,
): Promise<{ adopted: boolean; message: string }> {
	const kind = (candidate.kind ?? "").toLowerCase();
	if (kind === "wiki" || kind === "wiki-update") {
		return {
			adopted: true,
			message: `Wiki candidate "${candidate.title ?? ""}" approved; submit via research_propose_wiki_update.`,
		};
	}
	if (kind === "zotero" || kind === "zotero-item") {
		const zotero = (candidate.payload?.zotero ?? candidate.payload) as Record<string, unknown> | undefined;
		const title = typeof zotero?.title === "string" ? zotero.title.trim() : "";
		const doi = typeof zotero?.doi === "string" ? zotero.doi.trim() : "";
		if (title && doi) {
			return {
				adopted: true,
				message: `Zotero candidate "${title}" (DOI ${doi}) approved; save via research_zotero_save.`,
			};
		}
		// Unstructured Zotero candidate falls back to a research note.
		const written = await writeResearchNoteFile(
			cwd,
			candidate.title ?? "zotero-note",
			formatNoteMarkdown(handoffId, candidate),
		);
		return {
			adopted: true,
			message: `Unstructured Zotero candidate saved as note ${written.path} (sha256 ${written.sha256}).`,
		};
	}
	if (kind === "note" || kind === "research-note" || kind === "") {
		const written = await writeResearchNoteFile(
			cwd,
			candidate.title ?? "note",
			formatNoteMarkdown(handoffId, candidate),
		);
		return {
			adopted: true,
			message: `Research note written to ${written.path} (sha256 ${written.sha256}).`,
		};
	}
	return { adopted: false, message: `Unsupported candidate kind "${candidate.kind ?? ""}".` };
}

const attachedBuses = new WeakSet<object>();

/**
 * Claim `pi-bots:candidate.adopt/v1` in main sessions and dispatch by candidate kind (note / wiki / zotero).
 */
export function registerCandidateAdopt(pi: ExtensionAPI): void {
	const bus = pi.events as unknown as object | undefined;
	if (!bus || attachedBuses.has(bus)) return;
	attachedBuses.add(bus);
	let activeCwd = process.cwd();
	pi.on("session_start", (_event, ctx) => {
		if (ctx.cwd) activeCwd = ctx.cwd;
	});
	pi.events.on(CANDIDATE_ADOPT_EVENT, (raw) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as {
			v?: unknown;
			handoffId?: unknown;
			candidate?: AdoptCandidatePayload;
			reply?: unknown;
		};
		if (payload.v !== 1 || typeof payload.reply !== "function" || !payload.candidate) return;
		const handoffId = typeof payload.handoffId === "string" ? payload.handoffId : "unknown";
		payload.reply(handleAdoption(activeCwd, handoffId, payload.candidate));
	});
}
