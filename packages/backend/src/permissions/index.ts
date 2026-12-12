import { homedir } from "node:os";
import { suggestPatternForHome } from "@gyoungwe/drone-contracts/permissions";
export const suggestPattern = (tool: string, input: Record<string, unknown>) =>
	suggestPatternForHome(tool, input, homedir());
export * from "@gyoungwe/drone-contracts/permissions";
export {
	loadPermissionConfig,
	probePermission,
	readPermissionAuditTail,
	readPermissionSettings,
	resetPermissionSettings,
	writePermissionSettings,
} from "./settings";
