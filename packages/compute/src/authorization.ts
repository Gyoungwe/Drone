import { createHash } from "node:crypto";
import { stableStringify } from "@drone/shared";
import type { ComputeAuthorization } from "./types";

export function computeContractHash(authorization: Omit<ComputeAuthorization, "contractHash">): string {
	return createHash("sha256").update(stableStringify(authorization)).digest("hex");
}

export function createComputeAuthorization(
	authorization: Omit<ComputeAuthorization, "contractHash">,
): ComputeAuthorization {
	return { ...authorization, contractHash: computeContractHash(authorization) };
}
