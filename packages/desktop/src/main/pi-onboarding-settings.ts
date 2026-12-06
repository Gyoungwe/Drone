import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { KnowledgeVaultConfig } from "@drone/shared";
import { app } from "electron";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidContactEmail(raw: string): boolean {
	const trimmed = raw.trim();
	return (
		trimmed.length > 0 && trimmed.length <= 254 && !hasControlChar(trimmed) && EMAIL_PATTERN.test(trimmed)
	);
}

function resolvePiSettingsPath(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim();
	return agentDir
		? join(agentDir, "settings.json")
		: join(app.getPath("home"), ".pi", "agent", "settings.json");
}

async function readPiSettingsObject(settingsPath: string): Promise<Record<string, unknown>> {
	try {
		const raw = await readFile(settingsPath, "utf-8");
		const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
		if (!isPlainObject(parsed)) throw new Error("Pi settings.json must contain a JSON object");
		return parsed;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
		throw error;
	}
}

/** 仅读取 ~/.gemini/google_accounts.json 的 active 邮箱作为可选预填提示（严禁读取任何 token 文件）。 */
async function readSuggestedEmail(): Promise<string | null> {
	try {
		const accountsPath = join(app.getPath("home"), ".gemini", "google_accounts.json");
		const raw = await readFile(accountsPath, "utf-8");
		const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
		if (!isPlainObject(parsed) || typeof parsed.active !== "string") return null;
		const candidate = parsed.active.trim();
		return isValidContactEmail(candidate) ? candidate : null;
	} catch {
		return null;
	}
}

function readStringField(obj: Record<string, unknown> | null, key: string): string | null {
	const val = obj?.[key];
	return typeof val === "string" && val.trim() ? val.trim() : null;
}

const VALID_PROFILES = new Set(["hybrid", "project", "literature"] as const);
const VALID_REVIEW_MODES = new Set(["automatic", "strict"] as const);

function readProfile(obj: Record<string, unknown> | null): "hybrid" | "project" | "literature" {
	const raw = readStringField(obj, "profile");
	return raw === "project" || raw === "literature" || raw === "hybrid" ? raw : "hybrid";
}

function readReviewMode(obj: Record<string, unknown> | null): "automatic" | "strict" {
	const raw = readStringField(obj, "reviewMode");
	return raw === "strict" || raw === "automatic" ? raw : "automatic";
}

export async function readKnowledgeVaultConfig(): Promise<KnowledgeVaultConfig> {
	const root = await readPiSettingsObject(resolvePiSettingsPath());
	const kn = isPlainObject(root["pi-knowledge"]) ? root["pi-knowledge"] : null;
	const vault = readStringField(kn, "dir") ?? readStringField(kn, "vault");
	const enabled = typeof kn?.enabled === "boolean" ? kn.enabled : vault !== null;
	const profile = readProfile(kn);
	const reviewMode = readReviewMode(kn);
	const research = isPlainObject(root["pi-research"]) ? root["pi-research"] : null;
	const rawEmail = readStringField(research, "contactEmail");
	const contactEmail = rawEmail && isValidContactEmail(rawEmail) ? rawEmail : null;
	const suggestedEmail = contactEmail ? null : await readSuggestedEmail();
	return { vault, enabled, contactEmail, suggestedEmail, profile, reviewMode };
}

const piSettingsWriteQueue = { tail: Promise.resolve() };

function serializePiSettingsWrite<T>(work: () => Promise<T>): Promise<T> {
	const next = piSettingsWriteQueue.tail.then(work, work);
	piSettingsWriteQueue.tail = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

async function normalizeVaultDir(rawVault: string, enabled: boolean): Promise<string | null> {
	if (enabled && !rawVault) {
		throw new Error("Knowledge vault path is required when enabling pi-knowledge");
	}
	if (!rawVault) return null;
	if (rawVault.includes("\0") || !isAbsolute(rawVault)) {
		throw new Error("Knowledge vault path must be an absolute path without NUL bytes");
	}
	const normalized = resolve(rawVault);
	const info = await stat(normalized);
	if (!info.isDirectory()) {
		throw new Error("Knowledge vault path must be an existing directory");
	}
	return normalized;
}

function normalizeContactEmail(input: string | null | undefined): string | null | undefined {
	if (input === undefined) return undefined;
	if (input === null) return null;
	const trimmed = input.trim();
	if (!trimmed) return null;
	if (!isValidContactEmail(trimmed)) {
		throw new Error("Contact email must be a valid email address");
	}
	return trimmed;
}

function applyResearchEmail(
	nextRoot: Record<string, unknown>,
	email: string | null | undefined,
): string | null {
	const prev = isPlainObject(nextRoot["pi-research"]) ? { ...nextRoot["pi-research"] } : {};
	if (email === undefined) {
		const existing = readStringField(prev, "contactEmail");
		return existing && isValidContactEmail(existing) ? existing : null;
	}
	if (email === null) {
		delete prev.contactEmail;
		if (Object.keys(prev).length === 0) delete nextRoot["pi-research"];
		else nextRoot["pi-research"] = prev;
		return null;
	}
	nextRoot["pi-research"] = { ...prev, contactEmail: email };
	return email;
}

export async function writeKnowledgeVaultConfig(input: KnowledgeVaultConfig): Promise<KnowledgeVaultConfig> {
	const rawVault = typeof input.vault === "string" ? input.vault.trim() : "";
	const enabled = Boolean(input.enabled);
	const vault = await normalizeVaultDir(rawVault, enabled);
	const emailInput = normalizeContactEmail(input.contactEmail);

	if (input.profile !== undefined && !VALID_PROFILES.has(input.profile)) {
		throw new Error("Invalid knowledge vault profile");
	}
	if (input.reviewMode !== undefined && !VALID_REVIEW_MODES.has(input.reviewMode)) {
		throw new Error("Invalid knowledge vault reviewMode");
	}

	return serializePiSettingsWrite(async () => {
		const settingsPath = resolvePiSettingsPath();
		const root = await readPiSettingsObject(settingsPath);
		const prevKn = isPlainObject(root["pi-knowledge"]) ? { ...root["pi-knowledge"] } : {};
		prevKn.enabled = enabled;
		if (enabled && vault !== null) {
			prevKn.dir = vault;
			prevKn.vault = vault;
		} else {
			delete prevKn.dir;
			delete prevKn.vault;
		}
		if (input.profile && VALID_PROFILES.has(input.profile)) {
			prevKn.profile = input.profile;
		}
		if (input.reviewMode && VALID_REVIEW_MODES.has(input.reviewMode)) {
			prevKn.reviewMode = input.reviewMode;
		}
		const savedProfile = readProfile(prevKn);
		const savedReviewMode = readReviewMode(prevKn);
		const nextRoot: Record<string, unknown> = { ...root, "pi-knowledge": prevKn };
		const savedEmail = applyResearchEmail(nextRoot, emailInput);
		await mkdir(dirname(settingsPath), { recursive: true });
		const tmpPath = `${settingsPath}.${randomUUID()}.tmp`;
		try {
			await writeFile(tmpPath, `${JSON.stringify(nextRoot, null, 2)}\n`, { encoding: "utf-8", flag: "wx" });
			await rename(tmpPath, settingsPath);
		} catch (error) {
			await unlink(tmpPath).catch(() => undefined);
			throw error;
		}
		const suggestedEmail = savedEmail ? null : await readSuggestedEmail();
		return {
			vault: enabled ? vault : null,
			enabled,
			contactEmail: savedEmail,
			suggestedEmail,
			profile: savedProfile,
			reviewMode: savedReviewMode,
		};
	});
}
