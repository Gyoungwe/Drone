import { fastbrainConfig } from "../../extensions/fastbrain";
import { NshHostError } from "../types";

export function taskAssistance(dir: string) {
	function installed() {
		const config = fastbrainConfig(dir);
		if (!config) throw new NshHostError("NOT_INSTALLED", "Task assistance is unavailable");
		return config;
	}
	async function read(config = fastbrainConfig(dir)) {
		if (!config) return { installed: false, mode: null, keySet: false };
		const { mode, keySet } = await config.read();
		return { installed: true, mode, keySet };
	}
	return {
		read: () => read(),
		async setMode(mode: unknown) {
			if (mode !== null && mode !== "local" && mode !== "jev")
				throw new NshHostError("INVALID_ARGS", "Invalid task assistance mode");
			const config = installed();
			await config.setMode(mode);
			return read(config);
		},
		async setKey(key: unknown) {
			if (key !== null && (typeof key !== "string" || !key.trim()))
				throw new NshHostError("INVALID_ARGS", "Invalid credential");
			const config = installed();
			try {
				await config.setKey(key);
				return await read(config);
			} catch {
				throw new NshHostError("WRITE_FAILED", "Could not update credential");
			}
		},
	};
}
