import type { BackendServices } from "@drone/backend";
import { channelOf, HandoffsContract } from "@drone/shared";
import { bindContract, type ContractImplementation } from "./bind-contract";

/**
 * 交接记录 IPC（渲染端只读）：按运行 id 取、按 bot / 父会话分页列出，交接变化整条推给渲染端
 * （`handoffs:changed`）。标记闸门引用只在后端（`bots.handoffs`）做，不经 IPC。
 */
export function registerHandoffsIpc(
	services: Pick<BackendServices, "bots">,
	send: (channel: string, payload: unknown) => void,
): () => void {
	const handoffs = services.bots.handoffs;
	const implementation: ContractImplementation<typeof HandoffsContract> = {
		get: (runId) => handoffs.get(runId),
		list: (query) => handoffs.list(query),
	};
	const unbind = bindContract(HandoffsContract, implementation);
	const unsubscribe = handoffs.onChanged((handoff) =>
		send(channelOf(HandoffsContract, "changed"), { handoff }),
	);
	return () => {
		unbind();
		unsubscribe();
	};
}
