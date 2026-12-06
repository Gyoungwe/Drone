import {
	type ClientOf,
	createContractClient,
	type DomainContract,
	HostApiValidationFailure,
	type IpcTransportLike,
	isHostApiValidationEnvelope,
} from "@drone/shared";
import { ipcRenderer } from "electron";

interface ContextBridgeLike {
	exposeInMainWorld(key: string, api: unknown): void;
}

export interface ExposeContractOptions {
	ipc?: IpcTransportLike;
	bridge?: ContextBridgeLike;
	globalName?: string;
}

export { HostApiValidationFailure, isHostApiValidationEnvelope };

/**
 * Build an invoke + event client from a host contract and expose it to the
 * renderer. Every event subscription returns a listener-specific unsubscribe.
 */
export function exposeContract<TContract extends DomainContract>(
	contract: TContract,
	options: ExposeContractOptions = {},
): ClientOf<TContract> {
	const client = createContractClient(contract, options.ipc ?? ipcRenderer);
	if (options.bridge) options.bridge.exposeInMainWorld(options.globalName ?? contract.name, client);
	return client;
}
