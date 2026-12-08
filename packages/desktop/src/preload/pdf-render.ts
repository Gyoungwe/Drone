import { contextBridge, ipcRenderer } from "electron";

const JOB_CHANNEL = "drone:pdf-render:job";
const RESULT_CHANNEL = "drone:pdf-render:result";
const READY_CHANNEL = "drone:pdf-render:ready";

contextBridge.exposeInMainWorld("dronePdfRender", {
	onJob(handler: (job: unknown) => void): void {
		ipcRenderer.on(JOB_CHANNEL, (_event, job) => handler(job));
	},
	sendResult(result: unknown): void {
		ipcRenderer.send(RESULT_CHANNEL, result);
	},
	signalReady(): void {
		ipcRenderer.send(READY_CHANNEL);
	},
});
