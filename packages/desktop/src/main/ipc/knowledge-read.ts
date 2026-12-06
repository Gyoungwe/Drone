import type { BackendServices } from "@drone/backend";
import { KnowledgeReadContract } from "@drone/shared";
import { bindContract } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

/** `pi-knowledge:read` for the V2 知识与记忆 page; the backend forwards to the read-only entry. */
export function registerKnowledgeReadIpc(services: Pick<BackendServices, "knowledgeRead">): void {
	bindContract(
		KnowledgeReadContract,
		{ query: ({ query, input, cwd }) => services.knowledgeRead.query(query, input, cwd) },
		{ beforeInvoke: (event) => assertMainFrame(event, "Knowledge reads") },
	);
}
