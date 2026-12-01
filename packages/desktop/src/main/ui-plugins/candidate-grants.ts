import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { PluginRuntimeSource } from "@drone/backend";
import { installedPackageHash } from "./installed-package-sources";
import type { PluginGrantStore } from "./plugin-grant-store";

interface ProbedCandidate {
	readonly pluginId: string;
	readonly candidateRoot: string;
	/** Where the source sits below the candidate `node_modules`, so below the published one too. */
	readonly relativeRoot: string;
	readonly contentHash?: string;
}

const UNVERIFIABLE_CODES = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "ENAMETOOLONG"]);

/**
 * The grants a user answers while one install or update verifies its
 * candidate in a staging directory.  The startup approval and directory
 * grants are recorded against the staging root, as for any other source;
 * when the operation settles they follow the content to its published root,
 * or are dropped when the operation failed, rolled back, or the published
 * content is not what the user approved.
 */
export class CandidateGrantSettlement {
	private candidateModules?: string;
	private publishedModules?: string;
	private readonly probed: ProbedCandidate[] = [];

	constructor(
		private readonly grants: PluginGrantStore,
		private readonly hash: (root: string) => string = installedPackageHash,
	) {}

	/** The candidate `node_modules` the probe activates from. */
	stagedAt(modules: string): void {
		this.candidateModules = modules;
	}

	/** The `node_modules` the candidate is published into. */
	publishesTo(modules: string): void {
		this.publishedModules = modules;
	}

	async probing(source: PluginRuntimeSource): Promise<void> {
		if (!this.candidateModules) throw new Error("Candidate probe ran before its staging inspection");
		const canonicalModules = await realpath(this.candidateModules);
		const canonicalSource = await realpath(source.packageRoot);
		const relativeRoot = relative(canonicalModules, canonicalSource);
		if (
			canonicalModules !== this.candidateModules ||
			canonicalSource !== source.packageRoot ||
			!relativeRoot ||
			isAbsolute(relativeRoot) ||
			relativeRoot === ".." ||
			relativeRoot.startsWith(`..${sep}`)
		)
			throw new Error("Candidate source is outside its staging directory");
		this.probed.push({
			pluginId: source.pluginId,
			candidateRoot: source.packageRoot,
			relativeRoot,
			contentHash: source.contentHash,
		});
	}

	/** Carry each probed source's grants to its published root, or drop them; every staging record is settled once. */
	async settle(published: boolean): Promise<void> {
		for (const candidate of this.probed.splice(0)) {
			const root = published ? await this.publishedRoot(candidate).catch(() => undefined) : undefined;
			await this.grants.settleCandidate(candidate.pluginId, candidate.candidateRoot, root);
		}
	}

	/** The canonical published root holding exactly the content the user approved, if any. */
	private async publishedRoot(candidate: ProbedCandidate): Promise<string | undefined> {
		if (!this.publishedModules || !candidate.contentHash) return undefined;
		try {
			const root = join(this.publishedModules, candidate.relativeRoot);
			if ((await realpath(root)) !== root || this.hash(root) !== candidate.contentHash) return undefined;
			return root;
		} catch (error) {
			if (UNVERIFIABLE_CODES.has((error as NodeJS.ErrnoException).code ?? "")) return undefined;
			throw error;
		}
	}
}
