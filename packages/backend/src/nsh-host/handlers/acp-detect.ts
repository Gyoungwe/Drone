import { homedir } from "node:os";
import { join } from "node:path";
import {
	defaultExecFile,
	detectCommandVersion,
	type ExecFileLike,
	findExecutable,
} from "../../session-engine/antigravity-exec";
import type { AcpDetectedMeta, IntegrationToggleEntry, NshHostContext } from "../types";

export {
	addMcpServerStructured,
	type McpCrudScope,
	removeMcpServerStructured,
	updateMcpServerStructured,
} from "./mcp-crud";
export {
	formatMcpEntry,
	isLoopbackMcpHost,
	type McpExposure,
	type McpSecretFieldSummary,
	type McpServerInput,
	type McpServerView,
	validateExposure,
	validateHttpHeadersPatch,
	validateHttpsUrl,
	validateMcpDescription,
	validateMcpName,
	validateMcpTimeout,
	validateStdioArgs,
	validateStdioCommand,
	validateStdioConfig,
	validateStdioCwd,
	validateStdioEnvPatch,
} from "./mcp-validation";

const ACP_PROBE_TIMEOUT_MS = 2_000;

export interface AcpProbeSpec {
	readonly id: string;
	readonly name: string;
	readonly binaries: readonly string[];
	readonly extraPaths: (home: string, env: NodeJS.ProcessEnv, win: boolean) => string[];
}

export const ACP_SPECS: readonly AcpProbeSpec[] = [
	{
		id: "claude",
		name: "Claude Code",
		binaries: ["claude"],
		extraPaths: (home, env, win) => [
			env.CLAUDE_BIN?.trim() ?? "",
			join(home, ".local", "bin", win ? "claude.exe" : "claude"),
		],
	},
	{
		id: "codex",
		name: "OpenAI Codex CLI",
		binaries: ["codex"],
		extraPaths: (home, env, win) => [
			env.CODEX_BIN?.trim() ?? "",
			join(home, ".local", "bin", win ? "codex.exe" : "codex"),
		],
	},
	{
		id: "agy",
		name: "Google Antigravity CLI",
		binaries: ["agy"],
		extraPaths: (home, env, win) => {
			const localAppData = env.LOCALAPPDATA?.trim() ?? "";
			return [
				env.AGY_BIN?.trim() ?? "",
				...(win && localAppData ? [join(localAppData, "agy", "bin", "agy.exe")] : []),
				...(win ? [join(home, "AppData", "Local", "agy", "bin", "agy.exe")] : []),
				join(home, ".local", "bin", win ? "agy.exe" : "agy"),
			];
		},
	},
];

export interface AcpDetectOptions {
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	platform?: NodeJS.Platform;
	execFile?: ExecFileLike;
	findBinary?: (spec: AcpProbeSpec) => string | null;
}

function resolveBinary(spec: AcpProbeSpec, opts: AcpDetectOptions): string | null {
	if (opts.findBinary) return opts.findBinary(spec);
	const env = opts.env ?? process.env;
	const home = opts.homeDir ?? homedir();
	const win = (opts.platform ?? process.platform) === "win32";
	const names = win ? spec.binaries.flatMap((b) => [`${b}.exe`, `${b}.cmd`, b]) : [...spec.binaries];
	return findExecutable(names, spec.extraPaths(home, env, win), env);
}

/** An ACP row is a read-only probe of a local CLI: no runtime routes sessions to it (Item #544 A1). */
export type AcpDetectedEntry = IntegrationToggleEntry & AcpDetectedMeta;

export async function detectAcpIntegrations(
	_ctx: NshHostContext,
	opts: AcpDetectOptions = {},
): Promise<AcpDetectedEntry[]> {
	const execFn = opts.execFile ?? defaultExecFile;
	const detected = await Promise.all(
		ACP_SPECS.map(async (spec): Promise<AcpDetectedEntry | null> => {
			const binaryPath = resolveBinary(spec, opts);
			if (!binaryPath) return null;
			const version = await detectCommandVersion(binaryPath, execFn, ACP_PROBE_TIMEOUT_MS);
			const verLabel = version ? `v${version.replace(/^v/i, "")}` : "installed";
			return {
				id: `acp:${spec.id}`,
				kind: "acp",
				name: spec.name,
				detail: `${verLabel} · ${binaryPath} · 仅探测到本机 CLI（与「设置 → 模型」登录独立）`,
				enabled: false,
				readOnly: true,
				mode: "detected-only",
				...(version ? { version } : {}),
				binaryPath,
				available: true,
			};
		}),
	);
	return detected.filter((item): item is AcpDetectedEntry => item !== null);
}
