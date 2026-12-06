import {
	type BackendServices,
	openInstitutionalLoginWindow,
	openInstitutionalUrlInWindow,
	setInstitutionalBrowserPort,
} from "@drone/backend";
import { InstitutionalContract } from "@drone/shared";
import { createElectronInstitutionalBrowserPort } from "../institutional-window";
import { bindContract, type ContractImplementation } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

export function registerInstitutionalIpc(services: Pick<BackendServices, "institutional">): void {
	setInstitutionalBrowserPort(createElectronInstitutionalBrowserPort());
	const service = services.institutional;
	const implementation: ContractImplementation<typeof InstitutionalContract> = {
		getStatus: () => service.getStatus(),
		saveConfig: (input) => service.saveConfig(input),
		openLogin: (...args) => openInstitutionalLoginWindow(args[0]),
		openUrl: (url) => openInstitutionalUrlInWindow(url),
		clear: () => service.clear(),
		testAccess: (url) => service.testAccess(url),
	};
	bindContract(InstitutionalContract, implementation, {
		beforeInvoke: (event, _contract, method) => {
			if (method !== "getStatus") assertMainFrame(event, "Institutional", method);
		},
	});
}
