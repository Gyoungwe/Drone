import { type Static, Type } from "typebox";

/**
 * 宿主签名状态：ok；这台电脑没有可用的系统钥匙串；钥匙串可用但签名密钥文件解不开（被改坏、换了钥匙串）；
 * unknown = 本次运行还没用到签名，宿主没去碰钥匙串（启动与查询都不探测）。
 * 中间两种时交接记录都无法核对，分析与审核两个 bot 当草稿；只有 key-unreadable 能经「重置签名密钥」恢复。
 */
export const SigningStatusSchema = Type.Object(
	{
		state: Type.Union([
			Type.Literal("ok"),
			Type.Literal("keychain-unavailable"),
			Type.Literal("key-unreadable"),
			Type.Literal("unknown"),
		]),
	},
	{ additionalProperties: false },
);
export type SigningStatus = Static<typeof SigningStatusSchema>;
