import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { DRONE_SAFE_MODE_ENV, isDroneSafeMode, type UiSafeModeReason } from "@gyoungwe/drone-contracts";
import type { NshHostDaemon } from "./daemon";
import {
	assertHostIntegrity,
	assertSecureNodeRuntime,
	resolveHostLayout,
	sanitizeErrorMessage,
} from "./hardening";
import { type HostCallInvoker, NshHostError } from "./types";

// Pin the five harness definitions independently of the files loaded at runtime.
// The pure Node host cannot import the desktop build's generated main-process module.
const botDigests: Readonly<Record<string, string>> = {
	"analysis.md": "d26ec98f2479312f26e8eff33c6a4fd4aad35c1f1277c41931b727628062cc8c",
	"knowledge.md": "2fdb41f75983cc9517cee0a9db7b5a0edbdea7710a2b5d8e68e9443e8a4cdda8",
	"literature.md": "fceb92528bc194de9f1e80615d1fa9cba92cd8804bc3455aefb643241e32eb86",
	"main.md": "2458fed21b09710ce12f6aa1583499d2a1d68d3cb2b404d1e914342bcf91aa04",
	"review.md": "268604f8ce3cb7d399738cd6b91f16e397364e683a9b4afc6158996f1cdf539c",
};

export type CliMode = "stdio" | "self-check";

export interface CliOptions {
	readonly mode: CliMode;
	readonly safeMode: boolean;
	readonly safeModeReason: UiSafeModeReason;
}

export interface SelfCheckResult {
	readonly ok: true;
	readonly mode: "packaged" | "development";
	readonly bundleDir: string | null;
	readonly entry: string;
	readonly entrySha256: string | null;
	readonly bundledBotsDir: string;
	readonly extensionRoots: readonly string[];
	readonly agentsVerified: number;
	readonly bundledExtensionsCount: number;
	readonly harnessVerified: true;
	readonly fastbrainVerified: boolean;
	readonly fastbrainInSessionEntries: boolean;
}

export function parseCliOptions(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
	let mode: CliMode = "stdio";
	let sawSelfCheck = false;
	let sawSafeModeFlag = false;
	for (const arg of argv) {
		if (arg === "--self-check" && !sawSelfCheck) {
			sawSelfCheck = true;
			mode = "self-check";
		} else if (arg === "--safe-mode" && !sawSafeModeFlag) {
			sawSafeModeFlag = true;
		} else {
			throw new NshHostError(
				"INVALID_ARGS",
				"Expected stdio without arguments, --safe-mode, or --self-check",
			);
		}
	}
	if (sawSafeModeFlag) return { mode, safeMode: true, safeModeReason: "cli_flag" };
	if (isDroneSafeMode(env)) return { mode, safeMode: true, safeModeReason: "env_var" };
	return { mode, safeMode: false, safeModeReason: "none" };
}

export function parseCliArgs(argv: readonly string[]): CliMode {
	return parseCliOptions(argv, {}).mode;
}

function verifyBundledAgents(agentsDir: string): number {
	const entries = Object.entries(botDigests);
	for (const [name, expectedHex] of entries) {
		const filePath = join(agentsDir, name);
		if (!existsSync(filePath)) {
			throw new NshHostError("INSECURE_RUNTIME", `Missing bundled agent definition: ${name}`);
		}
		const st = lstatSync(filePath);
		if (st.isSymbolicLink() || !st.isFile()) {
			throw new NshHostError("INSECURE_RUNTIME", `Bundled agent must be a regular file: ${name}`);
		}
		const actual = Buffer.from(createHash("sha256").update(readFileSync(filePath)).digest("hex"), "utf8");
		const expected = Buffer.from(expectedHex, "utf8");
		if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
			throw new NshHostError("INSECURE_RUNTIME", `Bundled agent SHA-256 mismatch: ${name}`);
		}
	}
	return entries.length;
}

function readExpectedHostSha256(env: NodeJS.ProcessEnv): string | undefined {
	const hasVar = Object.hasOwn(env, "DRONE_NSH_HOST_SHA256");
	const raw = env.DRONE_NSH_HOST_SHA256;
	if (env.DRONE_NSH_PACKAGED === "1" && !hasVar) {
		throw new NshHostError("INSECURE_RUNTIME", "Packaged mode requires DRONE_NSH_HOST_SHA256");
	}
	if (!hasVar) return undefined;
	return typeof raw === "string" ? raw.trim() : "";
}

