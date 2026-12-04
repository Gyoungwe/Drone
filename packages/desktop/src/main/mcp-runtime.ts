import { MCP_RUNTIME_KIND } from "@drone/shared";

/**
 * Drone switched to Pi 1.7's built-in native MCP extension (`createMcpExtension` mounted by the
 * backend for main sessions) and retired the bundled `pi-mcp-adapter` package (T778 / T757).
 *
 * This module remains as a minimal desktop-main descriptor so callers inspecting the MCP runtime
 * mode see `"pi-native"` without probing for any staged external adapter package.
 */
export interface NativeMcpRuntimeInfo {
	readonly mode: typeof MCP_RUNTIME_KIND;
	readonly warnings: string[];
}

export function resolveBundledMcpRuntime(): NativeMcpRuntimeInfo {
	return { mode: MCP_RUNTIME_KIND, warnings: [] };
}
