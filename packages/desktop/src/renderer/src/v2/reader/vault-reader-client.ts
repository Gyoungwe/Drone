import type { MemoryCreateInput } from "@drone/shared";
import { getPi } from "../../api";

export function normalizePosixPath(input: string): string {
	const raw = input.replaceAll("\\", "/");
	const parts = raw.split("/");
	const stack: string[] = [];
	const leadingSlash = raw.startsWith("/");
	for (const part of parts) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (stack.length > 0 && stack.at(-1) !== "..") stack.pop();
			else if (!leadingSlash) stack.push("..");
			continue;
		}
		stack.push(part);
	}
	return `${leadingSlash ? "/" : ""}${stack.join("/")}`;
}

export function isAbsolutePosixOrWinPath(input: string): boolean {
	return input.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(input);
}

export function isPosixPathWithin(targetPath: string, rootPath: string): boolean {
	const normRoot = normalizePosixPath(rootPath.trim());
	const normTarget = normalizePosixPath(targetPath.trim());
	if (!normRoot || normRoot === "/" || !normTarget) return false;
	return normTarget.startsWith(`${normRoot}/`);
}

export function isSafeVaultRelativeOrChildPath(targetPath: string, vaultRoot: string): boolean {
	const target = targetPath.trim();
	const root = vaultRoot.trim();
	if (!target || !root || target.includes("\0") || root.includes("\0")) return false;
	const normTarget = target.replaceAll("\\", "/");
	if (normTarget.split("/").includes("..")) return false;
	if (isAbsolutePosixOrWinPath(normTarget)) return isPosixPathWithin(normTarget, root);
	return true;
}

export function joinVaultPath(root: string | null, notePath: string): string {
	if (!root || isAbsolutePosixOrWinPath(notePath)) return notePath;
	return `${root.replace(/\/+$/, "")}/${notePath.replace(/^\/+/, "")}`;
}

export function isPaperOrLiteratureNote(kind: string | undefined, path: string): boolean {
	const normKind = (kind ?? "").trim().toLowerCase();
	return (
		normKind === "paper" || normKind === "literature" || /(?:^|\/)(?:papers|literature)\//i.test(path.trim())
	);
}

export async function resolveConfiguredVaultRoot(): Promise<string | null> {
	const pi = getPi();
	if (typeof pi?.getKnowledgeVaultConfig === "function") {
		try {
			const cfg = await pi.getKnowledgeVaultConfig();
			if (cfg?.enabled && typeof cfg.vault === "string" && cfg.vault.trim()) {
				return cfg.vault.trim();
			}
		} catch {
			// ignore when mocked or unavailable
		}
	}
	if (typeof pi?.formalKnowledgeVault === "function") {
		try {
			const formal = await pi.formalKnowledgeVault();
			if (typeof formal === "string" && formal.trim()) return formal.trim();
		} catch {
			// ignore when mocked or unavailable
		}
	}
	return null;
}

export interface SaveExcerptMemoryInput {
	cwd: string | null;
	preferProjectLayer?: boolean;
	path: string;
	title: string;
	description: string;
	body: string;
	sourceLabel?: string;
}

export function saveExcerptMemory(input: SaveExcerptMemoryInput) {
	const layer: MemoryCreateInput["layer"] =
		input.cwd && (input.preferProjectLayer ?? true) ? "project" : "global";
	const label = (input.sourceLabel ?? input.description).slice(0, 200);
	return getPi().memoryCreate(input.cwd, {
		layer,
		kind: "file",
		title: input.title,
		description: input.description.slice(0, 200),
		body: input.body,
		claim: "fact",
		type: "reference",
		sources: [{ kind: "note", ref: input.path, label }],
	});
}
