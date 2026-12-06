import type { BackendServices } from "@drone/backend";
import { InstitutionalContract } from "@drone/shared";
import * as institutional from "../institutional-access";
import { bindContract, type ContractImplementation } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

export function registerInstitutionalIpc(_services?: Pick<BackendServices, "institutional">): void {
	const service = _services?.institutional;
	const implementation: ContractImplementation<typeof InstitutionalContract> = {
		getStatus: () => (service ? service.getStatus() : institutional.getStatus()),
		saveConfig: (input) => (service ? service.saveConfig(input) : institutional.saveConfig(input)),
		openLogin: (...args) => institutional.openInstitutionalLogin(args[0]),
		openUrl: (url) => institutional.openInstitutionalUrl(url),
		clear: () => (service ? service.clear() : institutional.clear()),
		testAccess: (url) => (service ? service.testAccess(url) : institutional.testAccess(url)),
	};
	bindContract(InstitutionalContract, implementation, {
		beforeInvoke: (event, _contract, method) => {
			if (method !== "getStatus") assertMainFrame(event, "Institutional", method);
		},
	});
}
