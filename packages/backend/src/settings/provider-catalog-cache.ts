import { statSync } from "node:fs";
import { join } from "node:path";
import type { ProviderInfo } from "@drone/shared";
import { antigravityCredentialPaths } from "../session-engine/antigravity-cli-login";

interface CachedCatalog {
	readonly agentDir: string;
	readonly fingerprint: string;
	readonly populatedAt: number;
	readonly providers: readonly ProviderInfo[];
}

const DEFAULT_CATALOG_TTL_MS = 10_000;

function statStamp(path: string): string {
	const st = statSync(path, { throwIfNoEntry: false });
	return st ? `${st.mtimeMs}:${st.size}` : "-";
}

export function probeProviderCatalogFingerprint(agentDir: string): string {
	return [
		agentDir,
		statStamp(join(agentDir, "auth.json")),
		statStamp(join(agentDir, "models.json")),
		...antigravityCredentialPaths(agentDir).map(statStamp),
	].join("|");
}

/**
 * Short-lived local provider catalog cache with file-mtime validation and
 * in-flight coalescing. Invalidated immediately on any auth or model mutation.
 */
export class ProviderCatalogCache {
	private cached: CachedCatalog | null = null;
	private inFlight: {
		agentDir: string;
		fingerprint: string;
		generation: number;
		promise: Promise<ProviderInfo[]>;
	} | null = null;
	private generation = 0;

	constructor(
		private readonly ttlMs = DEFAULT_CATALOG_TTL_MS,
		private readonly now: () => number = () => Date.now(),
		private readonly fingerprintFor: (agentDir: string) => string = probeProviderCatalogFingerprint,
	) {}

	invalidate(): void {
		this.generation += 1;
		this.cached = null;
		this.inFlight = null;
	}

	async getOrLoad(agentDir: string, loader: () => Promise<ProviderInfo[]>): Promise<ProviderInfo[]> {
		const fingerprint = this.fingerprintFor(agentDir);
		if (
			this.cached &&
			this.cached.agentDir === agentDir &&
			this.cached.fingerprint === fingerprint &&
			this.now() - this.cached.populatedAt < this.ttlMs
		) {
			return [...this.cached.providers];
		}

		if (
			this.inFlight &&
			this.inFlight.agentDir === agentDir &&
			this.inFlight.fingerprint === fingerprint &&
			this.inFlight.generation === this.generation
		) {
			return [...(await this.inFlight.promise)];
		}

		const gen = this.generation;
		const promise = loader()
			.then((providers) => {
				if (this.generation === gen) {
					this.cached = {
						agentDir,
						fingerprint,
						populatedAt: this.now(),
						providers: [...providers],
					};
				}
				return providers;
			})
			.finally(() => {
				if (this.inFlight?.promise === promise) {
					this.inFlight = null;
				}
			});
		this.inFlight = { agentDir, fingerprint, generation: gen, promise };
		return [...(await promise)];
	}
}