async function verifyBundledExtensions(layout: ReturnType<typeof resolveHostLayout>) {
	const { bundledExtensionPaths, harnessPackage, isReadonlyEntry, readBundledExtensions } = await import(
		"../extensions/bundled"
	);
	const { hasBundledFastbrain } = await import("../extensions/fastbrain");
	const bundled = readBundledExtensions(layout.extensionRoots);
	if (!bundled.some((item) => item.name === "@gyoungwe/drone-harness")) {
		throw new NshHostError("INSECURE_RUNTIME", "Missing bundled @gyoungwe/drone-harness in extensionRoots");
	}
	const harness = harnessPackage(bundled);
	if (!harness.entries.every((entry) => existsSync(entry))) {
		throw new NshHostError("INSECURE_RUNTIME", "Incomplete bundled @gyoungwe/drone-harness entries");
	}
	const hasContracts = layout.extensionRoots.some((root) =>
		existsSync(join(root, "@gyoungwe", "drone-contracts", "package.json")),
	);
	if (!hasContracts) {
		throw new NshHostError("INSECURE_RUNTIME", "Missing bundled @gyoungwe/drone-contracts in extensionRoots");
	}
	const fastbrainVerified = hasBundledFastbrain(layout.extensionRoots);
	const fastbrainPkg = bundled.find((item) => item.name === "@gyoungwe/pi-fastbrain");
	const mainSessionEntries = bundledExtensionPaths(bundled, "main");
	const fastbrainInSessionEntries = Boolean(
		fastbrainPkg?.entries.some(
			(entry) => !isReadonlyEntry(entry) && mainSessionEntries.includes(entry) && existsSync(entry),
		),
	);
	if (
		layout.mode === "packaged" &&
		bundled.length > 1 &&
		(!fastbrainVerified || !fastbrainInSessionEntries)
	) {
		throw new NshHostError(
			"INSECURE_RUNTIME",
			"Missing bundled @gyoungwe/pi-fastbrain in packaged extensionRoots or main session entries",
		);
	}
	return { bundledExtensionsCount: bundled.length, fastbrainVerified, fastbrainInSessionEntries };
}

export async function runSelfCheck(): Promise<SelfCheckResult> {
	const expectedHostSha256 = readExpectedHostSha256(process.env);
	const layout = resolveHostLayout({ env: process.env, entryUrl: import.meta.url });
	assertSecureNodeRuntime({
		mode: layout.mode,
		bundleDir: layout.bundleDir ?? undefined,
		entryUrl: import.meta.url,
	});
	const integrity = assertHostIntegrity({
		mode: layout.mode,
		bundleDir: layout.bundleDir ?? undefined,
		entryUrl: import.meta.url,
		expectedSha256: expectedHostSha256,
	});
	const agentsVerified = verifyBundledAgents(layout.bundledBotsDir);
	const extCheck = await verifyBundledExtensions(layout);
	// Verify core modules load cleanly without requiring source-tree dev tools.
	await import("./daemon");
	await import("../create-backend");
	await import("../storage/host-signing-key");
	await import("./extension-state");
	await import("../session-engine/engine");

	const result: SelfCheckResult = {
		ok: true,
		mode: layout.mode,
		bundleDir: layout.bundleDir,
		entry: layout.entryPath,
		entrySha256: integrity.entrySha256,
		bundledBotsDir: layout.bundledBotsDir,
		extensionRoots: layout.extensionRoots,
		agentsVerified,
		bundledExtensionsCount: extCheck.bundledExtensionsCount,
		harnessVerified: true,
		fastbrainVerified: extCheck.fastbrainVerified,
		fastbrainInSessionEntries: extCheck.fastbrainInSessionEntries,
	};
	process.stdout.write(`${JSON.stringify(result)}\n`);
	return result;
}

