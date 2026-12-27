import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { atomicWriteFile, renameSyncWithWinRetry } from "@gyoungwe/drone-contracts/atomic-write";
import type { CreateSlideDeckInput, SlideDeckRecord } from "@gyoungwe/drone-contracts/nsh-protocol";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { droneDir } from "../../storage/drone-dir";
import { type NshHostContext, NshHostError } from "../types";
import { assertNoSymlinkAncestors, isWithinDirectory } from "./settings-guards";
import { safeJsonParse } from "./skills-fetch";
import { hasControlChars } from "./skills-security";
import { assertPathWithinRoots, isProtectedRoot, publicPath, resolveCanonicalPath } from "./workspace";

const DECKS_SCHEMA_VERSION = 1;
const MAX_PROJECTS_JSON_BYTES = 512 * 1024;
const SAFE_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
const SAFE_TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;
const writeQueues = new Map<string, Promise<void>>();

interface PersistedDecksFile {
	readonly version: 1;
	readonly decks: readonly SlideDeckRecord[];
}

export interface SlidesStoreOptions {
	readonly standaloneRoot?: string;
}

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

export function normalizeTemplateId(raw: string | undefined): string | undefined {
	if (raw === undefined || raw === "") return undefined;
	if (typeof raw !== "string" || hasControlChars(raw) || raw.includes("\n") || raw.includes("\r")) {
		fail("INVALID_ARGS", "Invalid templateId");
	}
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const stripped = trimmed.toLowerCase().endsWith(".pptx") ? trimmed.slice(0, -5) : trimmed;
	if (
		!stripped ||
		stripped.includes("/") ||
		stripped.includes("\\") ||
		stripped.includes("..") ||
		!SAFE_TEMPLATE_ID_RE.test(stripped)
	) {
		fail("INVALID_ARGS", `Invalid templateId: ${trimmed.slice(0, 64)}`);
	}
	return stripped;
}

export function decksFilePath(agentDir: string): string {
	return resolve(droneDir(resolve(agentDir)), "slides", "decks.json");
}

export function defaultStandaloneSlidesRoot(override?: string): string {
	return resolve(override ?? join(homedir(), "Documents", "Drone", "Slides"));
}

export function deriveDeckSlug(title: string, existingSlugs: ReadonlySet<string>): string {
	const base =
		title
			.trim()
			.toLowerCase()
			.replaceAll(/[^a-z0-9._-]+/gu, "-")
			.replaceAll(/^-+|-+$/gu, "")
			.slice(0, 56) || "deck";
	const clean = /^[a-z0-9]/u.test(base) ? base : `deck-${base}`.slice(0, 56);
	if (!existingSlugs.has(clean)) return clean;
	for (let i = 2; i < 10_000; i++) {
		const candidate = `${clean.slice(0, 56)}-${i}`;
		if (!existingSlugs.has(candidate)) return candidate;
	}
	return `${clean.slice(0, 48)}-${randomUUID().slice(0, 8)}`;
}

async function withSerializedWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const prev = writeQueues.get(key) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const tail = prev.then(() => gate);
	writeQueues.set(key, tail);
	await prev;
	try {
		return await fn();
	} finally {
		release();
		if (writeQueues.get(key) === tail) writeQueues.delete(key);
	}
}

function quarantineCorruptDecks(filePath: string): void {
	const backupPath = `${filePath}.corrupt.${Date.now()}`;
	try {
		renameSyncWithWinRetry(filePath, backupPath);
	} catch {
		// Leave original file in place if rename fails; caller still throws STORE_CORRUPT.
	}
}

