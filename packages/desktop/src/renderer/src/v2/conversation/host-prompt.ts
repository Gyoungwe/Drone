import { useEffect } from "react";
import { create } from "zustand";
import { getPi } from "../../api";

/**
 * 主进程的系统授权对话框（插件任务授权等）是否开着。决定只在系统对话框里做，页面伪造不了；
 * 这里只用来让会话页显示「等你定」并提示去系统对话框确认，避免一轮看起来无故卡住。
 */
export const useHostPromptStore = create<{ open: boolean; title: string }>(() => ({
	open: false,
	title: "",
}));

/** 订阅主进程的 hostPromptEvent（ConfirmLayer 挂一次） */
export function useHostPromptBridge(): void {
	useEffect(() => getPi().onHostPromptEvent((state) => useHostPromptStore.setState(state)), []);
}
