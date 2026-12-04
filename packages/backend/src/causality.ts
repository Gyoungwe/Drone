import { randomUUID } from "node:crypto";
import {
	type CausalEnvelope,
	type CausalId,
	causalId,
	createCausalEnvelope,
	type RunAttemptId,
	runAttemptId,
} from "@drone/shared";

export function newRunAttemptId(): RunAttemptId {
	return runAttemptId(`run:${randomUUID()}`);
}

export function newEventId(): CausalId {
	return causalId(`event:${randomUUID()}`, "Event ID");
}

export function rootCausalEnvelope(id = newRunAttemptId()): CausalEnvelope {
	return createCausalEnvelope({ eventId: newEventId(), runAttemptId: id });
}
