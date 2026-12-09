import { type ImageInput, SESSION_MEDIA_FILENAME_RE, SESSION_MEDIA_PROTOCOL } from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { EditorialSheet } from "../ui/EditorialSheet";

export function imageSrc(image: ImageInput): string {
	if (image.mediaId && SESSION_MEDIA_FILENAME_RE.test(image.mediaId)) {
		return `${SESSION_MEDIA_PROTOCOL}://media/${image.mediaId}`;
	}
	return `data:${image.mimeType};base64,${image.data}`;
}

/**
 * 全屏图片预览遮罩：基于 EditorialSheet 原生 <dialog closedby="any"> + Top Layer，
 * 彻底消除堆叠上下文压盖问题；多图支持 ←/→ 切换、Esc / 点击遮罩关闭。
 */
export function ImagePreviewOverlay({
	image,
	images,
	initialIndex = 0,
	onClose,
}: {
	/** 单图调用（Composer / UI 插件）用 image；多图传 images */
	image?: ImageInput;
	images?: ImageInput[];
	initialIndex?: number;
	onClose: () => void;
}) {
	const t = useT();
	const list = images ?? (image ? [image] : []);
	const count = list.length;
	const [index, setIndex] = useState(() => Math.min(initialIndex, Math.max(0, count - 1)));
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useEffect(() => {
		if (count <= 1) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "ArrowLeft") {
				e.preventDefault();
				setIndex((i) => Math.max(0, i - 1));
			} else if (e.key === "ArrowRight") {
				e.preventDefault();
				setIndex((i) => Math.min(count - 1, i + 1));
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [count]);

	if (count === 0) return null;
	const current = list[index];
	if (!current) return null;

	return (
		<EditorialSheet
			open
			ariaLabel={t("message.image")}
			className="em-lightbox"
			onClose={() => onCloseRef.current()}
		>
			<button
				type="button"
				className="em-lightbox-stage"
				aria-label={t("workbench.modal.close")}
				onClick={onClose}
			>
				<img
					src={imageSrc(current)}
					alt={t("message.image")}
					className="max-h-[calc(100dvh-4rem)] max-w-[calc(100vw-4rem)] rounded-lg object-contain"
				/>
				{count > 1 && (
					<span className="absolute top-4 right-5 rounded-full bg-black/50 px-3 py-1 text-xs text-white/80 select-none tabular-nums">
						{index + 1} / {count}
					</span>
				)}
			</button>
		</EditorialSheet>
	);
}
