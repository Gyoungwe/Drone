import { readBundledExtensions } from "../extensions/bundled";
import { insidePath } from "../session-engine/package-allowlist";
import { privateState } from "./state";
import type { NshHostContext } from "./types";

export function disabledExtensions(ctx: Pick<NshHostContext, "agentDir" | "backend">) {
	return privateState<string[]>(ctx, "disabled-extensions", () => []);
}
export function extensionFilter(agentDir: string, roots: string[]) {
	const packages = readBundledExtensions(roots);
	const state = disabledExtensions({ agentDir, backend: {} });
	return async (path: string) => {
		const ids = await state.read();
		if (ids.some((id) => insidePath(packages.find((p) => p.key === id)?.root ?? id, path)))
			return () => undefined;
		return undefined;
	};
}
