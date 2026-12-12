import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HOST_GATE_SECRET_KEY } from "@gyoungwe/drone-contracts/permissions";

// Only the exact session_start context registered by the host can yield ownership.
export function isHostedStart(start: ExtensionContext | undefined): boolean {
	if (!start) return false;
	const ownsStart = Object.getOwnPropertyDescriptor(globalThis, Symbol.for(HOST_GATE_SECRET_KEY))?.value;
	return typeof ownsStart === "function" && ownsStart(start) === true;
}
