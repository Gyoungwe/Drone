import type {
	InstitutionalStatus,
	KnowledgeCloudStatus,
	ZoteroLocalWriteStatus,
	ZoteroStatus,
} from "@drone/shared";
import { useT } from "../../i18n";
import type { CapabilityDrawer } from "../../stores/ui";
import { type CapabilityStatus, statusTone } from "./CapabilityListRow";

export interface ConnectorsSectionProps {
	zotero: ZoteroStatus | null;
	zoteroLocal: ZoteroLocalWriteStatus | null;
	cloud: KnowledgeCloudStatus | null;
	institutional: InstitutionalStatus | null;
	zoteroStatus: CapabilityStatus;
	cloudStatus: CapabilityStatus;
	onOpenDrawer: (drawer: CapabilityDrawer) => void;
}

interface DeclaredConnector {
	id: string;
	name: string;
	kindKey: "literature" | "dataset" | "protocol";
	descKey: "pubmed" | "europePmc" | "crossref" | "doi" | "openalex" | "zenodo" | "ena" | "sra" | "protocols";
}

const DECLARED_CONNECTORS: readonly DeclaredConnector[] = [
	{ id: "pubmed", name: "PubMed", kindKey: "literature", descKey: "pubmed" },
	{ id: "europe-pmc", name: "Europe PMC", kindKey: "literature", descKey: "europePmc" },
	{ id: "crossref", name: "Crossref", kindKey: "literature", descKey: "crossref" },
	{ id: "doi", name: "DOI Resolver", kindKey: "literature", descKey: "doi" },
	{ id: "openalex", name: "OpenAlex", kindKey: "literature", descKey: "openalex" },
	{ id: "zenodo", name: "Zenodo", kindKey: "dataset", descKey: "zenodo" },
	{ id: "ena", name: "ENA", kindKey: "dataset", descKey: "ena" },
	{ id: "sra", name: "NCBI SRA", kindKey: "dataset", descKey: "sra" },
	{ id: "protocols", name: "Protocols.io", kindKey: "protocol", descKey: "protocols" },
];

function MetaPill({ label, value }: { label: string; value: string }) {
	return (
		<span className="inline-flex items-center gap-1 rounded-md border border-border bg-canvas px-2 py-0.5 text-[11px] text-ink-dim">
			<span className="text-ink-faint">{label}:</span>
			<span className="text-ink-2">{value}</span>
		</span>
	);
}

