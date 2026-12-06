export const zhSettingsConnections = {
	providers: {
		empty: "未发现可用 provider",
		customModelId: "模型 ID",
		customModelCtx: "上下文窗口 tokens，留空默认 128k",
		customModelOut: "最大输出 tokens，留空默认 16k",
		customModelReasoning: "思考",
		customModelImage: "图像",
		addModelRow: "+ 添加模型",
		clearModelRows: "清空模型列表",
		removeModelRow: "删除此行",
		customModelsHint:
			"每行一个模型，可粘贴逗号/换行分隔的列表自动拆行；「思考」开启后该模型才可选思考深度。模型留空 = 沿用该 provider 的官方模型列表（仅覆写 baseUrl，思考/窗口等元数据保持不变）",
		customModelsEmptyHint:
			"当前为空：保存后沿用官方模型列表，仅覆写 baseUrl；此方式适用于 ID 为内置 provider（如 openai / anthropic）的覆写场景，全新 ID 需要至少一个模型",
	},
	login: {
		title: "订阅登录 · {name}",
		apiKeyTitle: "登录 · {name}",
		browserHint: "授权页面已在浏览器中打开；没有自动完成时，把浏览器地址栏最终的回调地址粘贴到下方输入框",
		deviceCodeHint: "在打开的验证页面输入以下代码",
		deviceCodeExpires: "代码 {minutes} 分钟内有效",
		waiting: "等待授权完成…",
		waitingInteractive: "等待应答…",
		submit: "提交",
		failed: "登录失败",
	},
};
