import type { UIMessage } from "@drone/shared";
import { useT } from "../../i18n";
import "./session-event-divider.css";

type Event = NonNullable<Extract<UIMessage, { kind: "system" }>["sessionEvent"]>;

export function SessionEventDivider({ event }: { event: Event }) {
	const t = useT();
	const label =
		event.type === "compaction"
			? t("message.sessionEvent.compaction", { tokens: event.tokensBefore ?? "" })
			: event.type === "model_change"
				? t("message.sessionEvent.modelChange", { model: event.model ?? "", provider: event.provider ?? "" })
				: event.type === "context_edit"
					? t(event.removed ? "message.sessionEvent.contextRemoved" : "message.sessionEvent.contextEdited")
					: event.type === "service_retry"
						? t("message.sessionEvent.recoveredRetry", { count: event.count ?? 1 })
						: t("message.sessionEvent.aborted");
	return (
		<div className="session-event-divider" data-testid="session-event-divider" title={event.summary}>
			<span aria-hidden="true" />
			<span>{label}</span>
			<span aria-hidden="true" />
		</div>
	);
}
