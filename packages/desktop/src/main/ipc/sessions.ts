import type { BackendServices, SessionServicePort } from "@drone/backend";
import type { SessionsApi } from "@drone/shared";
import { SessionsContract } from "@drone/shared";
import { bindContract, type ContractImplementation } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

type SessionContractMethod = keyof typeof SessionsContract.methods & string;

const SESSIONS_READONLY = new Set<string>([
	"listSessions",
	"listAllSessions",
	"listSubagentSessions",
	"openSubagentSession",
	"getContextUsage",
	"getContextBreakdown",
	"getContextSegment",
	"getFollowUpMessages",
	"getPendingQueue",
	"listSlashCommands",
	"listSlashCommandsForCwd",
	"getLoadedResources",
	"getSessionMessages",
	"peekSubagentMessages",
	"getTodos",
	"listModels",
	"listProjectFiles",
	"listArchivedSessionIds",
]);

/** Register every session method through the schema-backed host contract. */
export function registerSessionsIpc(
	backendOrServices: SessionServicePort | Pick<BackendServices, "sessions">,
): void {
	const backend = "sessions" in backendOrServices ? backendOrServices.sessions : backendOrServices;
	const implementation = Object.fromEntries(
		(Object.keys(SessionsContract.methods) as SessionContractMethod[]).map((method) => {
			const fn = backend[method as keyof SessionsApi] as unknown;
			if (typeof fn !== "function") throw new Error(`Missing backend session method: ${method}`);
			return [
				method,
				(...args: unknown[]) => Reflect.apply(fn as (...args: unknown[]) => unknown, backend, args),
			];
		}),
	) as unknown as ContractImplementation<typeof SessionsContract>;

	bindContract(SessionsContract, implementation, {
		beforeInvoke: (event, _contract, method) => {
			if (!SESSIONS_READONLY.has(method)) assertMainFrame(event, "Sessions", method);
		},
	});
}
