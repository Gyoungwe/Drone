import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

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
	"analysis.md": "de0f0d23ec6b39a68176e5186b729b408826abc3ca1f4354d039cdc19a5a0c97",
	"knowledge.md": "04c8ffd69476cc9a33ae889db5fda476d861e99acbd513c213162ade142c44de",
	"literature.md": "8ac3ea3b0c4ec5facaee523407a1dd0c5c7c9ba7a9dfbd6f1a74160132dfba5c",
	"main.md": "a7fe96356b58e35b390c9344752f92307ebcfeaea08d54004525835d67583de8",
	"review.md": "0b46c7f08f32620dc9c0f040793d050d64e8eb1969c6a026ee0b8f3a725842ca",
};

export type CliMode = "stdio" | "self-check";

export interface SelfCheckResult {
	readonly ok: true;
	readonly mode: "packaged" | "development";
	readonly bundleDir: string | null;
	readonly entry: string;
	readonly entrySha256: string | null;
	readonly bundledBotsDir: string;
	readonly extensionRoots: readonly string[];
	readonly agentsVerified: number;
}

export function parseCliArgs(argv: readonly string[]): CliMode {
	if (argv.length === 0) return "stdio";
	if (argv.length === 1 && argv[0] === "--self-check") return "self-check";
	throw new NshHostError("INVALID_ARGS", "Expected stdio without arguments or --self-check");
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
		const desktopIntegration = {
			extensionPackageRoots: extensionRoots,
			appendSystemPrompt: [],
			additionalSkillPaths: [],
			extensionFactoryForPath: extensionFilter(getAgentDir(), extensionRoots),
		};
		const backend = createBackend({
			dailyDiscovery: false,
			hostKeyProtector: localFileKeyProtector,
			bundledBots: { dir: layout.bundledBotsDir, digests: botDigests },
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
	if (parseCliArgs(argv) === "self-check") {
		await runSelfCheck();
		return null;
	}
	const expectedHostSha256 = readExpectedHostSha256(process.env);
	const layout = resolveHostLayout({ env: process.env, entryUrl: import.meta.url });
	assertSecureNodeRuntime({
		mode: layout.mode,
		bundleDir: layout.bundleDir ?? undefined,
		entryUrl: import.meta.url,
	});
	assertHostIntegrity({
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
