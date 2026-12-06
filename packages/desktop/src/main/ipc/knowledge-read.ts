import type { BackendServices } from "@drone/backend";
import { KnowledgeReadContract } from "@drone/shared";
import { bindContract } from "./bind-contract";
import { assertMainFrame, isMobileCallerEvent } from "./caller-guard";

/** `pi-knowledge` read queries & host-controlled management actions for V2 知识与记忆. */
export function registerKnowledgeReadIpc(services: Pick<BackendServices, "knowledgeRead">): void {
	bindContract(
		KnowledgeReadContract,
		{
			query: ({ query, input, cwd }) => services.knowledgeRead.query(query, input, cwd),
			act: ({ action, input, cwd }) => services.knowledgeRead.act(action, input, cwd),
		},
		{
			beforeInvoke: (event, _contract, method) => {
				if (method === "act" && isMobileCallerEvent(event)) {
					throw new Error("Knowledge management actions require the desktop main frame");
				}
				assertMainFrame(event, "Knowledge reads", method);
			},
		},
	);
}