function createBackendLoader(
	layout: ReturnType<typeof resolveHostLayout>,
	createHostPdfRenderer: typeof import("./daemon").createHostPdfRenderer,
	onResetter: (fn: () => Promise<unknown>) => void,
) {
	const extensionRoots = [...layout.extensionRoots];
	return async (callHost: HostCallInvoker) => {
		const { createBackend } = await import("../create-backend");
		const { localFileKeyProtector } = await import("../storage/host-signing-key");
		const { extensionFilter } = await import("./extension-state");
		const { getAgentDir } = await import("../session-engine/engine");
		const agentDir = getAgentDir();
		const desktopIntegration = {
			extensionPackageRoots: extensionRoots,
			appendSystemPrompt: [],
			additionalSkillPaths: [],
			extensionFactoryForPath: extensionFilter(agentDir, extensionRoots),
		};
		const extraBundledDirs =
			layout.mode === "packaged" && layout.bundleDir
				? [
						join(
							layout.bundleDir,
							"extension-packages",
							"node_modules",
							"@gyoungwe",
							"drone-harness",
							"agents",
						),
					]
				: undefined;
		const backend = createBackend({
			dailyDiscovery: false,
			hostKeyProtector: localFileKeyProtector,
			bundledBots: {
				dir: layout.bundledBotsDir,
				...(extraBundledDirs ? { extraDirs: extraBundledDirs } : {}),
				digests: botDigests,
				hotSlotTrust: { agentDir },
			},
			desktopIntegration,
			renderPdfPages: createHostPdfRenderer(() => callHost),
		});
		try {
			await backend.sessions.init();
			onResetter(() => backend.knowledgeRead.act("resetHost", {}));
			return backend;
		} catch (error) {
			await backend.dispose();
			throw error;
		}
	};
}

export async function runNshHostCli(
	argv: readonly string[] = process.argv.slice(2),
): Promise<NshHostDaemon | null> {
	const cliOptions = parseCliOptions(argv, process.env);
	if (cliOptions.mode === "self-check") {
		await runSelfCheck();
		return null;
	}
	if (cliOptions.safeMode) process.env[DRONE_SAFE_MODE_ENV] = "1";
	const expectedHostSha256 = readExpectedHostSha256(process.env);
	const layout = resolveHostLayout({ env: process.env, entryUrl: import.meta.url });
	assertSecureNodeRuntime({
		mode: layout.mode,
		bundleDir: layout.bundleDir ?? undefined,
		entryUrl: import.meta.url,
	});
	const integrity = assertHostIntegrity({
		mode: layout.mode,
		bundleDir: layout.bundleDir ?? undefined,
		entryUrl: import.meta.url,
		expectedSha256: expectedHostSha256,
	});
	const write = process.stdout.write.bind(process.stdout);
	const output = new Writable({
		write(chunk, _encoding, done) {
			write(chunk, done);
		},
	});
	if (isMain) process.stdout.write = process.stderr.write.bind(process.stderr);

	const { createHostPdfRenderer, startNshHostDaemon } = await import("./daemon");
	let resetKnowledge: (() => Promise<unknown>) | undefined;
	const daemon = await startNshHostDaemon({
		extensionRoots: [...layout.extensionRoots],
		verifiedIntegrity: integrity,
		safeMode: cliOptions.safeMode,
		safeModeReason: cliOptions.safeModeReason,
		stdio: { input: process.stdin, output },
		backend: createBackendLoader(layout, createHostPdfRenderer, (fn) => {
			resetKnowledge = fn;
		}),
		async activateVault(path) {
			if (process.env.PI_KNOWLEDGE_DIR === path) return;
			process.env.PI_KNOWLEDGE_DIR = path;
			await resetKnowledge?.();
		},
		onShutdown: () => {
			process.stdin.pause();
			process.exitCode = 0;
		},
	});
	const handleSignal = () => {
		void daemon.shutdown().finally(() => {
			process.exit(0);
		});
	};
	process.once("SIGINT", handleSignal);
	process.once("SIGTERM", handleSignal);
	return daemon;
}

function isMainEntry(): boolean {
	const arg = process.argv[1];
	if (!arg) return false;
	const selfPath = fileURLToPath(import.meta.url);
	try {
		return realpathSync(arg) === realpathSync(selfPath);
	} catch {
		return resolve(arg) === resolve(selfPath);
	}
}

const isMain = isMainEntry();

if (isMain) {
	void runNshHostCli().catch((error: unknown) => {
		process.stderr.write(`[nsh-host] fatal: ${sanitizeErrorMessage(error)}\n`);
		process.exit(1);
	});
}
