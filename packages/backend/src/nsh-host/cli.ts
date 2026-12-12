import { resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import type { NshHostDaemon } from "./daemon";
import { assertSecureNodeRuntime, consumePipeToken, sanitizeErrorMessage } from "./hardening";
import { type HostCallInvoker, NshHostError } from "./types";

// Pin the five harness definitions independently of the files loaded at runtime.
// The pure Node host cannot import the desktop build's generated main-process module.
const botDigests = {
	"analysis.md": "de0f0d23ec6b39a68176e5186b729b408826abc3ca1f4354d039cdc19a5a0c97",
	"knowledge.md": "04c8ffd69476cc9a33ae889db5fda476d861e99acbd513c213162ade142c44de",
	"literature.md": "8ac3ea3b0c4ec5facaee523407a1dd0c5c7c9ba7a9dfbd6f1a74160132dfba5c",
	"main.md": "a7fe96356b58e35b390c9344752f92307ebcfeaea08d54004525835d67583de8",
	"review.md": "0b46c7f08f32620dc9c0f040793d050d64e8eb1969c6a026ee0b8f3a725842ca",
};
export interface ParsedCliArgs {
	readonly socketPath?: string;
	readonly cwd?: string;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
	let socketPath: string | undefined;
	let cwd: string | undefined;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--socket" && argv[i + 1]) {
			socketPath = argv[i + 1];
			i += 1;
		} else if (arg === "--cwd" && argv[i + 1]) {
			cwd = resolve(argv[i + 1] ?? "");
			i += 1;
		} else throw new NshHostError("INVALID_ARGS", "Unknown or incomplete CLI argument");
	}
	return {
		...(socketPath ? { socketPath } : {}),
		...(cwd ? { cwd } : {}),
	};
}

export async function runNshHostCli(argv: readonly string[] = process.argv.slice(2)): Promise<NshHostDaemon> {
	assertSecureNodeRuntime();
	const token = consumePipeToken();
	const parsed = parseCliArgs(argv);
	const write = process.stdout.write.bind(process.stdout);
	const output = new Writable({
		write(chunk, _encoding, done) {
			write(chunk, done);
		},
	});
	if (isMain && !parsed.socketPath) process.stdout.write = process.stderr.write.bind(process.stderr);

	const { createHostPdfRenderer, startNshHostDaemon } = await import("./daemon");

	const extensionRoots = ["../../../desktop/extension-packages/node_modules", "../../../../node_modules"].map(
		(path) => fileURLToPath(new URL(path, import.meta.url)),
	);
	let resetKnowledge: (() => Promise<unknown>) | undefined;
	async function load(callHost: HostCallInvoker) {
		const { createBackend } = await import("../create-backend");
		const { localFileKeyProtector } = await import("../storage/host-signing-key");
		const backend = createBackend({
			dailyDiscovery: false,
			hostKeyProtector: localFileKeyProtector,
			bundledBots: {
				dir: fileURLToPath(new URL("../../../harness/agents", import.meta.url)),
				digests: botDigests,
			},
			desktopIntegration: {
				extensionPackageRoots: extensionRoots,
				appendSystemPrompt: [],
				additionalSkillPaths: [],
			},
			...(parsed.cwd ? { defaultCwd: parsed.cwd } : {}),
			renderPdfPages: createHostPdfRenderer(() => callHost),
		});

		try {
			await backend.sessions.init();
			resetKnowledge = () => backend.knowledgeRead.act("resetHost", {});
			return backend;
		} catch (error) {
			await backend.dispose();
			throw error;
		}
	}
	const daemon = await startNshHostDaemon({
		extensionRoots,
		stdio: { input: process.stdin, output },
		token,
		backend: load,
		async activateVault(path) {
			if (process.env.PI_KNOWLEDGE_DIR === path) return;
			process.env.PI_KNOWLEDGE_DIR = path;
			await resetKnowledge?.();
		},
		...(parsed.socketPath ? { socketPath: parsed.socketPath } : {}),
		...(parsed.cwd ? { defaultCwd: parsed.cwd } : {}),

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

const isMain =
	typeof process.argv[1] === "string" &&
	(process.argv[1].endsWith("/nsh-host/cli.ts") || process.argv[1].endsWith("/nsh-host/cli.js"));

if (isMain) {
	void runNshHostCli().catch((error: unknown) => {
		process.stderr.write(`[nsh-host] fatal: ${sanitizeErrorMessage(error)}\n`);
		process.exit(1);
	});
}
