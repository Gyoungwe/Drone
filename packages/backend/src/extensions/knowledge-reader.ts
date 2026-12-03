import { isAbsolute } from "node:path";
import type { KnowledgeReadQuery } from "@drone/shared";
import { type ExtensionReadHost, openExtensionReadHost } from "../session-engine/extension-read-host";
import { type BundledExtensionPackage, isReadonlyEntry } from "./bundled";

/** pi-knowledge 1.0 read topic (README "Events"); the read-only entry answers it. */
const READ_TOPIC = "pi-knowledge:read";

export interface KnowledgeReaderOptions {
	readonly agentDir: () => string;
	readonly bundled: () => readonly BundledExtensionPackage[];
	/** Test seam: replaces the hidden-session host. */
	readonly open?: typeof openExtensionReadHost;
}

/**
 * Pages without a chat session read the Vault through `pi-knowledge:read` (V2 知识与记忆). The
 * hidden host loads only pi-knowledge's read-only entry, once, on first use; every answer is the
 * extension's own view model, returned unchanged.
 */
export class KnowledgeReader {
	private host: Promise<ExtensionReadHost> | undefined;

	constructor(private readonly options: KnowledgeReaderOptions) {}

	async query(query: KnowledgeReadQuery, input: unknown, cwd?: string): Promise<unknown> {
		if (cwd !== undefined && !isAbsolute(cwd))
			throw new Error("Knowledge reads need an absolute project path");
		const host = await this.start();
		const answer = (await host.request(READ_TOPIC, {
			v: 1,
			query,
			input: input ?? {},
			...(cwd ? { cwd } : {}),
		})) as { v?: unknown; result?: unknown };
		if (answer?.v !== 1) throw new Error(`${READ_TOPIC}: unexpected answer`);
		return answer.result;
	}

	async dispose(): Promise<void> {
		const host = this.host;
		this.host = undefined;
		if (host) await (await host).dispose();
	}

	private start(): Promise<ExtensionReadHost> {
		if (this.host) return this.host;
		const pkg = this.options.bundled().find((item) => item.key === "pi-knowledge");
		const entries = pkg?.entries.filter(isReadonlyEntry) ?? [];
		if (!entries.length) return Promise.reject(new Error("pi-knowledge is not installed"));
		const agentDir = this.options.agentDir();
		const host = (this.options.open ?? openExtensionReadHost)({
			agentDir,
			cwd: agentDir,
			extensionPaths: entries,
		});
		this.host = host;
		host.catch(() => {
			if (this.host === host) this.host = undefined;
		});
		return host;
	}
}
