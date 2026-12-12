import { join } from "node:path";
import { AGENT_WORK_REL } from "./channel";
export function agentWorkRoot(cwd: string): string {
	return join(cwd, AGENT_WORK_REL);
}