function readDecksSync(filePath: string): SlideDeckRecord[] {
	if (!fs.existsSync(filePath)) return [];
	const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) {
		fail("INVALID_PATH", "Refused symlink or non-file at slides decks store");
	}
	const fd = fs.openSync(filePath, SAFE_READ_FLAGS);
	let raw: string;
	try {
		if (!fs.fstatSync(fd).isFile()) fail("INVALID_PATH", "Slides decks store is not a regular file");
		raw = fs.readFileSync(fd, "utf8");
	} finally {
		fs.closeSync(fd);
	}
	let parsed: Partial<PersistedDecksFile>;
	try {
		parsed = safeJsonParse<Partial<PersistedDecksFile>>(raw);
	} catch {
		quarantineCorruptDecks(filePath);
		fail("STORE_CORRUPT", "Slides decks.json is corrupted; quarantined backup created");
	}
	if (!parsed || typeof parsed !== "object") {
		quarantineCorruptDecks(filePath);
		fail("STORE_CORRUPT", "Slides decks.json has invalid structure; quarantined backup created");
	}
	if (typeof parsed.version === "number" && parsed.version > DECKS_SCHEMA_VERSION) {
		fail("STORE_CORRUPT", `Unsupported slides decks.json schema version: ${parsed.version}`);
	}
	if (parsed.version !== DECKS_SCHEMA_VERSION || !Array.isArray(parsed.decks)) {
		quarantineCorruptDecks(filePath);
		fail("STORE_CORRUPT", "Slides decks.json has invalid version or decks array");
	}
	return parsed.decks as SlideDeckRecord[];
}

async function writeDecksAtomically(filePath: string, decks: readonly SlideDeckRecord[]): Promise<void> {
	await assertNoSymlinkAncestors(dirname(filePath));
	const payload = `${JSON.stringify({ version: DECKS_SCHEMA_VERSION, decks } satisfies PersistedDecksFile, null, "\t")}\n`;
	await atomicWriteFile(filePath, payload, { mode: 0o600, dirMode: 0o700 });
	if ((await readFile(filePath, "utf8")) !== payload) {
		fail("WRITE_VERIFY_FAILED", "Failed to verify persisted slides decks.json");
	}
}

export async function assertDeckSubpath(
	ctx: NshHostContext,
	deck: Pick<SlideDeckRecord, "deckDir">,
	relativePath: string,
): Promise<string> {
	const clean = relativePath.trim();
	if (!clean || clean.includes("\0") || hasControlChars(clean)) {
		fail("INVALID_PATH", "Slide relative path contains invalid characters");
	}
	if (clean.startsWith("/") || clean.startsWith("\\") || /^[A-Za-z]:/u.test(clean) || clean.includes("\\")) {
		fail("INVALID_PATH", "Slide path must be a relative POSIX path");
	}
	const segments = clean.split("/").filter(Boolean);
	if (segments.length === 0 || segments.some((s) => s === "." || s === ".." || s.startsWith("."))) {
		fail("INVALID_PATH", `Refused unsafe or hidden segment in slide path: ${relativePath}`);
	}
	const candidate = resolve(deck.deckDir, ...segments);
	await assertNoSymlinkAncestors(candidate);
	const canonical = await assertPathWithinRoots(candidate, [deck.deckDir]);
	return publicPath(ctx, canonical);
}

async function assertTrustedPublicDir(
	ctx: NshHostContext,
	rawDir: string,
	requireTrust: boolean,
): Promise<string> {
	if (!rawDir.trim() || hasControlChars(rawDir)) fail("INVALID_PATH", "Invalid directory path");
	const abs = resolve(rawDir);
	await assertNoSymlinkAncestors(abs);
	const canonical = await resolveCanonicalPath(abs);
	if (isProtectedRoot(canonical)) fail("INVALID_PATH", `Protected root is not allowed: ${canonical}`);
	await publicPath(ctx, canonical, true);
	if (requireTrust) {
		const trusted = ctx.backend.projectTrust?.read(canonical)?.trusted ?? false;
		if (!trusted) {
			fail("PROJECT_UNTRUSTED", "目标项目目录尚未信任，请先在项目空间确认信任后再创建演示");
		}
	}
	return canonical;
}

