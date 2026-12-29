export const PI_BOTS_BATCH_SETTLED_TOPIC = "pi-bots:batch.settled/v1" as const;

export const PI_BOTS_EVENTS = Object.freeze({
	bundledVerify: "pi-bots:bundled.verify/v1",
	approvalConfirm: "pi-bots:approval.confirm/v1",
	slot: "pi-bots:slot/v1",
	sessionSpawn: "pi-bots:session.spawn/v1",
	handoffSign: "pi-bots:handoff.sign/v1",
	handoffVerify: "pi-bots:handoff.verify/v1",
	itemAnswered: "pi-bots:item.answered/v1",
	waitChanged: "pi-bots:wait.changed/v1",
	waitTriggered: "pi-bots:wait.triggered/v1",
	eventEmit: "pi-bots:event.emit/v1",
	runState: "pi-bots:run.state/v1",
	runSettled: "pi-bots:run.settled/v1",
	sessionCompacted: "pi-bots:session.compacted/v1",
	budgetSoftLimit: "pi-bots:budget.soft_limit/v1",
	budgetExtension: "pi-bots:budget.extension/v1",
	batchSettled: PI_BOTS_BATCH_SETTLED_TOPIC,
});
