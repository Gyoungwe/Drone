import type { HandoffRecord } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { subscribeHandoffChanged } from "../../lib/pi-events";
import { useHandoffAttentionStore } from "../../stores/handoff-attention";

export type HandoffState =
	| { state: "none" }
	| { state: "loading" }
	| { state: "missing" }
	| { state: "error"; error: string }
	| { state: "ready"; record: HandoffRecord };

/** 一次工作的交接（任务书与回报）：按运行编号读一次，之后跟着变化事件更新。 */
export function useHandoff(handoffId: string | undefined): HandoffState {
	const [state, setState] = useState<HandoffState>(handoffId ? { state: "loading" } : { state: "none" });
	useEffect(() => {
		if (!handoffId) return;
		let live = true;
		const pi = getPi();
		const off = subscribeHandoffChanged(({ handoff }) => {
			if (live && handoff.handoffId === handoffId) setState({ state: "ready", record: handoff });
		});
		pi.getHandoff(handoffId)
			.then((record) => {
				if (!live) return;
				setState(record ? { state: "ready", record } : { state: "missing" });
				if (record) useHandoffAttentionStore.getState().apply(record);
			})
			.catch(
				(error) =>
					live && setState({ state: "error", error: error instanceof Error ? error.message : String(error) }),
			);
		return () => {
			live = false;
			off();
		};
	}, [handoffId]);
	return state;
}
