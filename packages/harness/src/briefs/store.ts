import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { atomicWriteFile as writeAtomic } from "../fs-json.ts";
import { BRIEF_MAX } from "./brief-text.ts";

const EntrySchema = Type.Object(
	{
		zh: Type.String({ minLength: 1, maxLength: BRIEF_MAX }),
		source: Type.Union([Type.Literal("model"), Type.Literal("user")]),
		/** Fingerprint of the source at generation time; empty for user briefs (they never go stale). */
		fingerprint: Type.String({ maxLength: 64 }),
		updatedAt: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type BriefEntry = Static<typeof EntrySchema>;

const FileSchema = Type.Object(
	{ v: Type.Literal(1), briefs: Type.Record(Type.String(), EntrySchema) },
	{ additionalProperties: false },
);
type BriefFile = Static<typeof FileSchema>;

/** `~/.pi/agent/drone/resource-briefs.json`; same shape as the host's `drone-resource-briefs.json`. */
export function briefsFile(agentDir: string): string {
	return join(agentDir, "drone", "resource-briefs.json");
}

export class BriefStoreCorruptedError extends Error {
	constructor(
		readonly path: string,
		reason: string,
	) {
		super(`Resource brief file ${path} is unusable: ${reason}`);
		this.name = "BriefStoreCorruptedError";
	}
}

/** Returning undefined deletes the entry; returning `current` leaves it as is. */
type BriefChange = (current: BriefEntry | undefined) => BriefEntry | undefined;

export interface BriefStore {
	read(): Record<string, BriefEntry>;
	change(key: string, apply: BriefChange): Promise<BriefEntry | undefined>;
}

/**
 * Key → brief. A corrupt or wrong-shape file is an error for reads and writes alike (never replaced by an
 * empty table, which would drop every brief). Writes are serialized in-process, atomic, and read back.
 */
export function createBriefStore(path: string): BriefStore {
	const read = (): BriefFile => {
		if (!existsSync(path)) return { v: 1, briefs: {} };
		const text = readFileSync(path, "utf8");
		const parsed = ((): unknown => {
			try {
				return JSON.parse(text);
			} catch (error) {
				throw new BriefStoreCorruptedError(path, (error as Error).message);
			}
		})();
		if (!Check(FileSchema, parsed)) throw new BriefStoreCorruptedError(path, "invalid shape");
		return parsed;
	};
	const queue: { tail: Promise<unknown> } = { tail: Promise.resolve() };

	async function write(key: string, apply: BriefChange): Promise<BriefEntry | undefined> {
		const file = read();
		const expected = apply(file.briefs[key]);
		if (expected && !Check(EntrySchema, expected)) throw new Error(`Resource brief ${key} is invalid`);
		if (expected) file.briefs[key] = expected;
		else delete file.briefs[key];
		await writeAtomic(path, `${JSON.stringify(file, null, "\t")}\n`);
		const stored = read().briefs[key];
		if (JSON.stringify(stored) !== JSON.stringify(expected))
			throw new Error(`Resource brief ${key} did not read back as written`);
		return stored;
	}

	return {
		read: () => read().briefs,
		change(key, apply) {
			const run = queue.tail.then(() => write(key, apply));
			// The caller gets `run` and its error; the queue only needs to know it settled.
			queue.tail = run.then(
				() => undefined,
				() => undefined,
			);
			return run;
		},
	};
}
