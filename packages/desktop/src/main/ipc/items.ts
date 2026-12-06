import type { BackendServices } from "@drone/backend";
import { channelOf, ITEMS_USER_MUTATIONS, ItemsContract } from "@drone/shared";
import { bindContract, type ContractImplementation } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

const MUTATIONS = new Set<string>(ITEMS_USER_MUTATIONS);

/**
 * B3 Items & Waits IPC: read views from `@gyoungwe/pi-bots/store` and main-frame-only `answerItem`.
 */
export function registerItemsIpc(
	services: Pick<BackendServices, "items">,
	sendToRenderer: (channel: string, payload: unknown) => void,
): () => void {
	const items = services.items;
	const implementation: ContractImplementation<typeof ItemsContract> = {
		listItems: (filter) => items.listItems(filter),
		getItem: (itemId) => items.getItem(itemId),
		answerItem: (itemId, choiceOrText) => items.answerItem(itemId, choiceOrText),
		closeItem: (itemId) => items.closeItem(itemId),
		listWaits: (filter) => items.listWaits(filter),
		cancelWait: (waitId) => items.cancelWait(waitId),
		triggerWaitNow: (waitId) => items.triggerWaitNow(waitId),
		updateWait: (input) => items.updateWait(input),
	};
	const unbind = bindContract(ItemsContract, implementation, {
		beforeInvoke: (event, _contract, method) => {
			if (MUTATIONS.has(method)) assertMainFrame(event, "Items", method);
		},
	});
	const unsub = items.onChanged((event) => {
		sendToRenderer(channelOf(ItemsContract, "changed"), event);
	});
	return () => {
		unsub();
		unbind();
	};
}
