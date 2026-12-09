import { getSubscriptionQuota } from "@drone/backend";
import { type GetSubscriptionQuotaOptions, QuotaContract } from "@drone/shared";
import { bindContract, type ContractImplementation } from "./bind-contract";

/** 订阅额度与刷新倒计时只读查询域 */
export function registerQuotaIpc(): void {
	const implementation: ContractImplementation<typeof QuotaContract> = {
		getSubscriptionQuota: (...args) =>
			getSubscriptionQuota(args[0] as GetSubscriptionQuotaOptions | undefined),
	};
	bindContract(QuotaContract, implementation);
}
