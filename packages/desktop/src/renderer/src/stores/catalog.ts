import {
	type CatalogPackage,
	type CatalogPackageType,
	type ConfiguredPackageInfo,
	type PackageLifecycleReceipt,
	packageLifecycleForReview,
} from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { useSettingsStore } from "./settings";

interface CatalogStore {
	catalogType: "" | CatalogPackageType;
	catalogPackages: CatalogPackage[];
	catalogPage: number;
	catalogLoading: boolean;
	/** 防陈旧响应：每次搜索自增，响应只认最新序号 */
	catalogSeq: number;
	/** 按包名的安装错误 */
	installErrors: Record<string, string>;
	/** 按 source 的卸载错误 */
	removeErrors: Record<string, string>;
	/** 最近一次生命周期回执；页面用它显示本会话生效或重启后生效。 */
	lifecycleReceipts: Record<string, PackageLifecycleReceipt>;
	recordLifecycleReceipt: (receipt: PackageLifecycleReceipt) => void;
	/** settings.json 已配置的包（null = 未加载；「已安装」态匹配/卸载用） */
	configuredPackages: ConfiguredPackageInfo[] | null;
	setCatalogType: (type: "" | CatalogPackageType) => void;
	/** 搜索社区包目录；append=true 时加载下一页并追加 */
	searchCatalog: (append?: boolean) => Promise<void>;
	/** 安装社区包的确切版本（确认框显示的版本，用户级），成功后刷新已配置列表与已加载资源 */
	installCatalogPackage: (name: string, version: string) => Promise<void>;
	/** 卸载已配置的包，成功后刷新已配置列表与已加载资源 */
	removeConfiguredPackage: (source: string, scope: "user" | "project") => Promise<void>;
	refreshConfiguredPackages: () => Promise<void>;
}

export const useCatalogStore = create<CatalogStore>((set, get) => {
	let catalogDebounceTimer: ReturnType<typeof setTimeout> | undefined;
	let configuredRequest = 0;
	const scheduleCatalogSearch = () => {
		clearTimeout(catalogDebounceTimer);
		catalogDebounceTimer = setTimeout(() => void get().searchCatalog(false), 300);
	};

	return {
		catalogType: "",
		catalogPackages: [],
		catalogPage: 0,
		catalogLoading: false,
		catalogSeq: 0,
		installErrors: {},
		removeErrors: {},
		lifecycleReceipts: {},
		recordLifecycleReceipt: (receipt) => {
			const review = packageLifecycleForReview(receipt);
			if (!review) return;
			const key = `${review.scope}:${review.packageName}`;
			set((state) => {
				const existing = state.lifecycleReceipts[key];
				if (existing && receiptTime(existing) > receiptTime(review)) return state;
				return { lifecycleReceipts: { ...state.lifecycleReceipts, [key]: review } };
			});
		},
		configuredPackages: null,

		setCatalogType: (catalogType) => {
			set({ catalogType });
			scheduleCatalogSearch();
		},

		searchCatalog: async (append = false) => {
			const { catalogType, catalogPage, catalogSeq } = get();
			const page = append ? catalogPage + 1 : 1;
			const seq = catalogSeq + 1;
			set(append ? { catalogSeq: seq } : { catalogSeq: seq, catalogLoading: true });
			try {
				const result = await getPi().searchCatalog("", catalogType, page);
				if (get().catalogSeq !== seq) return;
				set((state) => ({
					catalogPackages: append ? [...state.catalogPackages, ...result.packages] : result.packages,
					catalogPage: result.page,
					catalogLoading: false,
				}));
			} catch {
				if (get().catalogSeq !== seq) return;
				set({ catalogLoading: false });
			}
		},

		installCatalogPackage: async (name, version) => {
			set((state) => {
				const installErrors = { ...state.installErrors };
				delete installErrors[name];
				return { installErrors };
			});
			try {
				const receipt = await getPi().installPackage(name, version);
				get().recordLifecycleReceipt(receipt);
				if (receipt.status === "failed") {
					set((state) => ({
						installErrors: {
							...state.installErrors,
							[name]: receipt.error?.message ?? "Package installation failed",
						},
					}));
					return;
				}
				await get().refreshConfiguredPackages();
				void useSettingsStore.getState().refresh();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				set((state) => ({
					installErrors: { ...state.installErrors, [name]: message },
				}));
			}
		},

		refreshConfiguredPackages: async () => {
			const request = ++configuredRequest;
			try {
				const configured = await getPi().listConfiguredPackages();
				if (request === configuredRequest) set({ configuredPackages: configured });
			} catch {
				if (request === configuredRequest) set({ configuredPackages: [] });
			}
		},

		removeConfiguredPackage: async (source, scope) => {
			set((state) => {
				const removeErrors = { ...state.removeErrors };
				delete removeErrors[source];
				return { removeErrors };
			});
			try {
				const receipt = await getPi().removePackage(source, scope);
				get().recordLifecycleReceipt(receipt);
				if (receipt.status === "failed") {
					set((state) => ({
						removeErrors: {
							...state.removeErrors,
							[source]: receipt.error?.message ?? "Package removal failed",
						},
					}));
					return;
				}
				await get().refreshConfiguredPackages();
				void useSettingsStore.getState().refresh();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				set((state) => ({
					removeErrors: { ...state.removeErrors, [source]: message },
				}));
			}
		},
	};
});

function receiptTime(receipt?: PackageLifecycleReceipt): number {
	return receipt?.events.at(-1)?.at ?? 0;
}
