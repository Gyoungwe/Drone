import type { AskRequest, AskResolved } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { AskGate } from "../src/session/ask-gate";
import { SessionService } from "../src/session-service";

describe("AskGate and SessionService.onAskResolved", () => {
	it("fires onResolved once when a pending ask is aborted or disposed", async () => {
		const sent: AskRequest[] = [];
		const resolved: AskResolved[] = [];
		const gate = new AskGate(
			(req) => {
				sent.push(req);
				return true;
			},
			(result) => resolved.push(result),
		);
		gate.bindSession("s-ask");

		const abortController = new AbortController();
		const abortedPromise = gate.ask({ kind: "input", title: "Input?" }, abortController.signal);
		abortController.abort();
		expect(await abortedPromise).toEqual({ kind: "cancel" });

		const disposedPromise = gate.ask({ kind: "select", title: "Pick?", options: ["A"] });
		gate.dispose();
		expect(await disposedPromise).toEqual({ kind: "cancel" });

		expect(sent).toHaveLength(2);
		expect(resolved).toEqual([
			{ sessionId: "s-ask", requestId: sent[0].id },
			{ sessionId: "s-ask", requestId: sent[1].id },
		]);
	});

	it("forwards ask resolution through SessionService.onAskResolved and supports unsubscribe", async () => {
		const service = new SessionService();
		try {
			const received: AskResolved[] = [];
			const off = service.onAskResolved((result) => received.push(result));
			service.onAskRequest(() => undefined);

			const gate = new AskGate(
				(req) => service.dispatchAskRequest(req),
				(result) => service.dispatchAskResolved(result),
			);
			gate.bindSession("s-svc");
			service.registerAskGate("s-svc", gate);

			const pending = gate.ask({ kind: "input", title: "Name?" });
			gate.dispose();
			await pending;

			expect(received).toHaveLength(1);
			expect(received[0].sessionId).toBe("s-svc");

			off();
			const afterOff = gate.ask({ kind: "input", title: "Again?" });
			gate.dispose();
			await afterOff;
			expect(received).toHaveLength(1);
		} finally {
			await service.dispose();
		}
	});
});
