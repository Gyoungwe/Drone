import { Capacitor } from "@capacitor/core";
import { Haptics, ImpactStyle } from "@capacitor/haptics";
import { Share } from "@capacitor/share";

/** 拍板决策等关键触控操作触发轻触觉反馈；Web / 桌面端安全降级为无操作。 */
export async function triggerDecisionHaptic(): Promise<void> {
	if (!Capacitor.isNativePlatform()) return;
	try {
		await Haptics.impact({ style: ImpactStyle.Light });
	} catch {
		// WebView / simulator without haptic engine
	}
}

/** 调用原生或系统分享面板分享链接/摘要；不支持时返回 false 以便回退剪贴板复制。 */
export async function shareMobileContent(input: {
	title?: string;
	text?: string;
	url?: string;
}): Promise<boolean> {
	try {
		const { value } = await Share.canShare();
		if (!value) return false;
		await Share.share(input);
		return true;
	} catch {
		return false;
	}
}
