import { type ServiceRequest, singleReply } from "@gyoungwe/drone-contracts";
import { type BundledExtensionPackage, harnessPackage } from "../extensions/bundled";
import { createEventBus, DefaultResourceLoader, type EventBus, SettingsManager } from "./sdk";

/** One isolated Pi bus per gate or settings service. Never discover user or project extensions here. */
async function open(bundled: readonly BundledExtensionPackage[] | undefined, bind: (bus: EventBus) => void) {
	const { root, services } = harnessPackage(bundled);
	if (!services) throw new Error("Missing Pi service entry");
	const eventBus = createEventBus();
	bind(eventBus);
	const loader = new DefaultResourceLoader({
		cwd: root,
		agentDir: root,
		settingsManager: SettingsManager.inMemory(),
		eventBus,
		noExtensions: true,
		additionalExtensionPaths: [services],
		noSkills: true,
		noContextFiles: true,
		noPromptTemplates: true,
		noThemes: true,
	});
	await loader.reload();
	const { errors } = loader.getExtensions();
	if (errors.length) throw new Error(errors[0]?.error);
	return eventBus;
}
export function harnessRequests(
	bundled: (() => readonly BundledExtensionPackage[]) | undefined,
	bind: (bus: EventBus) => void,
) {
	let bus: Promise<EventBus> | undefined;
	async function request<T>(topic: string, data: unknown) {
		bus ??= open(bundled?.(), bind);
		const replies: Promise<unknown>[] = [];
		(await bus).emit(topic, { data, reply: (result: Promise<unknown>) => replies.push(result) });
		return singleReply<T>(topic, replies);
	}
	request.dispose = () => {
		bus = undefined;
	};
	return request;
}

export function respond<T>(bus: EventBus, topic: string, handle: (data: T) => unknown) {
	bus.on(topic, (raw) => {
		const { reply, data } = raw as ServiceRequest<T>;
		reply(Promise.resolve().then(() => handle(data)));
	});
}
