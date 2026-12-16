import { appendFile, readFile } from "node:fs/promises";
import { createLogger } from "../log";
import { resolveGlobalMemoryDir } from "../services/memory-global-dir";
import type { MemoryChange } from "./harness";
import type { PiCoreLocation, PiCoreSource } from "./pi-core-library";

const log = createLogger("memory-receipts");

/**
 * Host ledger of pi-core memory changes. A `memory_save` tool result is only a claim: it is
 * recorded once pi-core's own `.history.jsonl` (read through its library) holds the same revision
 * and hash, then read back. The entry text never enters the ledger.
 */
export class MemoryReceiptLedger {
	constructor(
		private readonly file: string,
		private readonly piCore: PiCoreSource,
		private readonly agentDir?: () => string,
	) {}

	async record(sessionId: string, cwd: string, change: MemoryChange): Promise<boolean> {
		const layer = change.layer === "global" ? "global" : "project";
		const location: PiCoreLocation =
			layer === "global"
				? { layer, globalDir: resolveGlobalMemoryDir({ agentDir: this.agentDir?.() }) }
				: { layer, projectPath: cwd };
		const { revisions } = (await this.piCore.lib()).memoryHistory(location, change.file);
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
		// Concurrent receipts may append after this one, so look for the whole line, not the last one.
		if (!(await readFile(this.file, "utf8")).split("\n").includes(line))
			throw new Error("Memory receipt ledger read-back mismatch");
		return true;
	}
}
