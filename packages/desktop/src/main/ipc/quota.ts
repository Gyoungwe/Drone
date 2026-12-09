import { getSubscriptionQuota } from "@drone/backend";
import { type GetSubscriptionQuotaOptions, QuotaContract } from "@drone/shared";
import { bindContract, type ContractImplementation } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

/** 订阅额度与刷新倒计时桌面独占查询域 */
export function registerQuotaIpc(): void {
	const implementation: ContractImplementation<typeof QuotaContract> = {
		getSubscriptionQuota: (...args) =>
			getSubscriptionQuota(args[0] as GetSubscriptionQuotaOptions | undefined),
	};
	bindContract(QuotaContract, implementation, {
		beforeInvoke: (event, _contract, method) => assertMainFrame(event, "Quota", method),
	});
}