function PrimaryConnectorRow({
	name,
	description,
	status,
	network,
	access,
	credential,
	actionLabel,
	onAction,
}: {
	name: string;
	description: string;
	status: CapabilityStatus;
	network: string;
	access: string;
	credential: string;
	actionLabel: string;
	onAction: () => void;
}) {
	const t = useT();
	return (
		<div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
			<div className="min-w-0 flex-1">
				<div className="flex flex-wrap items-center gap-2">
					<span className="text-[14px] font-medium text-ink">{name}</span>
					<span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusTone(status)}`}>
						{t(`skillsConnections.status.${status}`)}
					</span>
				</div>
				<p className="mt-1 text-[12px] leading-relaxed text-ink-dim">{description}</p>
				<div className="mt-2 flex flex-wrap gap-2">
					<MetaPill label={t("skillsConnections.connectorMetaNetwork")} value={network} />
					<MetaPill label={t("skillsConnections.connectorMetaAccess")} value={access} />
					<MetaPill label={t("skillsConnections.connectorMetaCred")} value={credential} />
				</div>
			</div>
			<button
				type="button"
				className="shrink-0 self-start rounded-lg border border-border bg-surface px-3 py-2 text-[12px] font-medium text-ink-2 transition-colors hover:border-border-strong hover:bg-hover hover:text-ink"
				onClick={onAction}
			>
				{actionLabel}
			</button>
		</div>
	);
}

function DeclaredConnectorsCard() {
	const t = useT();
	return (
		<section className="overflow-hidden rounded-2xl border border-border bg-surface shadow-soft">
			<div className="border-b border-border px-5 py-4">
				<h2 className="text-[14px] font-semibold text-ink">
					{t("skillsConnections.connectorsDeclaredTitle")}
				</h2>
				<p className="mt-1 text-[12px] text-ink-dim">{t("skillsConnections.connectorsDeclaredHint")}</p>
			</div>
			<ul className="grid gap-3 p-5 sm:grid-cols-2 lg:grid-cols-3">
				{DECLARED_CONNECTORS.map((item) => (
					<li
						key={item.id}
						className="flex flex-col justify-between rounded-xl border border-border bg-canvas/50 p-3"
					>
						<div>
							<div className="flex items-center justify-between gap-2">
								<strong className="truncate text-[13px] font-medium text-ink">{item.name}</strong>
								<span className="shrink-0 rounded-full border border-border bg-surface px-2 py-0.5 text-[10px] text-ink-dim">
									{t(`skillsConnections.connectorKind.${item.kindKey}`)}
								</span>
							</div>
							<p className="mt-1 text-[11px] leading-relaxed text-ink-dim">
								{t(`skillsConnections.connectorDescription.${item.descKey}`)}
							</p>
						</div>
						<div className="mt-3 flex flex-wrap items-center gap-1 text-[10px] text-ink-faint">
							<span>{t("skillsConnections.connectorNetworkPublicApi")}</span>
							<span>·</span>
							<span>{t("skillsConnections.readOnlyScope")}</span>
						</div>
					</li>
				))}
			</ul>
			<p className="border-t border-border bg-canvas/40 px-5 py-3 text-[11px] text-ink-faint">
				{t("skillsConnections.connectorBackendNote")}
			</p>
		</section>
	);
}

/**
 * 「连接器」栏目（#30 恢复）：
 * 按原规划展示个人/机构连接器（Zotero、WebDAV、机构访问）与学术检索连接器清单，
 * 显式呈现网络范围、读写/副作用边界与凭据来源。
 */
export function ConnectorsSection({
	zotero,
	zoteroLocal,
	cloud,
	institutional,
	zoteroStatus,
	cloudStatus,
	onOpenDrawer,
}: ConnectorsSectionProps) {
	const t = useT();
	const institutionalStatus: CapabilityStatus = institutional?.loggedIn
		? "available"
		: institutional?.config.configured
			? "permission"
			: "configure";

	return (
		<div className="space-y-5">
			<section
				className="overflow-hidden rounded-2xl border border-border bg-surface shadow-soft"
				data-testid="connector-catalog"
			>
				<div className="border-b border-border px-5 py-4">
					<h2 className="text-[14px] font-semibold text-ink">
						{t("skillsConnections.connectorsPrimaryTitle")}
					</h2>
					<p className="mt-1 text-[12px] text-ink-dim">{t("skillsConnections.connectorsPrimaryHint")}</p>
				</div>
				<div className="divide-y divide-border">
					{zotero && (
						<PrimaryConnectorRow
							name="Zotero"
							description={
								zoteroLocal?.authorized
									? t("skillsConnections.zoteroLocalAuthorized")
									: t("skillsConnections.zoteroDescription")
							}
							status={zoteroStatus}
							network={t("skillsConnections.connectorNetworkLocal")}
							access={
								zoteroLocal?.authorized
									? t("skillsConnections.connectorAccessReadWrite")
									: t("skillsConnections.connectorAccessReadOnly")
							}
							credential={t("skillsConnections.connectorCredLocalApi")}
							actionLabel={t("skillsConnections.view")}
							onAction={() => onOpenDrawer("zotero")}
						/>
					)}
					<PrimaryConnectorRow
						name={t("skillsConnections.webdav")}
						description={
							cloud?.endpoint
								? `${cloud.endpoint} · ${t("skillsConnections.webdavDescription")}`
								: t("skillsConnections.webdavDescription")
						}
						status={cloudStatus}
						network={t("skillsConnections.connectorNetworkWebdav")}
						access={
							cloud?.mode === "read-only"
								? t("skillsConnections.connectorAccessReadOnly")
								: t("skillsConnections.connectorAccessReadWrite")
						}
						credential={t("skillsConnections.connectorCredSaved")}
						actionLabel={t("skillsConnections.configure")}
						onAction={() => onOpenDrawer("knowledge")}
					/>
					{institutional && (
						<PrimaryConnectorRow
							name={t("skillsConnections.institutional")}
							description={
								institutional.loggedIn
									? t("skillsConnections.institutionalLoggedIn")
									: t("skillsConnections.institutionalDescription")
							}
							status={institutionalStatus}
							network={
								institutional.config.institutionName ?? t("skillsConnections.connectorNetworkInstitutional")
							}
							access={t("skillsConnections.connectorAccessReadOnly")}
							credential={t("skillsConnections.connectorCredBrowser")}
							actionLabel={t("skillsConnections.configure")}
							onAction={() => onOpenDrawer("institutional")}
						/>
					)}
				</div>
			</section>
			<DeclaredConnectorsCard />
		</div>
	);
}
