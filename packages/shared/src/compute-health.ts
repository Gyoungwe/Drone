import type { ComputeHealthStatus, ComputeId } from "./compute";

export interface ComputeHealthSnapshot {
	checkedAt: string;
	hosts: Array<{
		id: ComputeId;
		alias: string;
		status: ComputeHealthStatus;
		checkedAt?: string;
		latencyMs?: number;
		details?: string;
		errorCode?: string;
	}>;
}
