import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { readBundledExtensions } from "../../extensions/bundled";
import type { PackageServicePort } from "../../services/packages";
import { type BuiltinExtensionInfo, type NshHostContext, NshHostError } from "../types";
import { pick } from "./conversation-files";
import { assertNoSymlinkAncestors, assertNotProtectedDir } from "./settings-guards";
import { publicPath } from "./workspace";

const SAFE_FIRST_PARTY_PKG_RE = /^@gyoungwe\/[a-z0-9][a-z0-9._-]{0,63}$/;
const SAFE_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export interface BuiltinExtensionUpdateResult extends BuiltinExtensionInfo {
	updated?: boolean;
	upToDate?: boolean;
	message?: string;
}

export function assertSafeFirstPartyPackage(name: string): string {
	if (
		typeof name !== "string" ||
		name !== name.trim() ||
		!SAFE_FIRST_PARTY_PKG_RE.test(name) ||
		name.includes("..")
	) {
		throw new NshHostError("INVALID_ARGS", `Invalid first-party package name: ${name}`);
	}
	return name;
}

export async function updateBuiltinExtensionEntry(
	ctx: NshHostContext,
	packages: PackageServicePort | undefined,
	found: BuiltinExtensionInfo,
): Promise<BuiltinExtensionUpdateResult> {
	const pkgName = assertSafeFirstPartyPackage(found.name);
	if (!packages) {
		throw new NshHostError("SERVICE_UNAVAILABLE", "Package service unavailable");
	}
	const receipt = await packages.updatePackage(pkgName);
	if (receipt.status === "succeeded") {
		await ctx.backend.sessions?.reloadMcpSessions?.();
		const refreshed = readBundledExtensions(ctx.extensionRoots ?? []).find((e) => e.name === pkgName);
		return {
			...found,
			version: receipt.version ?? refreshed?.version ?? found.version,
			updated: true,
			upToDate: true,
		};
	}

	if (packages.checkThirdPartyNpmUpdates) {
		const updates = await packages.checkThirdPartyNpmUpdates(ctx.defaultCwd).catch(() => []);
		const match = updates.find((item) => item.packageName === pkgName);
		if (match?.latestVersion && match.latestVersion !== found.version) {
			if (!SAFE_SEMVER_RE.test(match.latestVersion)) {
				throw new NshHostError("UPDATE_FAILED", "Invalid upstream package version");
			}
			const installed = await packages.installPackage(pkgName, match.latestVersion);
			if (installed.status === "succeeded") {
				await ctx.backend.sessions?.reloadMcpSessions?.();
				return {
					...found,
					version: installed.version ?? match.latestVersion,
					updated: true,
					upToDate: true,
				};
			}
		} else if (match && !match.updateAvailable) {
			await ctx.backend.sessions?.reloadMcpSessions?.();
			return { ...found, updated: false, upToDate: true, message: "Already at latest version" };
		}
	}

	if (receipt.error?.code === "builtin") {
		await ctx.backend.sessions?.reloadMcpSessions?.();
		return { ...found, updated: false, upToDate: true, message: "Bundled extension is up to date" };
	}

	const reason = receipt.error?.message?.trim() || "Extension update unavailable";
	throw new NshHostError("UPDATE_FAILED", reason);
}

export async function pickExtensionFolderPath(ctx: NshHostContext, chooseDir = pick): Promise<string | null> {
	const picked = await chooseDir(true, ctx.defaultCwd, false);
	if (!picked) return null;
	if (!isAbsolute(picked) || picked.includes("\0")) {
		throw new NshHostError("INVALID_PATH", "Absolute extension folder path required");
	}
	const linkInfo = await lstat(picked).catch(() => null);
	if (!linkInfo) throw new NshHostError("INVALID_PATH", "Extension folder does not exist");
	if (linkInfo.isSymbolicLink()) {
		throw new NshHostError("INVALID_PATH", "Symlink extension folder is not allowed");
	}
	await assertNoSymlinkAncestors(picked);
	const canonical = await realpath(picked);
	const info = await stat(canonical);
	if (!info.isDirectory()) {
		throw new NshHostError("INVALID_PATH", "Selected path must be a directory");
	}
	assertNotProtectedDir(canonical);
	await publicPath(ctx, canonical, true);
	ctx.workspaceRoots.add(canonical);
	return canonical;
}