export function resolveProjectDisplayName(agentDir: string, projectId: string | undefined, cwd: string) {
	const fallback = basename(cwd);
	const file = resolve(droneDir(resolve(agentDir)), "nsh", "projects.json");
	const st = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_PROJECTS_JSON_BYTES) return fallback;
	let rows: unknown;
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, SAFE_READ_FLAGS);
		const fst = fs.fstatSync(fd);
		if (fst.isFile() && fst.size <= MAX_PROJECTS_JSON_BYTES)
			rows = safeJsonParse(fs.readFileSync(fd, "utf8"));
	} catch {
		return fallback;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	if (!Array.isArray(rows)) return fallback;
	const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
	const norm = (p: string) => {
		try {
			return foldPath(fs.realpathSync(resolve(p)));
		} catch {
			return foldPath(resolve(p));
		}
	};
	const pid = projectId?.trim();
	const target = norm(cwd);
	let byPath = "";
	for (const r of rows) {
		if (!r || typeof r !== "object" || Array.isArray(r)) continue;
		const { id, name, cwd: rowCwd } = r as Record<string, unknown>;
		const label = str(name);
		if (!label) continue;
		if (pid && str(id) === pid) return label;
		if (!byPath && str(rowCwd) && norm(str(rowCwd)) === target) byPath = label;
	}
	return byPath || fallback;
}

export async function resolveAndPrepareDeckWorkspace(
	ctx: NshHostContext,
	input: CreateSlideDeckInput,
	slug: string,
	opts: SlidesStoreOptions = {},
): Promise<{ workspaceCwd: string; deckDir: string; projectId?: string; projectName?: string }> {
	if (input.bindingMode === "project-bound") {
		const projectCwd = input.projectCwd?.trim();
		if (!projectCwd) fail("INVALID_ARGS", "project-bound deck requires projectCwd");
		const workspaceCwd = await assertTrustedPublicDir(ctx, projectCwd, true);
		const projectName = resolveProjectDisplayName(ctx.agentDir, input.projectId, workspaceCwd);
		const deckTarget = resolve(workspaceCwd, "presentations", slug);
		if (!isWithinDirectory(deckTarget, workspaceCwd)) fail("INVALID_PATH", "Deck path escapes project");
		await assertNoSymlinkAncestors(deckTarget);
		await mkdir(deckTarget, { recursive: true });
		const deckDir = await assertPathWithinRoots(deckTarget, [workspaceCwd]);
		await publicPath(ctx, deckDir, true);
		ctx.workspaceRoots.add(workspaceCwd);
		return {
			workspaceCwd,
			deckDir,
			...(input.projectId ? { projectId: input.projectId } : {}),
			...(projectName ? { projectName } : {}),
		};
	}
	if (input.bindingMode !== "standalone")
		fail("INVALID_ARGS", "bindingMode must be project-bound or standalone");
	const baseTarget = input.customDir?.trim()
		? await assertTrustedPublicDir(ctx, input.customDir, true)
		: resolve(
				await assertTrustedPublicDir(ctx, defaultStandaloneSlidesRoot(opts.standaloneRoot), false),
				slug,
			);
	await assertNoSymlinkAncestors(baseTarget);
	await mkdir(baseTarget, { recursive: true });
	const canonicalDeck = await resolveCanonicalPath(baseTarget);
	if (isProtectedRoot(canonicalDeck)) fail("INVALID_PATH", "Protected root is not allowed");
	await publicPath(ctx, canonicalDeck, true);
	ctx.workspaceRoots.add(canonicalDeck);
	return { workspaceCwd: canonicalDeck, deckDir: canonicalDeck };
}

