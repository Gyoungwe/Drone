import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { JsonStore } from "../json-store";
import { droneDir } from "../storage/drone-dir";
import { StorageRegistry } from "../storage/registry";
import type { DroneSettingsSnapshot, NshHostContext } from "./types";

/** NSH-only presentation data, kept out of Pi settings and session history. */
export function privateState<T>(
	ctx: Pick<NshHostContext, "backend" | "agentDir">,
	name: string,
	initial: () => T,
) {
	const root = join(droneDir(ctx.agentDir), "nsh");
	const path = join(root, `${name}.json`);
	const registry = ctx.backend.sessions?.getStorageRegistry?.() ?? new StorageRegistry();
	const { id } = registry.registerDiscoveredRoot("nsh", root, "nsh-host", "private");
	const store = new JsonStore<T>({ path, storageId: id, defaultValue: initial, mode: 0o600 });
	const check = async () => {
		for (const p of [droneDir(ctx.agentDir), root, path]) {
			const info = await lstat(p).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			});
			if (info?.isSymbolicLink()) throw Error("Unsafe NSH storage");
		}
	};
	return {
		async read() {
			await check();
			return store.readStrict();
		},
		update(mutate: (draft: T) => T) {
			return store.updateChecked(mutate, {
				check,
				async readBack(value) {
					const actual = await readFile(path, "utf8");
					if (JSON.stringify(value, null, 2) !== actual.trimEnd())
						throw Error("NSH state verification failed");
					return value;
				},
			});
		},
	};
}

/** Only the fallback notice belongs to the UI. Bindings stay in the existing bot services. */
export function preferences(ctx: NshHostContext) {
	return privateState<
		DroneSettingsSnapshot & { fallbackBotIds?: string[]; botAvatarOverrides?: Record<string, string> }
	>(ctx, "settings", () => ({
		language: "zh",
		defaultModel: "",
		autoCompact: true,
		permissionMode: "default",
	}));
}
