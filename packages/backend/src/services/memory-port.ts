import { MEMORY_ERROR_CODES, type MemoryProjectStatus } from "@drone/shared";
import type {
	PiCoreGroomApplyInput,
	PiCoreGroomApplyResult,
	PiCoreGroomPreviewResult,
	PiCoreLocation,
	PiCoreResolveMemoryProposalInput,
	PiCoreResolveMemoryProposalResult,
	PiCoreSource,
} from "../extensions/pi-core-library";
import { projectLayerAvailable } from "../memory/placement";
import { resolveGlobalMemoryDir } from "./memory-global-dir";
import { createMemoryUserPort, type MemoryUserPort, type MemoryUserPortOptions } from "./memory-user-port";

export interface MemoryServicePort extends MemoryUserPort {
	projectMemoryCount(cwd: string): Promise<number>;
	copyProjectMemories(source: string, target: string): Promise<number>;
	clear(cwd: string): Promise<MemoryProjectStatus>;
	clearProject(cwd: string, options: { confirm: true }): Promise<{ cleared: number }>;
	resolveProposal?(input: PiCoreResolveMemoryProposalInput): Promise<PiCoreResolveMemoryProposalResult>;
	groomPreview?(
		location: PiCoreLocation,
		options?: { readonly limit?: number },
	): Promise<PiCoreGroomPreviewResult | null>;
	groomApply?(location: PiCoreLocation, input: PiCoreGroomApplyInput): Promise<PiCoreGroomApplyResult>;
}

function resolveGroomLocation(location: PiCoreLocation, resolveGlobalDir: () => string): PiCoreLocation {
	if (
		location.layer === "project" &&
		(!location.projectPath || !projectLayerAvailable(location.projectPath))
	) {
		throw new Error(MEMORY_ERROR_CODES.projectLayerUnavailable);
	}
	return location.layer === "global" && location.globalDir === undefined
		? { layer: "global", globalDir: resolveGlobalDir() }
		: location;
}

function createGroomMethods(piCore: PiCoreSource, resolveGlobalDir: () => string) {
	return {
		groomPreview: async (location: PiCoreLocation, groomOptions?: { readonly limit?: number }) => {
			const resolvedLocation = resolveGroomLocation(location, resolveGlobalDir);
			const lib = await piCore.lib();
			if (typeof lib.groomPreview !== "function") return null;
			return lib.groomPreview(resolvedLocation, groomOptions);
		},
		groomApply: async (location: PiCoreLocation, input: PiCoreGroomApplyInput) => {
			const resolvedLocation = resolveGroomLocation(location, resolveGlobalDir);
			const lib = await piCore.lib();
			if (typeof lib.groomApply !== "function") {
				const err = new Error("Bundled pi-core does not export groomApply") as Error & { code?: string };
				err.code = "GROOM_UNSUPPORTED";
				throw err;
			}
			return lib.groomApply(resolvedLocation, input);
		},
	};
}

export function createMemoryServicePort(
	piCore: PiCoreSource,
	options: MemoryUserPortOptions = {},
): MemoryServicePort {
	// Only imported observations are in scope. Never clear user or bot durable files.
	const clear = async (cwd: string) => {
		if (!projectLayerAvailable(cwd)) throw new Error(MEMORY_ERROR_CODES.projectLayerUnavailable);
		const lib = await piCore.lib();
		const location = { layer: "project" as const, projectPath: cwd };
		const files = lib
			.listMemories(location)
			.entries.filter(
				(entry) =>
					/^observation_[a-f0-9]{64}\.md$/.test(entry.file) &&
					entry.sources?.some((source) => source.kind === "note" && source.ref.startsWith("sqlite:")),
			);
		let cleared = 0;
		for (const entry of files) if (lib.forgetMemoryAsUser(location, entry.file)) cleared++;
		return { cleared };
	};
	const resolveGlobalDir = () =>
		options.globalMemoryDir?.() ?? resolveGlobalMemoryDir({ agentDir: options.agentDir?.() });
	return {
		...createMemoryUserPort(piCore, options),
		...createGroomMethods(piCore, resolveGlobalDir),
		projectMemoryCount: async (cwd) => (await piCore.lib()).projectMemoryCount(cwd),
		copyProjectMemories: async (source, target) => (await piCore.lib()).copyProjectMemories(source, target),
		clear: async (cwd) => {
			await clear(cwd);
			return { enabled: true, count: 0, lastLoaded: 0 };
		},
		clearProject: (cwd, options) => {
			if (options?.confirm !== true) throw new Error(MEMORY_ERROR_CODES.clearNeedsConfirm);
			return clear(cwd);
		},
		resolveProposal: async (input) => {
			if (input.choice === "project" && (!input.projectPath || !projectLayerAvailable(input.projectPath))) {
				throw new Error(MEMORY_ERROR_CODES.projectLayerUnavailable);
			}
			const lib = await piCore.lib();
			if (typeof lib.resolveMemoryProposal !== "function") {
				throw new Error("Bundled pi-core does not export resolveMemoryProposal");
			}
			const normalizedInput =
				input.choice === "global" && input.globalDir === undefined
					? { ...input, globalDir: resolveGlobalDir() }
					: input;
			return lib.resolveMemoryProposal(normalizedInput);
		},
	};
}
