import { Type } from "typebox";
import { type ClientOf, defineDomain } from "./define";

export type MobileAccessMode = "collaborate" | "readonly";

export interface MobileLinkChannels {
	lan: boolean;
	tailscale: boolean;
	cloudflareTunnel: boolean;
}

export interface MobileLinkUrls {
	lan: string[];
	tunnel: string[];
	loopback: string;
}

export interface MobilePairingInfo {
	otp: string;
	expiresAt: number;
	pairUrl: string;
}

export interface MobilePairedDevice {
	id: string;
	name: string;
	platform: string;
	pairedAt: number;
	lastSeenAt: number;
	connected: boolean;
}

export interface MobileLinkState {
	enabled: boolean;
	listening: boolean;
	port: number;
	urls: MobileLinkUrls;
	accessMode: MobileAccessMode;
	channels: MobileLinkChannels;
	pairing: MobilePairingInfo;
	devices: MobilePairedDevice[];
}

export interface MobileLinkPrefsPatch {
	enabled?: boolean;
	accessMode?: MobileAccessMode;
	channels?: Partial<MobileLinkChannels>;
}

const MobileAccessModeSchema = Type.Union([Type.Literal("collaborate"), Type.Literal("readonly")]);

const MobileLinkChannelsSchema = Type.Object(
	{
		lan: Type.Boolean(),
		tailscale: Type.Boolean(),
		cloudflareTunnel: Type.Boolean(),
	},
	{ additionalProperties: false },
);

const MobileLinkChannelsPatchSchema = Type.Object(
	{
		lan: Type.Optional(Type.Boolean()),
		tailscale: Type.Optional(Type.Boolean()),
		cloudflareTunnel: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

const MobileLinkUrlsSchema = Type.Object(
	{
		lan: Type.Array(Type.String()),
		tunnel: Type.Array(Type.String()),
		loopback: Type.String(),
	},
	{ additionalProperties: false },
);

const MobilePairingInfoSchema = Type.Object(
	{
		otp: Type.String(),
		expiresAt: Type.Number(),
		pairUrl: Type.String(),
	},
	{ additionalProperties: false },
);

const MobilePairedDeviceSchema = Type.Object(
	{
		id: Type.String(),
		name: Type.String(),
		platform: Type.String(),
		pairedAt: Type.Number(),
		lastSeenAt: Type.Number(),
		connected: Type.Boolean(),
	},
	{ additionalProperties: false },
);

export const MobileLinkStateSchema = Type.Object(
	{
		enabled: Type.Boolean(),
		listening: Type.Boolean(),
		port: Type.Number(),
		urls: MobileLinkUrlsSchema,
		accessMode: MobileAccessModeSchema,
		channels: MobileLinkChannelsSchema,
		pairing: MobilePairingInfoSchema,
		devices: Type.Array(MobilePairedDeviceSchema),
	},
	{ additionalProperties: false },
);

const MobileLinkPrefsPatchSchema = Type.Object(
	{
		enabled: Type.Optional(Type.Boolean()),
		accessMode: Type.Optional(MobileAccessModeSchema),
		channels: Type.Optional(MobileLinkChannelsPatchSchema),
	},
	{ additionalProperties: false },
);

export const MobileLinkContract = defineDomain("mobileLink", {
	methods: {
		getState: {
			args: Type.Tuple([]),
			result: MobileLinkStateSchema,
		},
		setPrefs: {
			args: Type.Tuple([MobileLinkPrefsPatchSchema]),
			result: MobileLinkStateSchema,
		},
		refreshOtp: {
			args: Type.Tuple([]),
			result: MobileLinkStateSchema,
		},
		revokeDevice: {
			args: Type.Tuple([Type.String({ minLength: 1 })]),
			result: MobileLinkStateSchema,
		},
	},
	events: {
		changed: MobileLinkStateSchema,
	},
});

export interface MobileLinkApi {
	mobileLink: ClientOf<typeof MobileLinkContract>;
}
