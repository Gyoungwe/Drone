import type { DroneEvent } from "./host-types.ts";

export const PROTOCOL_VERSION = 1 as const;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
export const EVENT_BUFFER_CAPACITY = 512;

export interface ClientInfo {
	readonly name?: string;
	readonly version?: string;
}

export interface HelloFrame {
	readonly type: "hello";
	readonly protocolVersion: typeof PROTOCOL_VERSION;
	readonly lastSeq?: number;
	readonly clientInfo?: ClientInfo;
}

export interface InvokeFrame {
	readonly type: "invoke";
	readonly id: string;
	readonly method: string;
	readonly args: unknown[];
}

export type HostCallResultFrame =
	| { readonly type: "host_call_result"; readonly id: string; readonly ok: true; readonly data: unknown }
	| {
			readonly type: "host_call_result";
			readonly id: string;
			readonly ok: false;
			readonly error: string;
			readonly code?: string;
	  };

export type ClientToHostFrame = HelloFrame | InvokeFrame | HostCallResultFrame;

export interface WelcomeFrame {
	readonly type: "welcome";
	readonly protocolVersion: typeof PROTOCOL_VERSION;
	readonly hostPid: number;
	readonly currentSeq: number;
}

export type ResultFrame =
	| { readonly type: "result"; readonly id: string; readonly ok: true; readonly data: unknown }
	| {
			readonly type: "result";
			readonly id: string;
			readonly ok: false;
			readonly error: string;
			readonly code?: string;
	  };

export interface EventFrame {
	readonly type: "event";
	readonly seq: number;
	readonly event: DroneEvent;
}

export interface ErrorFrame {
	readonly type: "error";
	readonly code: string;
	readonly error: string;
}

export interface HostCallFrame {
	readonly type: "host_call";
	readonly id: string;
	readonly method: string;
	readonly args: unknown[];
}

export type HostToClientFrame = WelcomeFrame | ResultFrame | EventFrame | ErrorFrame | HostCallFrame;

export type WireFrame = ClientToHostFrame | HostToClientFrame;
