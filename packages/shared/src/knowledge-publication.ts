/**
 * Stable host fallback text used when a knowledge publication projection is
 * unavailable. Keeping this contract in shared lets the generic host fail
 * closed without importing the optional knowledge package.
 */
export const KNOWLEDGE_PUBLICATION_FALLBACK_NOTICE = "回答检查未完成，回答暂未展示。";

/** 知识库检查兜底的标题前缀；历史会话里落盘的旧文案也以它开头，界面据此识别「被拦下的回复」。 */
export const KNOWLEDGE_CHECK_FAILED_PREFIX = "【知识库检查未通过】";

/**
 * Host fallback text for an assistant message whose delivery could not be verified
 * (native delivery policy closed or its owner unavailable). The draft never reaches
 * the renderer; the UI recognizes this exact text and explains why instead.
 */
export const DELIVERY_UNVERIFIED_NOTICE =
	"This response could not be verified for delivery. Open the session again to restore its verified history.";
