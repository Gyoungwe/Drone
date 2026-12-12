import { join } from "node:path";
import { AGENT_WORK_REL } from "./topic.ts";
export function agentWorkRoot(cwd: string): string {
	return join(cwd, AGENT_WORK_REL);
}