async function createDeckRecordImpl(
	ctx: NshHostContext,
	filePath: string,
	opts: SlidesStoreOptions,
	input: CreateSlideDeckInput,
	makeSessionId: (workspaceCwd: string, deckDir: string) => Promise<string>,
): Promise<SlideDeckRecord> {
	const title = input.title?.trim();
	if (!title || hasControlChars(title) || title.includes("\n") || title.includes("\r")) {
		fail("INVALID_ARGS", "Valid deck title is required");
	}
	const templateId = normalizeTemplateId(input.templateId);
	return withSerializedWrite(filePath, async () => {
		const existing = readDecksSync(filePath);
		const slug = deriveDeckSlug(title, new Set(existing.map((d) => d.slug)));
		const bound = await resolveAndPrepareDeckWorkspace(ctx, input, slug, opts);
		const sessionId = await makeSessionId(bound.workspaceCwd, bound.deckDir);
		const now = Date.now();
		const record: SlideDeckRecord = {
			id: randomUUID(),
			slug,
			title,
			bindingMode: input.bindingMode,
			workspaceCwd: bound.workspaceCwd,
			deckDir: bound.deckDir,
			...(bound.projectId ? { projectId: bound.projectId } : {}),
			...(bound.projectName ? { projectName: bound.projectName } : {}),
			sessionId,
			...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
			aspectRatio: input.aspectRatio === "4:3" ? "4:3" : "16:9",
			generationMode: input.generationMode === "guided" ? "guided" : "quick",
			...(templateId ? { templateId } : {}),
			createdAt: now,
			updatedAt: now,
		};
		await writeDecksAtomically(filePath, [...existing, record]);
		return record;
	});
}

async function updateDeckRecordImpl(
	filePath: string,
	input: {
		readonly deckId: string;
		readonly title?: string;
		readonly archived?: boolean;
		readonly templateId?: string;
	},
): Promise<SlideDeckRecord> {
	if (!input?.deckId?.trim()) fail("INVALID_ARGS", "deckId is required");
	if (input.archived !== undefined && typeof input.archived !== "boolean") {
		fail("INVALID_ARGS", "archived must be a boolean");
	}
	const nextTemplateId = input.templateId !== undefined ? normalizeTemplateId(input.templateId) : undefined;
	return withSerializedWrite(filePath, async () => {
		const existing = readDecksSync(filePath);
		const idx = existing.findIndex((d) => d.id === input.deckId);
		const current = idx >= 0 ? existing[idx] : undefined;
		if (!current) fail("NOT_FOUND", `Slide deck not found: ${input.deckId}`);
		const nextTitle = input.title !== undefined ? input.title.trim() : current.title;
		if (!nextTitle || hasControlChars(nextTitle) || nextTitle.includes("\n") || nextTitle.includes("\r")) {
			fail("INVALID_ARGS", "Invalid deck title");
		}
		const updated: SlideDeckRecord = {
			...current,
			title: nextTitle,
			...(input.archived !== undefined ? { archived: input.archived } : {}),
			...(input.templateId !== undefined ? { templateId: nextTemplateId } : {}),
			updatedAt: Date.now(),
		};
		const next = existing.slice();
		next[idx] = updated;
		await writeDecksAtomically(filePath, next);
		return updated;
	});
}

export function createSlidesStore(ctx: NshHostContext, opts: SlidesStoreOptions = {}) {
	const filePath = decksFilePath(ctx.agentDir);
	return {
		filePath,
		async listDecks(filter?: { readonly projectCwd?: string; readonly includeArchived?: boolean }) {
			const all = readDecksSync(filePath);
			const rawProjectCwd = filter?.projectCwd;
			const targetProject = rawProjectCwd
				? await resolveCanonicalPath(rawProjectCwd).catch(() => resolve(rawProjectCwd))
				: null;
			return all
				.filter((d) => (filter?.includeArchived ? true : !d.archived))
				.filter((d) =>
					!targetProject ? true : foldPath(resolve(d.workspaceCwd)) === foldPath(resolve(targetProject)),
				)
				.sort((a, b) => b.updatedAt - a.updatedAt);
		},
		getDeck(deckId: string): SlideDeckRecord {
			if (!deckId?.trim()) fail("INVALID_ARGS", "deckId is required");
			const found = readDecksSync(filePath).find((d) => d.id === deckId);
			if (!found) fail("NOT_FOUND", `Slide deck not found: ${deckId}`);
			return found;
		},
		createDeckRecord: (
			input: CreateSlideDeckInput,
			makeSessionId: (workspaceCwd: string, deckDir: string) => Promise<string>,
		) => createDeckRecordImpl(ctx, filePath, opts, input, makeSessionId),
		updateDeckRecord: (input: {
			readonly deckId: string;
			readonly title?: string;
			readonly archived?: boolean;
			readonly templateId?: string;
		}) => updateDeckRecordImpl(filePath, input),
	};
}
