import type { BackendServices } from "@drone/backend";
import { KnowledgeReadContract } from "@drone/shared";
import { BrowserWindow } from "electron";
import { bindContract } from "./bind-contract";

/** Vault reads come only from the application main frame, never from an embedded preview. */
function requireMainFrame(event: unknown): void {
	const invokeEvent = event as { sender?: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null };
	if (
		!invokeEvent.sender ||
		!BrowserWindow.fromWebContents(invokeEvent.sender) ||
		invokeEvent.senderFrame !== invokeEvent.sender.mainFrame
	)
		throw new Error("Knowledge reads require the application main frame");
}

/** `pi-knowledge:read` for the V2 知识与记忆 page; the backend forwards to the read-only entry. */
export function registerKnowledgeReadIpc(services: Pick<BackendServices, "knowledgeRead">): void {
	bindContract(
		KnowledgeReadContract,
		{ query: ({ query, input, cwd }) => services.knowledgeRead.query(query, input, cwd) },
		{ beforeInvoke: requireMainFrame },
	);
}
