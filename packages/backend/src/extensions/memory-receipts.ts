import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createLogger } from "../log";
import type { BundledExtensionPackage } from "./bundled";
import type { MemoryChange } from "./harness";

const log = createLogger("memory-receipts");

interface MemoryLocation {
	readonly layer: "project" | "global";
	readonly projectPath?: string;
}
interface PiCoreLibrary {
	memoryHistory(
		location: MemoryLocation,
		file?: string,
	): { revisions: readonly { id: number; afterHash: string | null }[] };
}

/** pi-core's package-root library (README "Library"); never an extension entry. */
async function loadPiCore(pkg: BundledExtensionPackage): Promise<PiCoreLibrary> {
	const manifest = JSON.parse(await readFile(join(pkg.root, "package.json"), "utf8")) as {
		exports?: { "."?: { import?: string; default?: string } };
		main?: string;
	};
	const entry = manifest.exports?.["."]?.import ?? manifest.exports?.["."]?.default ?? manifest.main;
	if (!entry) throw new Error("pi-core has no library export");
	return (await import(pathToFileURL(join(pkg.root, entry)).href)) as PiCoreLibrary;
}

/**
 * Host ledger of pi-core memory changes. A `pi-core:memory.changed` payload is only a claim: it is
 * recorded once pi-core's own `.history.jsonl` (read through its library) holds the same revision
 * and hash, then read back. The entry text never enters the ledger.
 */
export class MemoryReceiptLedger {
	private library: Promise<PiCoreLibrary> | undefined;

	constructor(
		private readonly file: string,
		private readonly piCore: () => BundledExtensionPackage | undefined,
	) {}

	private lib(): Promise<PiCoreLibrary> {
		const pkg = this.piCore();
		if (!pkg) return Promise.reject(new Error("pi-core is not bundled"));
		this.library ??= loadPiCore(pkg);
		return this.library;
	}

	async record(sessionId: string, cwd: string, change: MemoryChange): Promise<boolean> {
		const layer = change.layer === "global" ? "global" : "project";
		const location: MemoryLocation = layer === "global" ? { layer } : { layer, projectPath: cwd };
		const { revisions } = (await this.lib()).memoryHistory(location, change.file);
		const match = revisions.some(
			(revision) => revision.id === change.revisionId && revision.afterHash === change.hash,
		);
		if (!match) {
			log.warn("memory change not found in pi-core history", { sessionId, file: change.file });
			return false;
		}
		const line = JSON.stringify({
			v: 1,
			at: new Date().toISOString(),
			sessionId,
			action: change.action,
			layer,
			file: change.file,
			revisionId: change.revisionId,
			hash: change.hash,
		});
		await appendFile(this.file, `${line}\n`, { mode: 0o600 });
		const back = (await readFile(this.file, "utf8")).trimEnd().split("\n").at(-1);
		if (back !== line) throw new Error("Memory receipt ledger read-back mismatch");
		return true;
	}
}
