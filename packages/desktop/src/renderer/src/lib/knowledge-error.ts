import { pushToast } from "../stores/toasts";

/** Report host knowledge navigation failures as a toast (main-process error prefix stripped). */
export function reportKnowledgeError(error: unknown) {
	const raw = error instanceof Error ? error.message : String(error);
	const text = raw.replace(/^Error invoking remote method '[^']+': Error:\s*/i, "").split("\n")[0] ?? raw;
	pushToast("error", "toast.knowledgeSetupFailed", text);
}
