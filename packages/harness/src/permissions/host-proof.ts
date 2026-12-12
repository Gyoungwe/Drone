import { timingSafeEqual } from "node:crypto";
import { HOST_GATE_SECRET_KEY, signHostGateChallenge } from "@gyoungwe/drone-contracts/permissions";
export function verifyHostGateProof(
	challenge: string,
	sessionId: string | undefined,
	proof: unknown,
): boolean {
	if (typeof proof !== "string" || proof.length === 0) return false;
	const secret = (globalThis as Record<PropertyKey, unknown>)[Symbol.for(HOST_GATE_SECRET_KEY)];
	if (!Buffer.isBuffer(secret)) return false;
	const expected = Buffer.from(signHostGateChallenge(secret, challenge, sessionId), "utf8");
	const actual = Buffer.from(proof, "utf8");
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}
