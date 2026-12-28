/**
 * Single source of truth for pinned `vercel-labs/agent-desktop` release artifacts.
 * Runtime downloads MUST verify the exact pinned archive SHA-256 and never resolve `latest`.
 */

export const AGENT_DESKTOP_VERSION = "1.4.1";
export const AGENT_DESKTOP_RELEASE_BASE_URL = `https://github.com/vercel-labs/agent-desktop/releases/download/v${AGENT_DESKTOP_VERSION}`;

export type AgentDesktopSupportedTargetKey = "darwin/arm64" | "darwin/x64" | "win32/x64" | "win32/arm64";

export interface AgentDesktopTargetSpec {
	readonly platform: "darwin" | "win32";
	readonly arch: "arm64" | "x64";
	readonly version: string;
	readonly archiveName: string;
	readonly url: string;
	readonly sizeBytes: number;
	readonly sha256: string;
	readonly binaryName: "agent-desktop" | "agent-desktop.exe";
}

function makeTarget(
	platform: "darwin" | "win32",
	arch: "arm64" | "x64",
	archiveName: string,
	sizeBytes: number,
	sha256: string,
): AgentDesktopTargetSpec {
	return {
		platform,
		arch,
		version: AGENT_DESKTOP_VERSION,
		archiveName,
		url: `${AGENT_DESKTOP_RELEASE_BASE_URL}/${archiveName}`,
		sizeBytes,
		sha256,
		binaryName: platform === "win32" ? "agent-desktop.exe" : "agent-desktop",
	};
}

export const AGENT_DESKTOP_MANIFEST: Readonly<
	Record<AgentDesktopSupportedTargetKey, AgentDesktopTargetSpec>
> = {
	"darwin/arm64": makeTarget(
		"darwin",
		"arm64",
		"agent-desktop-v1.4.1-aarch64-apple-darwin.tar.gz",
		2_556_171,
		"2954c39e95c9091092f3a7422be3c996cb272022dcc4e1bbe4ebb2263f61c038",
	),
	"darwin/x64": makeTarget(
		"darwin",
		"x64",
		"agent-desktop-v1.4.1-x86_64-apple-darwin.tar.gz",
		2_703_959,
		"d8d0b4705f353ac666c4ce775c72d2d196c16d63514aa75a36b6a903b9f77710",
	),
	"win32/x64": makeTarget(
		"win32",
		"x64",
		"agent-desktop-v1.4.1-x86_64-pc-windows-msvc.tar.gz",
		2_068_172,
		"6eedf935ad62b73bd8fe2ce029d870694455f9a0b26bc5a548d4e0eebf8a0f7d",
	),
	"win32/arm64": makeTarget(
		"win32",
		"arm64",
		"agent-desktop-v1.4.1-aarch64-pc-windows-msvc.tar.gz",
		1_998_095,
		"7e8962f55c58cd52e21363bd3b45cf41073bdc53f80df59ce340a3d8c6e6c1b2",
	),
};

export function getAgentDesktopTarget(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): AgentDesktopTargetSpec | null {
	const key = `${platform}/${arch}` as AgentDesktopSupportedTargetKey;
	return Object.hasOwn(AGENT_DESKTOP_MANIFEST, key) ? AGENT_DESKTOP_MANIFEST[key] : null;
}

export function isAgentDesktopPlatformSupported(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): boolean {
	return getAgentDesktopTarget(platform, arch) !== null;
}
