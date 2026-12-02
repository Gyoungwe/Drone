import {
	custodyGrants,
	HOST_EVENT_TOPICS,
	type HostCustodyKind,
	hostText,
	type PluginCredentialSlot,
	type PluginNetworkPolicy,
} from "@drone/backend";
import { type BrowserWindow, dialog, type MessageBoxOptions } from "electron";
import { showHostPromptSheet } from "./window-sheets";

/** Install-time policy approval (`install-credential-network-policy`); the user approves policy shape, never secrets or endpoint values. */
export interface PolicyApprovalRequest {
	/** The package the policy belongs to. */
	readonly pluginId: string;
	/** The package's declared credential slots. */
	readonly credentials?: readonly PluginCredentialSlot[];
	/** The package's declared network policy. */
	readonly networkPolicy?: PluginNetworkPolicy;
	readonly hostEvents?: readonly string[];
	/** The package declared `permissions.model: ["background-model-spend"]`. */
	readonly requestsModelSpend?: boolean;
}

interface Copy {
	readonly zh: string;
	readonly en: string;
}

/** Title and buttons as approved by the user (design note §5.1 and §5.3). */
const TITLE: Copy = {
	zh: "授权插件的凭据与网络策略",
	en: "Authorize a plugin's credential and network policy",
};
const ALLOW: Copy = { zh: "允许", en: "Allow" };
const DENY: Copy = { zh: "拒绝", en: "Deny" };

const CUSTODY_SENTENCES: Readonly<Record<HostCustodyKind, Copy>> = {
	"webdav-password": {
		zh: "• 由宿主代填你的 WebDAV 同步密码（插件不会直接读取原始环境变量或密钥文件）。",
		en: "• Let the host fill your WebDAV sync password (the plugin never reads the raw environment variable or secret file).",
	},
	"zotero-local-key": {
		zh: "• 由宿主代填本地 Zotero 写入密钥，仅用于请求本机 Zotero 服务。",
		en: "• Let the host fill your local Zotero write key for requests to the local Zotero service only.",
	},
};
const RUNTIME_ENDPOINT_SENTENCE: Copy = {
	zh: "• 允许该插件连接到你在环境变量中指定的自定义服务端点。",
	en: "• Allow this plugin to connect to a custom server endpoint you configure via environment variables.",
};
const MODEL_SPEND_SENTENCE: Copy = {
	zh: "• 允许该插件在会话中调用你配置的模型（会产生费用），之后不再逐次询问。",
	en: "• Let this plugin call your configured models during sessions (this may incur charges) without asking each time.",
};
const HOST_EVENT_NAMES: Record<(typeof HOST_EVENT_TOPICS)[number], Copy> = {
	"inquiry.compute": { zh: "计算任务", en: "compute jobs" },
	"inquiry.task-terminal": { zh: "任务结束", en: "task completion" },
	"inquiry.local-execution": { zh: "本地执行", en: "local execution" },
	"inquiry.decision": { zh: "决策", en: "decisions" },
};
/** The sentences a request shows, one per policy element, in declaration order. */
export function policySentences(request: Omit<PolicyApprovalRequest, "pluginId">): readonly Copy[] {
	const topics = HOST_EVENT_TOPICS.filter((topic) => request.hostEvents?.includes(topic));
	const hostEvents: Copy[] =
		topics.length > 0
			? [
					{
						zh: `• 读取你所有会话里的宿主事件（${topics.map((topic) => HOST_EVENT_NAMES[topic].zh).join("、")}），其中包含项目和会话标识、参数、哈希与产物信息。`,
						en: `• Read host events from all your sessions (${topics.map((topic) => HOST_EVENT_NAMES[topic].en).join(", ")}), including project and session identifiers, parameters, hashes and artifact details.`,
					},
				]
			: [];
	return [
		...custodyGrants(request.credentials).map((grant) => CUSTODY_SENTENCES[grant.kind]),
		...(request.networkPolicy?.runtimeEndpoint ? [RUNTIME_ENDPOINT_SENTENCE] : []),
		...hostEvents,
		...(request.requestsModelSpend ? [MODEL_SPEND_SENTENCE] : []),
	];
}

/** The composite message (§5.4): the package, then one line per policy element. */
export function policyApprovalMessage(request: PolicyApprovalRequest): Copy {
	const sentences = policySentences(request);
	const items = (language: keyof Copy) => sentences.map((sentence) => sentence[language]).join("\n");
	return {
		zh: `${request.pluginId} 申请以下策略。仅对本版本生效；插件更新后会重新询问。\n\n${items("zh")}`,
		en: `${request.pluginId} requests the following policy. It applies to this version only; you are asked again after an update.\n\n${items("en")}`,
	};
}

/** Shows a host-owned approval dialog where dismissing or cancelling means Deny. */
export async function requestPolicyApproval(
	request: PolicyApprovalRequest,
	parent?: BrowserWindow,
): Promise<boolean> {
	const message = policyApprovalMessage(request);
	// 有归属窗口时用宿主独立授权窗（产品弹窗样式，安全性同系统框）
	if (parent)
		return showHostPromptSheet(parent, {
			kind: hostText(TITLE.zh, TITLE.en),
			title: hostText(
				`${request.pluginId} 申请以下策略`,
				`${request.pluginId} requests the following policy`,
			),
			detail: hostText(
				`${policySentences(request)
					.map((s) => s.zh)
					.join("\n")}\n\n仅对本版本生效；插件更新后会重新询问。`,
				`${policySentences(request)
					.map((s) => s.en)
					.join("\n")}\n\nApplies to this version only; you are asked again after an update.`,
			),
			approve: hostText(ALLOW.zh, ALLOW.en),
			deny: hostText(DENY.zh, DENY.en),
			hint: hostText("关闭窗口或按 Esc 即为拒绝", "Closing this window or pressing Esc means Deny"),
		});
	const options: MessageBoxOptions = {
		type: "question",
		title: hostText(TITLE.zh, TITLE.en),
		message: hostText(message.zh, message.en),
		buttons: [hostText(ALLOW.zh, ALLOW.en), hostText(DENY.zh, DENY.en)],
		defaultId: 1,
		cancelId: 1,
	};
	const { response } = await dialog.showMessageBox(options);
	return response === 0;
}
