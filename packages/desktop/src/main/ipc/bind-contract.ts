import type { ArgsOf, DomainContract, HostApiMethod, ResultOf, UiError } from "@drone/shared";
import { channelOf } from "@drone/shared";
import { type IpcMainInvokeEvent, ipcMain } from "electron";
import { Check } from "typebox/value";

/** Structured errors returned by contract adapters before an implementation runs. */
export interface HostApiValidationError extends UiError {
	code: "invalid_arguments" | "invalid_result";
	severity: "error";
	source: "app";
	titleKey: string;
	detail: string;
	actions: ["copyDetail"];
	timestamp: number;
}

export type ContractImplementation<TContract extends DomainContract> = {
	[K in keyof TContract["methods"] & string]: (
		...args: ArgsOf<TContract, K>
	) => ResultOf<TContract, K> | Promise<ResultOf<TContract, K>>;
};

export interface BindContractOptions {
	/** Override the IPC module in tests or an alternate Electron host. */
	ipc?: Pick<typeof ipcMain, "handle" | "removeHandler">;
	/** Validate result schemas even when NODE_ENV is production (for tests/host hardening). */
	validateResult?: boolean;
	/** Optional host-level guard evaluated with the raw IPC event before dispatch. */
	beforeInvoke?: (event: unknown, contract: DomainContract, method: string) => void | Promise<void>;
}

function validationError(code: HostApiValidationError["code"], method: string): HostApiValidationError {
	return {
		code,
		severity: "error",
		source: "app",
		titleKey: code === "invalid_arguments" ? "error.title.invalidArguments" : "error.title.invalidResult",
		detail: `${code === "invalid_arguments" ? "Invalid arguments" : "Invalid result"} for host method ${method}`,
		actions: ["copyDetail"],
		timestamp: Date.now(),
	};
}

export type RegisteredChannelHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const mobileRouterHandlers = new Map<string, RegisteredChannelHandler>();

/** 返回已挂载到主进程 ipcMain 的契约处理器，供 Mobile Gateway 双路路由复用。 */
export function getRegisteredChannelHandler(channel: string): RegisteredChannelHandler | undefined {
	return mobileRouterHandlers.get(channel);
}

/**
 * Register all methods in a domain contract with Electron's invoke bridge.
 * Validation happens before the implementation is called and never includes
 * argument values in the returned error envelope.
 */
export function bindContract<TContract extends DomainContract>(
	contract: TContract,
	implementation:
		| ContractImplementation<TContract>
		| ((event: IpcMainInvokeEvent) => ContractImplementation<TContract>),
	options: BindContractOptions = {},
): () => void {
	const ipc = options.ipc ?? ipcMain;
	const mirrorToMobileRouter = !options.ipc;
	const validateResult = options.validateResult ?? process.env.NODE_ENV !== "production";
	const registeredChannels: Array<{ channel: string; handler: RegisteredChannelHandler }> = [];

	for (const [methodName, method] of Object.entries(contract.methods) as [
		keyof TContract["methods"] & string,
		HostApiMethod,
	][]) {
		const channel = channelOf(contract, methodName);
		if (typeof implementation !== "function" && typeof implementation[methodName] !== "function") {
			throw new Error(`Missing implementation for host method ${channel}`);
		}
		const handler: RegisteredChannelHandler = async (_event, ...args: unknown[]) => {
			await options.beforeInvoke?.(_event, contract, methodName);
			if (!Check(method.args, args)) return validationError("invalid_arguments", channel);
			// Resolve per invocation; concurrent windows never share mutable caller context.
			const target =
				typeof implementation === "function" ? implementation(_event as IpcMainInvokeEvent) : implementation;
			const result = await Reflect.apply(target[methodName], target, args);
			if (validateResult && !Check(method.result, result)) return validationError("invalid_result", channel);
			return result;
		};
		ipc.handle(channel, handler);
		if (mirrorToMobileRouter) mobileRouterHandlers.set(channel, handler);
		registeredChannels.push({ channel, handler });
	}

	return () => {
		for (const { channel, handler } of registeredChannels) {
			ipc.removeHandler(channel);
			if (mirrorToMobileRouter && mobileRouterHandlers.get(channel) === handler) {
				mobileRouterHandlers.delete(channel);
			}
		}
	};
}
