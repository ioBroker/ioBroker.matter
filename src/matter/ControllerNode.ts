import {
    ChangeNotificationService,
    ClusterBehavior,
    CommissioningClient,
    ClientNodePhysicalProperties,
    Diagnostic,
    Endpoint,
    EndpointLifecycle,
    NetworkClient,
    NodeConnectionState,
    NodeId,
    ObserverGroup,
    Seconds,
    Semaphore,
    SoftwareUpdateManager,
    RemoteDescriptor,
    Time,
    VendorId,
    type Behavior,
    type ClientNode,
    type ServerNode,
    type ContinuousDiscovery,
    type EndpointNumber,
    type ServerAddressUdp,
    type SoftwareUpdateInfo,
    type CommissioningDiscovery,
    toJson,
} from '@matter/main';
import { GeneralCommissioning } from '@matter/main/clusters';
import {
    BasicInformationClient,
    GeneralDiagnosticsClient,
    NetworkCommissioningClient,
    ThreadNetworkDiagnosticsClient,
    TimeSynchronizationClient,
    WiFiNetworkDiagnosticsClient,
} from '@matter/main/behaviors';
import {
    CertificateAuthority,
    DclCertificateService,
    DclOtaUpdateService,
    FabricAuthority,
    FabricManager,
    PeerAddress,
    type CommissionableDevice,
    type DiscoveryData,
    type Fabric,
} from '@matter/main/protocol';
import {
    ManualPairingCodeCodec,
    QrPairingCodeCodec,
    DiscoveryCapabilitiesSchema,
    type FabricIndex,
} from '@matter/main/types';
import type { MatterAdapter } from '../main';
import type {
    MatterAdapterConfig,
    MatterControllerConfig,
    NetworkGraphData,
    NetworkNodeData,
    NetworkType,
    WiFiDiagnosticsData,
    ThreadDiagnosticsData,
    ThreadNeighborEntry,
    ThreadRouteEntry,
} from '../ioBrokerTypes';
import { DEFAULT_CREDENTIAL_ID } from '../ioBrokerTypes';
import { hasAnyCommissioningCredential, resolveThreadCredential, resolveWifiCredential } from './credentialResolver';
import { bleProxyPortWarning, bleSettingsChanged, bleSettingsOf, bleSourceText } from './ble-proxy/bleSettings';
import { RemoteBle } from './ble-proxy/RemoteBle';
import { parseHciId } from './hciId';
import {
    BorderRouterRegistry,
    type BorderRouterEntry,
    ThreadCredentialsRegistry,
    OtbrRestClient,
    OtbrRestDiagnosticSource,
    connectMeshcop,
} from '@matter/thread-br-client';
import { ThreadDiagnosticsService, type ThreadDiagnosticsBatch } from './ThreadDiagnosticsService';
import { parseRestBaseUrl, registerThreadCredentialsFromHex } from './threadCredentials';
import { serializeBatch } from './serializeBatch';
import {
    attestationPolicy,
    classifyCommissioningFailure,
    isBleOnlyCodeWithoutBle,
    CommissioningFailure,
    isUnreachedAddress,
} from './commissioningErrors';
import { enableAutoSubscribe } from './autoSubscribeRepair';
import { controllerBleAvailable, createControllerServerNode } from './controllerServerNode';
import { formatNodeLogLabel, formatPeerLogLabel } from './nodeLogLabel';
import { contained, runShutdownSteps, type ShutdownStep } from './containment';
import { GeneralMatterNode, operationalAddressOf, type PairedNodeConfig } from './GeneralMatterNode';
import type { NodeIcdManager } from './NodeIcdManager';
import { refreshWithLongIdleTimeDeferral, runDedupedByKey } from './longIdleTimeRefresh';
import { pushNodeTime, type TimeSyncInvokers } from './timeSync/timeSyncCommands';
import { ThreadDetailsPoller, type ThreadTopologyConnector } from './timeSync/ThreadDetailsPoller';
import {
    readTimeSyncCapabilities,
    SyncTrigger,
    TIME_FAILURE_EVENT_ID,
    TIME_SYNC_CLUSTER_ID,
    TimeSyncManager,
} from './timeSync/TimeSyncManager';
import { identifyDeviceTypes } from './to-iobroker/ioBrokerFactory';
import { changesNodeStructure, StructureRebuildTimer, type RebuildTimerHost } from './structureRebuild';
import type { GeneralNode, MessageResponse } from './GeneralNode';
import { inspect } from 'node:util';
import { createReadStream } from 'node:fs';
import { readdir, stat, mkdir, unlink } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { OtaProviderEndpoint } from '@matter/main/endpoints';
import {
    CameraControllerEndpoint,
    CameraService,
    type CameraMessageCommand,
    type SnapshotOptions,
} from './camera/CameraService';
import type { SnapshotResult } from './camera/CameraStreamManager';

const SHUTDOWN_STEP_BUDGET = Seconds(2);

export interface ControllerCreateOptions {
    adapter: MatterAdapter;
    controllerOptions: MatterControllerConfig;
    updateCallback: () => void;
    fabricLabel: string;
}

interface AddDeviceResult {
    result: boolean;
    /** The error message */
    error?: string;
    nodeId?: string;
}

// Re-export network types for external use
export type {
    NetworkGraphData,
    NetworkNodeData,
    NetworkType,
    WiFiDiagnosticsData,
    ThreadDiagnosticsData,
    BorderRouterEntry,
};

/**
 * ```
 * active ──decommission, left the fabric, Destroying──▶ retiring ──removed from the peers, stop()──▶ gone
 *    └──────────────────────────────removed from the peers, stop()──────────────────────────────────▲
 * ```
 * Only an active peer gets an ioBroker structure and timers. A retiring peer keeps its observers until matter.js
 * removed it, which after a failed delete is only at the next start.
 */
type PeerPhase = 'active' | 'retiring' | 'gone';

interface WatchedPeer {
    peer: ClientNode;
    observers: ObserverGroup;
    /** Last node id the peer reported, because it is already gone when the decommission is announced. */
    commissionedNodeId?: NodeId;
    phase: PeerPhase;
    /** Whether the peer was Connected since it is watched or last Disconnected, see `isConnectedForIoBroker()`. */
    firstReportApplied: boolean;
    rebuild: StructureRebuildTimer<ioBroker.Timeout>;
}

type EndUserCommissioningOptions = (
    | { qrCode: string }
    | { manualCode: string }
    | { passcode: number; vendorId: number; productId: number; ip: string; port: number }
) & { device: CommissionableDevice; wifiCredentialId?: string; threadCredentialId?: string };

class Controller implements GeneralNode {
    #parameters: MatterControllerConfig;
    readonly #adapter: MatterAdapter;
    readonly #updateCallback: () => void;
    #fabricLabel: string;
    #serverNode?: ServerNode;
    #otaProvider?: Endpoint<OtaProviderEndpoint>;
    #certificateService?: DclCertificateService;
    #nodes = new Map<string, GeneralMatterNode>();
    /** Serializes nodeToIoBrokerStructure per node id; entries are pruned once a node is decommissioned. */
    #nodeLocks = new Map<string, Semaphore>();
    #discovering = false;
    #activeDiscovery?: ContinuousDiscovery;
    /** Everyone waiting for the running discovery, so a second command joins it instead of starting one. */
    #discoveryCallbacks = new Array<ioBroker.Message>();
    #useBle = false;
    /** BLE through the ble-gateway adapter or a BLE proxy; not set for a Bluetooth adapter of this host. */
    #remoteBle?: RemoteBle;
    #commissioningStatus = new Map<number, { status: 'finished' | 'error' | 'inprogress'; result?: MessageResponse }>();
    #observers = new ObserverGroup();
    /**
     * The peers this controller observes, keyed by the peer itself but typed as its endpoint so the owner
     * walk of an arbitrary endpoint can look one up directly.
     */
    readonly #watchedPeers = new Map<Endpoint, WatchedPeer>();
    #networkGraphUpdateTimer?: ioBroker.Timeout;
    #closing = false;
    #starting?: Promise<void>;
    #borderRouterRegistry?: BorderRouterRegistry;
    readonly #threadCredentials = new ThreadCredentialsRegistry();
    #threadDiagnostics?: ThreadDiagnosticsService;
    #timeSyncManager?: TimeSyncManager;
    #threadDetailsPoller?: ThreadDetailsPoller;
    #fabricIndex?: FabricIndex;
    /** The controller's WebRTC requestor endpoint, where cameras send their answers and ICE candidates. */
    #cameraRequestor?: Endpoint<CameraControllerEndpoint>;
    /** Camera live view and snapshots; set once the controller runs. */
    #cameraService?: CameraService;
    /** Guards against subscribing to the same icd.changed more than once across repeated registration calls. */
    readonly #icdChangeSubscribed = new WeakSet<GeneralMatterNode>();
    /** Node ids with an unawaited LIT network-data read still in flight; see `refreshNodeNetworkData`. */
    readonly #pendingLongIdleTimeReads = new Set<string>();
    readonly #rebuildTimerHost: RebuildTimerHost<ioBroker.Timeout> = {
        now: () => performance.now(),
        setTimeout: (callback, ms) => this.#adapter.setTimeout(callback, ms),
        clearTimeout: handle => this.#adapter.clearTimeout(handle),
    };

    constructor(options: ControllerCreateOptions) {
        const { adapter, controllerOptions, updateCallback, fabricLabel } = options;
        this.#adapter = adapter;
        this.#parameters = controllerOptions;
        this.#updateCallback = updateCallback;
        this.#fabricLabel = fabricLabel;
    }

    get nodes(): Map<string, GeneralMatterNode> {
        return this.#nodes;
    }

    get otaProvider(): Endpoint<OtaProviderEndpoint> | undefined {
        return this.#otaProvider;
    }

    init(): void {
        if (this.#parameters.ble) {
            if (hasAnyCommissioningCredential(this.#parameters)) {
                this.#initBle();
                this.#useBle = true;
            } else {
                this.#adapter.log.warn(
                    `BLE enabled but no WiFi or Thread configuration provided. BLE will stay disabled.`,
                );
                this.#parameters.ble = false;
            }
        }
        this.applyConfiguration(this.#parameters, true);
    }

    #initBle(): void {
        const { matterEnvironment: environment } = this.#adapter;
        const settings = bleSettingsOf(this.#parameters);
        // Installs the BLE support of @matter/nodejs-ble, which opens the Bluetooth adapter of this host
        environment.vars.set('ble.enable', settings.source === 'local');
        if (settings.source !== 'local') {
            const portWarning = bleProxyPortWarning(this.#parameters);
            if (portWarning) {
                this.#adapter.log.warn(portWarning);
            }
            this.#remoteBle = new RemoteBle(this.#adapter, environment, settings);
            return;
        }
        const hciId = parseHciId(settings.hciId);
        if (hciId !== undefined) {
            environment.vars.set('ble.hci.id', hciId);
        } else if (settings.hciId.trim()) {
            this.#adapter.log.warn(
                `The HCI id "${settings.hciId}" is not a number from 0 to 255. The default Bluetooth adapter is used.`,
            );
        }
    }

    /**
     * Messages of the ble-gateway adapter, when the controller uses it for BLE.
     *
     * @returns whether the message was one of them
     */
    handleBleMessage(obj: ioBroker.Message): boolean {
        return this.#remoteBle?.handleMessage(obj) ?? false;
    }

    /** Tells the BLE side when the ble-gateway instance starts or stops. */
    handleBleStateChange(id: string, state: ioBroker.State | null | undefined): void {
        this.#remoteBle?.handleStateChange(id, state);
    }

    async #startRemoteBle(): Promise<void> {
        try {
            await this.#remoteBle?.start();
        } catch (error) {
            this.#adapter.log.error(
                `BLE commissioning is not available: ${error instanceof Error ? error.message : String(error)}. Commissioning over IP still works.`,
            );
            await this.#closeRemoteBle();
            this.#useBle = false;
        }
    }

    async #closeRemoteBle(): Promise<void> {
        const remoteBle = this.#remoteBle;
        this.#remoteBle = undefined;
        await remoteBle?.close();
    }

    applyConfiguration(config: MatterControllerConfig, isInit = false): MessageResponse {
        const currentConfig: MatterControllerConfig = {
            enabled: true,
            defaultExposeMatterApplicationClusterData: false,
            defaultExposeMatterSystemClusterData: false,
            ...(this.#parameters as Partial<MatterControllerConfig>),
        };

        if (!isInit && bleSettingsChanged(currentConfig, config)) {
            this.#adapter.setTimeout(() => this.#adapter.restart(), 5000);
            // Restart of the adapter needed
            return {
                error: `BLE configuration adjusted. The adapter will restart in 5 seconds.`,
            };
        }
        this.#parameters = config;
        if (!isInit) {
            // Feed updated Thread datasets into the live credentials registry so diagnostics pick them up
            // without a restart (register is idempotent per extended PAN id).
            this.#registerStoredThreadCredentials();
        }
        return { result: true };
    }

    async applyPairedNodeConfiguration(nodeId: string, config: PairedNodeConfig, forcedUpdate = false): Promise<void> {
        const node = this.#nodes.get(nodeId);
        if (node === undefined) {
            this.#adapter.log.warn(`Node ${this.#nodeIdLogLabel(nodeId)} not found`);
            return;
        }
        return node.applyConfiguration(config, forcedUpdate);
    }

    async handleCommand(obj: ioBroker.Message): Promise<MessageResponse> {
        if (this.#serverNode === undefined) {
            return { error: 'Controller is not initialized.' };
        }
        const { command, message } = obj;
        try {
            switch (command) {
                case 'controllerDiscovery':
                    // Discover for Matter devices in the IP and potentially BLE network
                    // Response is handled by method and runs asynchronous
                    await this.#discovery(obj);
                    return;
                case 'controllerDiscoveryStop':
                    // Stop Discovery
                    if (this.#discovering) {
                        await this.#discoveryStop();
                        return { result: 'ok' };
                    }
                    // let's return ok because in fact it is stopped
                    return { result: 'ok' };
                case 'controllerCommissionDevice': {
                    // Commission a new device with Commissioning payloads like a QR Code or pairing code
                    const options = message as EndUserCommissioningOptions;
                    if (message.pollResponse) {
                        const pollingId = Date.now(); // should be good enough
                        this.#commissioningStatus.set(pollingId, { status: 'inprogress' });
                        // We return the pollingId and execute the commissioning async
                        this.commissionDevice(options)
                            .then(result => this.#commissioningStatus.set(pollingId, { status: 'finished', result }))
                            .catch(error =>
                                this.#commissioningStatus.set(pollingId, {
                                    status: 'error',
                                    result: { error: error.message },
                                }),
                            )
                            .finally(() =>
                                this.#adapter.setTimeout(
                                    () => this.#commissioningStatus.delete(pollingId),
                                    60 * 60_000,
                                ),
                            );
                        return { result: { pollingId } };
                    }
                    try {
                        return await this.commissionDevice(options);
                    } catch (error) {
                        // Without the generic command prefix, so the admin can translate the message
                        if (error instanceof CommissioningFailure) {
                            return { error: error.message, result: false };
                        }
                        throw error;
                    }
                }
                case 'controllerCommissionDeviceStatus': {
                    // Get the status of a commissioning process
                    const pollingId = message.pollingId as number;
                    const status = this.#commissioningStatus.get(pollingId);
                    if (status === undefined) {
                        this.#adapter.log.warn(`No commissioning process with pollingId ${pollingId} found`);
                        return { error: `No commissioning process with pollingId ${pollingId} found.` };
                    }
                    const { status: statusText, result } = status;
                    this.#adapter.log.debug(
                        `Commissioning process with pollingId ${pollingId} is in status ${statusText}`,
                    );
                    if (statusText === 'inprogress') {
                        return { result: { status: statusText } };
                    }
                    return result;
                }
                case 'controllerDeviceQrCode':
                    // Opens a new commissioning window for a paired node and returns the QRCode and pairing code for display
                    return { result: await this.showNewCommissioningCode(message.nodeId) };
                case 'controllerInitializePaseCommissioner': {
                    // Returns the data needed to initialize a PaseCommissioner on the mobile App
                    // The app reconstructs our fabric from the CA root and the fabric material, runs PASE
                    // itself, and hands the node back through controllerCompletePaseCommissioning.
                    const caConfig = this.#serverNode?.env.maybeGet(CertificateAuthority)?.config;
                    const fabricData = this.#currentFabric()?.config;
                    if (caConfig === undefined || fabricData === undefined) {
                        return { error: 'Controller fabric is not available.' };
                    }
                    // Both hold bigint and byte values that the JSON of the message bus cannot carry; the app
                    // decodes them with matter.js fromJson()
                    return {
                        result: {
                            rootCertificateData: toJson(caConfig),
                            fabricData: toJson(fabricData),
                        },
                    };
                }
                case 'controllerCompletePaseCommissioning':
                    // Completes a commissioning process that was started by the mobile app in the main controller
                    return await this.completeCommissioningForNode(
                        NodeId(BigInt(message.peerNodeId)),
                        message.discoveryData,
                    );
                case 'controllerCancelUpdate': {
                    // Cancel an ongoing software update for a node
                    const nodeId = message.nodeId as string;
                    const node = this.#nodes.get(nodeId);
                    if (!node) {
                        return { error: `Node ${nodeId} not found` };
                    }
                    await node.cancelSoftwareUpdate();
                    return { result: 'ok' };
                }
                case 'controllerNetworkGraphData': {
                    // Get network graph data for visualization
                    const data = this.getNetworkGraphData();
                    return { result: data };
                }
                case 'controllerRefreshNodeNetworkData': {
                    // Refresh network diagnostics data for specified nodes
                    const nodeIds = message.nodeIds as string[];
                    if (!Array.isArray(nodeIds) || nodeIds.length === 0) {
                        return { error: 'No node IDs provided' };
                    }
                    await this.refreshNodeNetworkData(nodeIds);
                    return { result: 'ok' };
                }
                case 'controllerThreadBorderRouters': {
                    // Return Thread border routers discovered via mDNS
                    const borderRouters: BorderRouterEntry[] = this.#borderRouterRegistry?.list() ?? [];
                    return { result: borderRouters };
                }
                case 'controllerThreadDiagnostics': {
                    // Query Thread mesh diagnostics from border routers (MeshCoP/CoAP or OTBR REST)
                    const force = message.force as boolean | undefined;
                    const extPanId = message.extPanId as string | undefined;
                    const diagnostics = this.#threadDiagnostics;
                    if (extPanId) {
                        // Single-network form: always a batch or null (never an array)
                        const batch = diagnostics ? await diagnostics.getOrFetch(extPanId, { force }) : undefined;
                        return {
                            result:
                                diagnostics && batch ? serializeBatch(batch, diagnostics.remainingTtl(batch)) : null,
                        };
                    }
                    // All-networks form: always an array
                    if (!diagnostics) {
                        return { result: [] };
                    }
                    diagnostics.refreshAllKnown({ force });
                    return {
                        result: diagnostics
                            .listCached()
                            .map(batch => serializeBatch(batch, diagnostics.remainingTtl(batch))),
                    };
                }
            }
        } catch (error) {
            const errorText = inspect(error, { depth: 10 });
            this.#adapter.log.warn(`Error while executing command "${command}": ${errorText}`);
            return { error: `Error while executing command "${command}": ${error.message}`, result: false };
        }

        return { error: `Unknown command "${command}"` };
    }

    /**
     * Give up on a controller that could not be brought up.
     *
     * `handleCommand()` treats a set `#serverNode` as a controller the GUI may act on, so a node that never
     * became usable has to be dropped rather than left behind.
     */
    async #discardServerNode(serverNode: ServerNode): Promise<void> {
        this.#serverNode = undefined;
        this.#otaProvider = undefined;
        this.#cameraRequestor = undefined;
        this.#fabricIndex = undefined;
        this.#unwatchAllPeers();
        // A node that will not close keeps its mDNS sockets and storage handles
        await serverNode.close().catch(error => this.#adapter.log.warn(`Error closing controller: ${error}`));
        await this.#closeRemoteBle().catch(error => this.#adapter.log.warn(`Error closing the BLE proxy: ${error}`));
        await this.#closeCertificateService().catch(error =>
            this.#adapter.log.warn(`Error closing the DCL certificate service: ${error}`),
        );
    }

    #registerChangeHandlers(): void {
        const serverNode = this.#serverNode;
        if (serverNode === undefined) {
            return;
        }

        this.#observers.on(
            serverNode.env.get(ChangeNotificationService).change,
            this.#contained('change notification', change => {
                const peer = this.#peerOf(change.endpoint);
                if (peer === undefined || !peer.lifecycle.isCommissioned) {
                    return;
                }
                this.#handlePeerChange(peer, change);
            }),
        );

        const watchPeer = (peer: ClientNode): void => {
            if (this.#watchedPeers.has(peer)) {
                return;
            }
            const observers = new ObserverGroup();
            const watched: WatchedPeer = {
                peer,
                observers,
                phase: 'active',
                firstReportApplied: peer.lifecycle.isConnected,
                rebuild: new StructureRebuildTimer(this.#rebuildTimerHost, () => this.#rebuildStructure(watched)),
            };
            this.#watchedPeers.set(peer, watched);

            // `added` emits before the peer's construction starts, and a peer that crashed on load stays
            // unreadable, so the id is taken whenever the state can be read.
            const rememberNodeId = (): void => {
                if (!peer.lifecycle.isReadable) {
                    return;
                }
                const nodeId = peer.state.commissioning?.peerAddress?.nodeId;
                if (nodeId !== undefined) {
                    watched.commissionedNodeId = nodeId;
                }
            };
            rememberNodeId();

            observers.on(
                peer.lifecycle.connectionStateChanged,
                this.#contained('connection state', state => {
                    rememberNodeId();
                    if (state === NodeConnectionState.Connected) {
                        watched.firstReportApplied = true;
                    } else if (state === NodeConnectionState.Disconnected) {
                        // A disabled or stopped peer resumes on the cache from before, as after a restart
                        watched.firstReportApplied = false;
                    }
                    this.#handleConnectionState(watched, state);
                }),
            );
            // Seeding happens on the first structure read, which for a peer restored from cache is before this
            // runs; `seeded` emits once and does not replay, so the Connected path below arms these as well.
            observers.on(
                peer.lifecycle.seeded,
                this.#contained('peer seeded', () => {
                    rememberNodeId();
                    if (!this.#isActive(watched)) {
                        return;
                    }
                    this.#registerNodeForTimeSync(peer);
                    this.#registerNodeForThreadPolling(peer);
                }),
            );
            // Emitted inside matter.js's decommission transaction, and for a device that left the fabric on its own
            observers.on(
                peer.lifecycle.decommissioned,
                this.#contained('peer decommissioned', () => {
                    this.#adapter.log.info(`Node "${this.#logLabel(peer, watched.commissionedNodeId)}" decommissioned`);
                    // matter.js deletes the peer next, on both paths
                    this.#retire(watched);
                    const nodeId = watched.commissionedNodeId;
                    if (nodeId !== undefined) {
                        this.#unregisterNodeFromTimeSync(nodeId);
                        this.#unregisterNodeFromThreadPolling(nodeId);
                        this.#cameraService?.nodeRemoved(nodeId);
                        const nodeIdStr = nodeId.toString();
                        this.#removeDecommissionedNode(nodeIdStr).catch(error =>
                            this.#adapter.log.warn(
                                `Error removing decommissioned node "${this.#nodeIdLogLabel(nodeId)}": ${inspect(error, { depth: 10 })}`,
                            ),
                        );
                    }
                    this.#updateCallback();
                }),
            );
            // The lifecycle says when the parts or the cluster set of an endpoint changed, and `Destroying` fires
            // before the teardown, which stops a rebuild from recreating a peer that is going away.
            observers.on(
                peer.lifecycle.changed,
                this.#contained('peer lifecycle', (type, endpoint) => {
                    switch (type) {
                        case EndpointLifecycle.Change.Destroying:
                            if (endpoint === peer) {
                                this.#retire(watched);
                            }
                            break;
                        // The rebuild reads the endpoint and its parts, which are readable once PartsReady fired
                        case EndpointLifecycle.Change.PartsReady:
                        case EndpointLifecycle.Change.Destroyed:
                            if (endpoint !== peer) {
                                this.#scheduleStructureRebuild(watched);
                                if (
                                    type === EndpointLifecycle.Change.PartsReady &&
                                    watched.commissionedNodeId !== undefined
                                ) {
                                    this.#cameraService?.endpointAdded(watched.commissionedNodeId);
                                }
                            }
                            break;
                        // A changed cluster set or feature map on an endpoint, the root included
                        case EndpointLifecycle.Change.ServersChanged:
                            this.#scheduleStructureRebuild(watched);
                            break;
                    }
                }),
            );
            observers.on(
                peer.eventsOf(NetworkClient).subscriptionAlive,
                this.#contained('subscription report', () => {
                    watched.rebuild.reportCompleted();
                    if (watched.commissionedNodeId !== undefined) {
                        this.#cameraService?.reportCompleted(watched.commissionedNodeId);
                    }
                }),
            );
        };
        // Discovery adds commissionable devices to the same collection, and the expiration cull drops them
        // again, so the observers of a peer have to go when the peer does.
        const unwatchPeer = (peer: Endpoint): void => {
            const watched = this.#watchedPeers.get(peer);
            if (watched === undefined) {
                return;
            }
            this.#forget(watched);
            this.#watchedPeers.delete(peer);
        };

        // Restored peers include discovered ones, which forDescriptor() reuses without another `added`
        for (const peer of serverNode.peers) {
            watchPeer(peer);
        }
        this.#observers.on(serverNode.peers.added, this.#contained('peer added', watchPeer));
        this.#observers.on(serverNode.peers.deleted, this.#contained('peer deleted', unwatchPeer));
    }

    /** The node as the logs print it, see {@link formatNodeLogLabel}; the peer id only while the node has none yet. */
    #logLabel(peer: ClientNode, knownNodeId?: NodeId): string {
        const nodeId =
            knownNodeId ?? (peer.lifecycle.isReadable ? peer.state.commissioning?.peerAddress?.nodeId : undefined);
        return nodeId === undefined ? peer.id : this.#nodeIdLogLabel(nodeId);
    }

    /** Label for a node id or its decimal string, which is the key of `#nodes`. Anything else is printed as given. */
    #nodeIdLogLabel(nodeId: NodeId | string): string {
        if (typeof nodeId === 'string') {
            return /^\d+$/.test(nodeId) ? formatNodeLogLabel(NodeId(BigInt(nodeId)), this.#fabricIndex) : nodeId;
        }
        return formatNodeLogLabel(nodeId, this.#fabricIndex);
    }

    /** See {@link contained}; the handler's failure is logged with the observable it belongs to. */
    #contained<Args extends unknown[]>(context: string, handler: (...args: Args) => void): (...args: Args) => void {
        return contained(handler, error =>
            this.#adapter.log.error(`Error in the ${context} handler: ${inspect(error, { depth: 10 })}`),
        );
    }

    /** The peer whose subtree `endpoint` belongs to, if it is one of ours. */
    #peerOf(endpoint: Endpoint): ClientNode | undefined {
        for (let current: Endpoint | undefined = endpoint; current !== undefined; current = current.owner) {
            const watched = this.#watchedPeers.get(current);
            if (watched !== undefined) {
                return watched.peer;
            }
        }
        return undefined;
    }

    #unwatchAllPeers(): void {
        for (const watched of this.#watchedPeers.values()) {
            this.#forget(watched);
        }
        this.#watchedPeers.clear();
    }

    /** Whether the peer may still get an ioBroker structure; checked again after every await of a build. */
    #isActive(watched: WatchedPeer): boolean {
        return watched.phase === 'active' && !this.#closing && !this.#adapter.closing;
    }

    #retire(watched: WatchedPeer): void {
        if (watched.phase === 'active') {
            watched.phase = 'retiring';
        }
        watched.rebuild.cancel();
    }

    #forget(watched: WatchedPeer): void {
        watched.phase = 'gone';
        watched.rebuild.cancel();
        watched.observers.close();
    }

    /** Rebuild the ioBroker structure of a peer whose structure changed, once its reports settled. */
    #scheduleStructureRebuild(watched: WatchedPeer): void {
        if (!this.#isActive(watched)) {
            return;
        }
        watched.rebuild.changed();
    }

    #rebuildStructure(watched: WatchedPeer): void {
        if (!this.#isActive(watched)) {
            return;
        }
        this.#adapter.log.info(`Node "${this.#logLabel(watched.peer, watched.commissionedNodeId)}" structure changed`);
        this.nodeToIoBrokerStructure(watched.peer).then(
            () => this.#updateCallback(),
            error => this.#adapter.log.info(`Error while updating structure: ${error}`),
        );
    }

    #handlePeerChange(peer: ClientNode, change: ChangeNotificationService.Change): void {
        // matter.js drops the state of an endpoint that is being destroyed, and this runs while one is
        const nodeIdStr = peer.state.commissioning?.peerAddress?.nodeId.toString() ?? peer.id;
        const deviceNode = this.#nodes.get(nodeIdStr);
        switch (change.kind) {
            case 'update': {
                if (!ClusterBehavior.is(change.behavior)) {
                    return;
                }
                const clusterId = change.behavior.cluster.id;
                deviceNode
                    ?.handleChangedAttributes(change.endpoint, change.behavior, change.properties)
                    .catch(error => this.#adapter.log.error(`Error handling attribute change: ${error}`));
                const changedNodeId = peer.state.commissioning?.peerAddress?.nodeId;
                if (changedNodeId !== undefined && change.endpoint.maybeNumber !== undefined) {
                    this.#cameraService?.attributesChanged(
                        changedNodeId,
                        change.endpoint.maybeNumber,
                        clusterId,
                        change.properties,
                    );
                }
                if (this.#isNetworkRelevantCluster(clusterId)) {
                    this.#sendNetworkGraphUpdate();
                }
                if (changesNodeStructure(clusterId, change.properties)) {
                    const watched = this.#watchedPeers.get(peer);
                    if (watched !== undefined) {
                        this.#scheduleStructureRebuild(watched);
                    }
                }
                break;
            }
            case 'event': {
                if (!ClusterBehavior.is(change.behavior)) {
                    return;
                }
                deviceNode
                    ?.handleTriggeredEvent(change)
                    .catch(error => this.#adapter.log.error(`Error handling event: ${error}`));
                const eventNodeId = peer.state.commissioning?.peerAddress?.nodeId;
                if (eventNodeId !== undefined) {
                    this.#cameraService?.eventTriggered(eventNodeId, change.behavior.cluster.id, change.event.id);
                }

                if (change.behavior.cluster.id === TIME_SYNC_CLUSTER_ID && change.event.id === TIME_FAILURE_EVENT_ID) {
                    const peerAddress = peer.state.commissioning.peerAddress;
                    if (peerAddress !== undefined) {
                        this.#adapter.log.debug(`Received timeFailure event from node ${this.#logLabel(peer)}`);
                        this.#timeSyncManager?.syncNode(peerAddress, SyncTrigger.TimeFailure);
                    }
                }
                break;
            }
            case 'delete': {
                const watched = this.#watchedPeers.get(peer);
                if (watched === undefined || !this.#isActive(watched)) {
                    // The peer itself is going away, so rebuilding would recreate what is being removed
                    return;
                }
                this.#adapter.log.info(`Node "${this.#logLabel(peer)}" lost endpoint ${change.endpoint.maybeNumber}`);
                this.#scheduleStructureRebuild(watched);
                break;
            }
        }
    }

    /** Uses the remembered node id, because the state of a peer being closed or destroyed can no longer be read. */
    #handleConnectionState(watched: WatchedPeer, state: NodeConnectionState): void {
        const { peer } = watched;
        const nodeIdStr = watched.commissionedNodeId?.toString() ?? peer.id;
        const deviceNode = this.#nodes.get(nodeIdStr);
        if (deviceNode) {
            deviceNode.handleStateChange(
                state,
                peer.lifecycle.isReadable ? { operationalAddress: operationalAddressOf(peer) } : undefined,
            );
        } else if (state !== NodeConnectionState.Disconnected) {
            this.#adapter.log.info(
                `Matter node "${this.#logLabel(peer, watched.commissionedNodeId)}" not initialized ... Got State change to ${state}`,
            );
        }
        this.#updateCallback();

        if (state === NodeConnectionState.Connected && this.#isActive(watched)) {
            this.#registerNodeForTimeSync(peer);
            this.#registerNodeForThreadPolling(peer);
        }

        this.#sendNetworkGraphUpdate();
    }

    /** A `stop()` while this runs waits for it and then tears down whatever it brought up. */
    async start(): Promise<void> {
        if (this.#serverNode || this.#starting) {
            throw new Error('Controller already started!');
        }
        if (this.#closing) {
            throw new Error('Controller was stopped and can not be started again');
        }
        this.#starting = this.#start();
        try {
            await this.#starting;
        } finally {
            this.#starting = undefined;
        }
    }

    /**
     * Registers the DCL certificate service that device attestation checks against, seeded with the bundled snapshot
     * so the PAA and CD signer checks also work without network. Test certificates are always loaded but only
     * trusted with test devices allowed, so an untrusted test device is reported as `TrustedAsTestCertificate`
     * rather than as an unknown PAA. Development certificates from GitHub are only fetched with test devices allowed.
     *
     * The controller owns the service from its start until {@link #closeCertificateService} at its stop or after a
     * failed start, so each start uses the current setting.
     */
    async #registerCertificateService(): Promise<void> {
        await this.#closeCertificateService();
        const { cdSigners, paaRoots } = await import('@matter/dcl-data/node');
        this.#certificateService = new DclCertificateService(this.#adapter.matterEnvironment, {
            fetchTestCertificates: true,
            fetchGithubCertificates: this.#testNetDclEnabled,
            acceptTestCertificates: this.#testNetDclEnabled,
            seed: {
                paaRoots: paaRoots({ includeTest: true }),
                cdSigners: cdSigners({ includeTest: true }),
            },
        });
    }

    async #closeCertificateService(): Promise<void> {
        if (this.#certificateService === undefined) {
            return;
        }
        this.#certificateService = undefined;
        await this.#adapter.matterEnvironment.close(DclCertificateService);
    }

    /** Test devices and test OTA images (test-net DCL) are allowed together by the custom/unofficial OTA updates setting. */
    get #testNetDclEnabled(): boolean {
        return !!(this.#adapter.config as MatterAdapterConfig).allowUnofficialUpdates;
    }

    /**
     * Creates the controller node with its OTA provider and its camera controller endpoint. A node created before a
     * failure is discarded again; a failing camera controller endpoint only leaves the controller without cameras.
     */
    async #createServerNode(): Promise<{ serverNode: ServerNode; otaProvider: Endpoint<OtaProviderEndpoint> }> {
        const serverNode = await createControllerServerNode(this.#adapter.matterEnvironment, {
            fabricLabel: this.#fabricLabel,
            ble: this.#useBle,
        });
        this.#serverNode = serverNode;
        try {
            const otaProvider = await serverNode.add(new Endpoint(OtaProviderEndpoint, { id: 'ota-provider' }));
            this.#otaProvider = otaProvider;
            // matter.js offers imported local and test-net images only with allowTestOtaImages
            if (this.#testNetDclEnabled) {
                await otaProvider.setStateOf(SoftwareUpdateManager, { allowTestOtaImages: true });
                this.#adapter.log.info('Enabled test OTA images (test-net DCL)');
            }
            await this.#addCameraRequestor(serverNode);
            return { serverNode, otaProvider };
        } catch (error) {
            await this.#discardServerNode(serverNode);
            throw error;
        }
    }

    async #start(): Promise<void> {
        await this.#registerCertificateService();
        // Before the node, which looks for BLE in the environment when it is created
        await this.#startRemoteBle();
        let serverNode: ServerNode;
        let otaProvider: Endpoint<OtaProviderEndpoint>;
        try {
            ({ serverNode, otaProvider } = await this.#createServerNode());
        } catch (error) {
            await this.#closeRemoteBle();
            await this.#closeCertificateService();
            throw error;
        }

        await this.#adapter.extendObjectAsync('controller.info', {
            type: 'channel',
            common: {
                name: 'Information',
            },
            native: {},
        });

        await this.#adapter.extendObjectAsync('controller.info.discovering', {
            type: 'state',
            common: {
                name: 'Discovering',
                role: 'indicator',
                type: 'boolean',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });

        await this.#adapter.setState('controller.info.discovering', false, true);

        let fabricIndex: FabricIndex;
        try {
            const fabricAuthority = await serverNode.env.load(FabricAuthority);
            fabricIndex = (await fabricAuthority.defaultFabric({ adminFabricLabel: this.#fabricLabel })).fabricIndex;
        } catch (error) {
            const errorText = inspect(error, { depth: 10 });
            this.#adapter.log.error(`Failed to start the controller: ${errorText}`);
            await this.#discardServerNode(serverNode);
            return;
        }

        let peers: ClientNode[];
        try {
            // Loading the peers is deferred to the first access of this getter, so it fails here rather than
            // in whichever call site happens to touch it first.
            peers = serverNode.peers.commissioned;
        } catch (error) {
            this.#adapter.log.error(`Failed to load the paired nodes: ${inspect(error, { depth: 10 })}`);
            this.#adapter.log.error(
                'The controller is stopped because its nodes could not be loaded. Restart the instance ' +
                    'first. If that does not help, the controller data is inconsistent - restore the instance ' +
                    'data directory and the objects of this instance from the same backup.',
            );
            await this.#discardServerNode(serverNode);
            return;
        }

        // Before the node goes online, so matter.js subscribes the peers with the corrected setting
        await this.#repairAutoSubscribe(peers);

        if (this.#closing) {
            return;
        }

        try {
            await serverNode.start();
        } catch (error) {
            const errorText = inspect(error, { depth: 10 });
            this.#adapter.log.error(`Failed to start the controller: ${errorText}`);
            await this.#discardServerNode(serverNode);
            return;
        }

        this.#fabricIndex = fabricIndex;
        if (this.#closing) {
            return;
        }

        if (this.#useBle && !(await controllerBleAvailable(serverNode))) {
            this.#useBle = false;
            const settings = bleSettingsOf(this.#parameters);
            const errorHint = settings.source === 'local' ? ' (see the error before)' : '';
            this.#adapter.log.warn(
                `BLE commissioning is not available because the controller could not use ${bleSourceText(settings)}${errorHint}. Commissioning over IP still works.`,
            );
        }

        this.#startTimeSync();

        this.#startThreadDiagnostics();

        await this.#startCameraService(fabricIndex);

        this.#registerChangeHandlers();

        this.#adapter.log.info(`Found ${peers.length} nodes: ${peers.map(peer => this.#logLabel(peer)).join(', ')}`);
        // Connecting them is automatic; this only builds their ioBroker representation.
        for (const peer of peers) {
            try {
                this.#adapter.log.info(`Initializing node "${this.#logLabel(peer)}" ...`);
                await this.nodeToIoBrokerStructure(peer);
            } catch (error) {
                this.#adapter.log.info(`Failed to initialize node "${this.#logLabel(peer)}": ${error.stack}`);
            }
        }

        this.#observers.on(
            otaProvider.eventsOf(SoftwareUpdateManager).updateAvailable,
            this.#contained('software update available', (peerAddress, info) => {
                const nodeIdStr = peerAddress.nodeId.toString();
                const node = this.#nodes.get(nodeIdStr);
                if (node === undefined) {
                    return;
                }
                // Use the new method that persists to state
                this.#adapter.log.info(
                    `Software update available for node ${node.logLabel}: version ${info.softwareVersionString} (${info.softwareVersion}), source: ${info.source}`,
                );
                node.setSoftwareUpdateAvailable(info);
                // Refresh UI to show the update available icon
                this.#adapter.refreshControllerDevices();
            }),
        );
        this.#observers.on(
            otaProvider.eventsOf(SoftwareUpdateManager).updateDone,
            this.#contained('software update done', peerAddress => {
                const nodeIdStr = peerAddress.nodeId.toString();
                const node = this.#nodes.get(nodeIdStr);
                if (node === undefined) {
                    return;
                }
                // Use the new method that clears the persisted state
                node.clearSoftwareUpdateAvailable().catch(error => {
                    this.#adapter.log.error(
                        `Error clearing update available state for node ${node.logLabel}: ${error}`,
                    );
                });
                // Notify the node that the update is complete (closes progress dialog)
                node.onSoftwareUpdateComplete(true).catch(error => {
                    this.#adapter.log.error(`Error handling update complete for node ${node.logLabel}: ${error}`);
                });
                // Refresh UI to remove the update available icon
                this.#adapter.refreshControllerDevices();
            }),
        );
        this.#observers.on(
            otaProvider.eventsOf(SoftwareUpdateManager).updateFailed,
            this.#contained('software update failed', peerAddress => {
                const nodeIdStr = peerAddress.nodeId.toString();
                const node = this.#nodes.get(nodeIdStr);
                if (node === undefined) {
                    return;
                }
                this.#adapter.log.warn(`Software update failed for node ${node.logLabel}`);
                // Notify the node that the update failed (closes progress dialog, shows error)
                node.onSoftwareUpdateFailed().catch(error => {
                    this.#adapter.log.error(`Error handling update failure for node ${node.logLabel}: ${error}`);
                });
                // Refresh UI
                this.#adapter.refreshControllerDevices();
            }),
        );
    }

    async #repairAutoSubscribe(peers: ClientNode[]): Promise<void> {
        const repaired = await enableAutoSubscribe(
            peers.map(peer => ({
                name: peer.id,
                get autoSubscribe() {
                    return peer.maybeStateOf(NetworkClient)?.autoSubscribe;
                },
                enable: () => peer.set({ network: { autoSubscribe: true } }),
            })),
            (name, error) =>
                this.#adapter.log.warn(`Could not turn on subscriptions for node "${name}": ${inspect(error)}`),
        );
        if (repaired > 0) {
            this.#adapter.log.info(`Turned subscriptions back on for ${repaired} node(s) that had them off`);
        }
    }

    /**
     * Drops the lock of a node that is gone. Only when nothing is queued or running on it, so a call holding or
     * awaiting its slot never loses it.
     */
    #pruneNodeLock(nodeIdStr: string): void {
        const lock = this.#nodeLocks.get(nodeIdStr);
        if (lock !== undefined && lock.count === 0 && lock.running === 0) {
            this.#nodeLocks.delete(nodeIdStr);
        }
    }

    /**
     * Removes a decommissioned node and its ioBroker objects. A device that left the fabric, through a factory
     * reset or a removal by another controller, is gone for good, so nothing of it is kept.
     *
     * A removal from ioBroker emits the same `decommissioned` while {@link decommissionNode} holds the node lock,
     * and that call drops the node from `#nodes` before it releases the lock, so this finds nothing left to do.
     */
    async #removeDecommissionedNode(nodeIdStr: string): Promise<void> {
        const slot = await this.#getNodeLock(nodeIdStr).obtainSlot();
        const node = this.#nodes.get(nodeIdStr);
        try {
            if (node !== undefined) {
                this.#nodes.delete(nodeIdStr);
                this.#adapter.log.info(
                    `Node "${node.logLabel}" left the fabric, for example after a factory reset or a removal by another controller. Removing it and its objects in ${node.nodeBaseId}`,
                );
                await node.destroy();
                await this.#adapter.delObjectAsync(node.nodeBaseId, { recursive: true });
            }
        } finally {
            slot.close();
            this.#pruneNodeLock(nodeIdStr);
        }
        if (node !== undefined) {
            this.#updateCallback();
        }
    }

    #getNodeLock(nodeIdStr: string): Semaphore {
        let lock = this.#nodeLocks.get(nodeIdStr);
        if (lock === undefined) {
            lock = new Semaphore(`controller-node-${nodeIdStr}`);
            this.#nodeLocks.set(nodeIdStr, lock);
        }
        return lock;
    }

    async nodeToIoBrokerStructure(node: ClientNode, nodeDetails?: { operationalAddress?: string }): Promise<void> {
        const nodeId = node.state.commissioning.peerAddress?.nodeId;
        if (nodeId === undefined) {
            // Without a node id the structure would be written under the peer id, beside the node's real tree
            this.#adapter.log.debug(`Node "${node.id}" has no node id, so it has no ioBroker structure`);
            return;
        }
        const nodeIdStr = nodeId.toString();

        const watched = this.#watchedPeers.get(node);
        if (watched === undefined) {
            return;
        }
        // One rebuild per node id at a time, so a losing GeneralMatterNode is never overwritten in #nodes undestroyed.
        const slot = await this.#getNodeLock(nodeIdStr).obtainSlot();
        try {
            if (!this.#isActive(watched)) {
                return;
            }

            const oldDevice = this.#nodes.get(nodeIdStr);
            // The replacement writes the connection state itself, so the devices do not blink offline
            await oldDevice?.destroy({ keepConnectionState: true });
            // stop() and the removals destroy what is in #nodes, so a node added after they ran would be missed
            if (!this.#isActive(watched)) {
                return;
            }

            const device = new GeneralMatterNode(
                this.#adapter,
                node,
                this.#parameters,
                () => watched.firstReportApplied,
                this.#otaProvider,
            );
            this.#nodes.set(nodeIdStr, device);
            await device.initialize(nodeDetails);
            if (!this.#isActive(watched)) {
                return;
            }

            // An already-connected node emits no further connectionStateChanged, so register it here too
            this.#registerNodeForTimeSync(node);
            this.#registerNodeForThreadPolling(node);
        } finally {
            slot.close();
        }
    }

    /**
     * matter.js replaces the controller's `Fabric` object when it rotates the operational key, which the first
     * commissioning on fresh storage does, so the fabric is resolved by index on every use instead of being kept.
     */
    #currentFabric(): Fabric | undefined {
        if (this.#serverNode === undefined || this.#fabricIndex === undefined) {
            return undefined;
        }
        // get() would construct a FabricManager again while the closing node has already removed it
        return this.#serverNode.env.maybeGet(FabricManager)?.maybeFor(this.#fabricIndex);
    }

    #peerAddress(nodeId: NodeId): PeerAddress | undefined {
        if (this.#fabricIndex === undefined) {
            return undefined;
        }
        return PeerAddress({ nodeId, fabricIndex: this.#fabricIndex });
    }

    /**
     * Adds the endpoint cameras send the answers and ICE candidates of a WebRTC session to. A failure is logged, and
     * the controller runs without camera support.
     */
    async #addCameraRequestor(serverNode: ServerNode): Promise<void> {
        try {
            this.#cameraRequestor = await serverNode.add(
                new Endpoint(CameraControllerEndpoint, { id: 'camera-controller' }),
            );
        } catch (error) {
            this.#adapter.log.warn(`Camera live view is not available: ${inspect(error, { depth: 10 })}`);
        }
    }

    /**
     * Camera streaming needs the requestor endpoint; without it, or when the service fails to start, the controller
     * runs on without camera support.
     */
    async #startCameraService(fabricIndex: FabricIndex): Promise<void> {
        const requestor = this.#cameraRequestor;
        if (requestor === undefined) {
            return;
        }
        const service = new CameraService({
            requestor,
            fabricIndex,
            localNodeId: () => {
                const fabric = this.#currentFabric();
                if (fabric === undefined) {
                    throw new Error('The controller has no fabric');
                }
                return fabric.nodeId;
            },
            node: nodeId => {
                const peerAddress = this.#peerAddress(nodeId);
                return peerAddress === undefined ? undefined : this.#serverNode?.peers.get(peerAddress);
            },
            syncTime: nodeId => this.#syncNodeTime(nodeId),
            formatNode: nodeId => this.#nodeIdLogLabel(nodeId),
            sendToGui: event =>
                void this.#adapter
                    .sendToGui({ command: 'cameraEvent', cameraEvent: event })
                    .catch(error => this.#adapter.log.debug(`Error sending a camera event to the GUI: ${error}`)),
        });
        try {
            await service.initialize();
            this.#cameraService = service;
        } catch (error) {
            this.#adapter.log.warn(`Camera live view is not available: ${inspect(error, { depth: 10 })}`);
        }
    }

    /**
     * Handles a `controllerCamera*` message of the admin GUI. These bypass the controller action queue: a live view
     * sends its ICE candidates while its start is still running.
     */
    async handleCameraMessage(command: CameraMessageCommand, message: unknown): Promise<MessageResponse> {
        const service = this.#cameraService;
        if (service === undefined) {
            return { error: 'Camera support is not available. Is the controller running?' };
        }
        return service.handleMessage(command, message);
    }

    /**
     * Takes a snapshot of a camera endpoint of a paired node, for its snapshot state and the views of the device
     * manager. See {@link CameraService.snapshot} for the options.
     */
    async captureCameraSnapshot(
        nodeId: NodeId,
        endpointId: EndpointNumber,
        options?: SnapshotOptions,
    ): Promise<SnapshotResult> {
        const service = this.#cameraService;
        if (service === undefined) {
            throw new Error('Camera support is not available. Is the controller running?');
        }
        return service.snapshot(nodeId, endpointId, options);
    }

    /** Ends the camera live views of one admin page (`owner`). */
    async releaseCameraSessions(owner: string): Promise<void> {
        await this.#cameraService?.releaseSessions(owner);
    }

    #startTimeSync(): void {
        const { enableTimeSync } = this.#adapter.config as MatterAdapterConfig;
        if (enableTimeSync === false) {
            this.#adapter.log.info('Time synchronization is disabled');
            return;
        }
        this.#adapter.log.info('Time synchronization enabled');
        this.#timeSyncManager = new TimeSyncManager({
            syncTime: peer => this.#syncNodeTime(peer.nodeId),
            nodeConnected: peer => this.#nodes.get(peer.nodeId.toString())?.isConnected ?? false,
            commissionedNodeCount: () => this.#serverNode?.peers.commissioned.length ?? 0,
        });
    }

    /**
     * Ensures ICD detection has run for a node and that both periodic processors (time sync, Thread
     * topology polling) observe its LIT status toggling, regardless of which one triggers first.
     *
     * Subscribes on `deviceNode.icdChanged` rather than `deviceNode.icd.changed`: the latter is
     * recreated (and the old instance's listeners dropped) every time `applyConfiguration()` runs a
     * clear-and-rebuild, which would otherwise silently stop LIT toggles from reaching either
     * processor until the node's next reconnect. `icdChanged` outlives that rebuild, so one
     * subscription per `GeneralMatterNode` is enough.
     */
    #ensureIcdTracking(node: ClientNode, deviceNode: GeneralMatterNode): NodeIcdManager | undefined {
        // The peer's root endpoint structure can still be unpopulated at this point on a node's first
        // remote initialization, which is exactly when a fresh registration matters most; retry so LIT
        // capability is not silently defaulted to false for the rest of the process lifetime.
        deviceNode.ensureIcdManager();
        if (!this.#icdChangeSubscribed.has(deviceNode)) {
            this.#icdChangeSubscribed.add(deviceNode);
            // register()/unregister() (Battery Saver Mode toggle) flip the peer's operating mode without
            // reconnecting, so only this re-registers the peer with its current LIT status.
            deviceNode.icdChanged.on(() => {
                this.#registerNodeForTimeSync(node);
                this.#registerNodeForThreadPolling(node);
            });
        }
        return deviceNode.icd;
    }

    #registerNodeForTimeSync(node: ClientNode): void {
        if (this.#timeSyncManager === undefined || !node.lifecycle.isSeeded) {
            return;
        }
        const peer = node.state.commissioning.peerAddress;
        if (peer === undefined) {
            return;
        }
        try {
            const deviceNode = this.#nodes.get(peer.nodeId.toString());
            const icd = deviceNode !== undefined ? this.#ensureIcdTracking(node, deviceNode) : undefined;
            this.#timeSyncManager.registerNode(peer, readTimeSyncCapabilities(node), icd?.longIdleTimeActive ?? false);
        } catch (error) {
            this.#adapter.log.debug(
                `Error registering node ${formatPeerLogLabel(peer)} for time synchronization: ${error}`,
            );
        }
    }

    #unregisterNodeFromTimeSync(nodeId: NodeId): void {
        const peer = this.#peerAddress(nodeId);
        if (peer !== undefined) {
            this.#timeSyncManager?.unregisterNode(peer);
        }
    }

    #registerNodeForThreadPolling(node: ClientNode): void {
        if (this.#threadDetailsPoller === undefined || !node.lifecycle.isSeeded) {
            return;
        }
        const peer = node.state.commissioning.peerAddress;
        if (peer === undefined) {
            return;
        }
        try {
            const deviceNode = this.#nodes.get(peer.nodeId.toString());
            const icd = deviceNode !== undefined ? this.#ensureIcdTracking(node, deviceNode) : undefined;
            const isThreadNode = this.#getNetworkType(node) === 'thread';
            this.#threadDetailsPoller.registerNode(peer, isThreadNode, icd?.longIdleTimeActive ?? false);
        } catch (error) {
            this.#adapter.log.debug(
                `Error registering node ${formatPeerLogLabel(peer)} for Thread topology polling: ${error}`,
            );
        }
    }

    #unregisterNodeFromThreadPolling(nodeId: NodeId): void {
        const peer = this.#peerAddress(nodeId);
        if (peer !== undefined) {
            this.#threadDetailsPoller?.unregisterNode(peer);
        }
    }

    /**
     * Push UTC time (and, for TimeZone-feature nodes, time zone + DST) to a node's
     * TimeSynchronization cluster.
     */
    async #syncNodeTime(nodeId: NodeId): Promise<void> {
        const rootEndpoint = this.#nodes.get(nodeId.toString())?.node;
        if (rootEndpoint === undefined) {
            throw new Error(`Node ${nodeId} is not available`);
        }
        const capabilities = readTimeSyncCapabilities(rootEndpoint);
        if (!capabilities.supported) {
            throw new Error(`Node ${nodeId} does not expose the TimeSynchronization cluster`);
        }
        const commands = rootEndpoint.commandsOf(TimeSynchronizationClient);
        const invokers: TimeSyncInvokers = {
            setUtcTime: async fields => {
                await commands.setUtcTime(fields);
            },
            setTimeZone: fields => commands.setTimeZone(fields),
            setDstOffset: async fields => {
                await commands.setDstOffset(fields);
            },
        };
        await pushNodeTime({ invokers, capabilities, nowMs: Time.nowMs });
    }

    #registerStoredThreadCredentials(): void {
        registerThreadCredentialsFromHex(
            this.#threadCredentials,
            this.#parameters.threadOperationalDataSet,
            'stored:default',
        );
        for (const entry of this.#parameters.additionalThreadCredentials ?? []) {
            registerThreadCredentialsFromHex(this.#threadCredentials, entry.operationalDataset, `stored:${entry.id}`);
        }
    }

    #startThreadDiagnostics(): void {
        // Thread diagnostics are non-critical; never let their setup abort controller startup
        try {
            this.#registerStoredThreadCredentials();

            const env = this.#adapter.matterEnvironment;
            const registry = new BorderRouterRegistry(env);
            this.#borderRouterRegistry = registry;
            registry.start().catch(error => {
                this.#adapter.log.warn(`Failed to start Thread border router discovery: ${error}`);
            });

            const threadDiagnosticsEnabled =
                (this.#adapter.config as MatterAdapterConfig).threadDiagnosticsEnabled ?? true;
            const service = new ThreadDiagnosticsService({
                enabled: threadDiagnosticsEnabled,
                borderRouters: registry,
                credentials: this.#threadCredentials,
                makeRestSource: cap => {
                    const { host, port } = parseRestBaseUrl(cap.baseUrl);
                    return new OtbrRestDiagnosticSource(new OtbrRestClient({ host, port }), cap);
                },
                makeMeshcopSource: (creds, br) => connectMeshcop({ environment: env, creds, br }),
                bootstrapCredentialsFromRest: async cap => {
                    const { host, port } = parseRestBaseUrl(cap.baseUrl);
                    const ds = await new OtbrRestClient({ host, port }).getActiveDataset();
                    if (ds !== undefined) {
                        this.#threadCredentials.register(ds);
                    }
                },
            });
            this.#threadDiagnostics = service;
            this.#observers.on(
                service.events.batchUpdated,
                this.#contained('Thread diagnostics', batch => this.#sendThreadDiagnosticsUpdate(service, batch)),
            );

            if (threadDiagnosticsEnabled) {
                const connector: ThreadTopologyConnector = {
                    nodeConnected: peer => this.#nodes.get(peer.nodeId.toString())?.isConnected ?? false,
                    readTopology: async peer => {
                        await this.#refreshSingleNodeNetworkData(peer.nodeId.toString());
                        this.#sendNetworkGraphUpdate();
                    },
                };
                this.#threadDetailsPoller = new ThreadDetailsPoller(connector);
            }
        } catch (error) {
            this.#adapter.log.warn(`Failed to start Thread diagnostics: ${error}`);
        }
    }

    #sendThreadDiagnosticsUpdate(service: ThreadDiagnosticsService, batch: ThreadDiagnosticsBatch): void {
        if (this.#closing || this.#adapter.closing || !this.#adapter.shouldSendToGui) {
            return;
        }
        this.#adapter
            .sendToGui({
                command: 'threadDiagnosticsUpdate',
                threadDiagnostics: serializeBatch(batch, service.remainingTtl(batch)),
            })
            .catch(error => this.#adapter.log.debug(`Error sending thread diagnostics update: ${error}`));
    }

    async getState(): Promise<void> {
        // nothing to do
    }

    async commissionDevice(data: EndUserCommissioningOptions): Promise<AddDeviceResult> {
        const serverNode = this.#serverNode;
        if (!serverNode) {
            return { error: 'Controller is not activated.', result: false };
        }
        const commissioningOptions: CommissioningClient.BaseCommissioningOptions = {
            regulatoryLocation: GeneralCommissioning.RegulatoryLocationType.IndoorOutdoor,
            regulatoryCountryCode: 'XX',
        };

        if (this.#useBle) {
            const wifi = resolveWifiCredential(this.#parameters, data.wifiCredentialId);
            if (wifi) {
                this.#adapter.log.debug(`Registering Commissioning over BLE with WiFi: ${wifi.ssid}`);
                commissioningOptions.wifiNetwork = { wifiSsid: wifi.ssid, wifiCredentials: wifi.password };
            } else if (data.wifiCredentialId && data.wifiCredentialId !== DEFAULT_CREDENTIAL_ID) {
                this.#adapter.log.warn(
                    `WiFi credential set "${data.wifiCredentialId}" is not configured; commissioning without WiFi credentials.`,
                );
            }

            const thread = resolveThreadCredential(this.#parameters, data.threadCredentialId);
            if (thread) {
                this.#adapter.log.debug(`Registering Commissioning over BLE with Thread: ${thread.networkName}`);
                commissioningOptions.threadNetwork = {
                    networkName: thread.networkName,
                    operationalDataset: thread.operationalDataset,
                };
            } else if (data.threadCredentialId && data.threadCredentialId !== DEFAULT_CREDENTIAL_ID) {
                this.#adapter.log.warn(
                    `Thread credential set "${data.threadCredentialId}" is not configured; commissioning without Thread credentials.`,
                );
            }
        }

        let passcode: number | undefined = undefined;
        let shortDiscriminator: number | undefined = undefined;
        let longDiscriminator: number | undefined = undefined;
        let productId: number | undefined = undefined;
        let vendorId: VendorId | undefined = undefined;
        let knownAddress: ServerAddressUdp | undefined = undefined;
        let bleOnlyCodeWithoutBle = false;
        if ('manualCode' in data && data.manualCode.length > 0) {
            const pairingCodeCodec = ManualPairingCodeCodec.decode(data.manualCode);
            shortDiscriminator = pairingCodeCodec.shortDiscriminator;
            longDiscriminator = undefined;
            passcode = pairingCodeCodec.passcode;
        } else if ('qrCode' in data && data.qrCode.length > 0) {
            const pairingCodeCodec = QrPairingCodeCodec.decode(data.qrCode);
            // TODO handle the case where multiple devices are included
            const capabilities = DiscoveryCapabilitiesSchema.decode(pairingCodeCodec[0].discoveryCapabilities);
            bleOnlyCodeWithoutBle = isBleOnlyCodeWithoutBle(capabilities, this.#useBle);
            longDiscriminator = pairingCodeCodec[0].discriminator;
            shortDiscriminator = undefined;
            passcode = pairingCodeCodec[0].passcode;
            // A QR payload does not have to carry them, and the commissioning options only take the pair
            const codeVendorId = pairingCodeCodec[0].vendorId;
            vendorId = codeVendorId === undefined ? undefined : VendorId(codeVendorId, false);
            productId = pairingCodeCodec[0].productId;
        } else if ('passcode' in data) {
            passcode = data.passcode;
            vendorId = VendorId(data.vendorId);
            productId = data.productId;
            if (data.ip && data.port) {
                // Mainly Android
                if (data.ip.startsWith('/')) {
                    // Sometimes strange character is there
                    data.ip = data.ip.substring(1);
                }
                // Link local addresses from Mobile devices are not really useful
                if (!data.ip.startsWith('fe80')) {
                    knownAddress = {
                        type: 'udp',
                        ip: data.ip,
                        port: data.port,
                    };
                }
            }
        }
        const { device } = data;
        if (device) {
            longDiscriminator = undefined;
            shortDiscriminator = undefined;
        }

        // this.#adapter.log.debug(`Commissioning ... ${JSON.stringify(options)}`);
        if (passcode === undefined) {
            throw new Error('Passcode is missing');
        }

        const certificateService = this.#certificateService;
        if (certificateService === undefined) {
            throw new Error('The controller is not running');
        }
        // Attestation lookups refuse to run before the first certificate update after start has finished
        await certificateService.construction;

        const options: CommissioningDiscovery.Options = {
            ...commissioningOptions,
            passcode,
            discoveryCapabilities: { onIpNetwork: true, ble: this.#useBle },
            ...(longDiscriminator !== undefined ? { discriminator: longDiscriminator } : {}),
            onAttestationFailure: attestationPolicy(this.#testNetDclEnabled, this.#adapter.log),
        };

        const discoveryOptions: CommissioningDiscovery.Options = {
            ...options,
            ...(shortDiscriminator !== undefined ? { shortDiscriminator } : {}),
            ...(vendorId !== undefined ? { vendorId, productId } : {}),
        };
        let peer: ClientNode | undefined;
        try {
            // An address the mobile app supplied is more specific than a discovery record, so it wins.
            if (knownAddress !== undefined) {
                peer = await this.#commissionAtKnownAddress(serverNode, knownAddress, options);
            }
            if (peer === undefined) {
                if (device) {
                    peer = await serverNode.peers.forDescriptor(device);
                    await peer.commission(options);
                } else {
                    // Without a descriptor the identifiers steer discovery, which commission() runs itself.
                    peer = await serverNode.peers.commission(discoveryOptions);
                }
            }
        } catch (error) {
            const failure = classifyCommissioningFailure(error, bleOnlyCodeWithoutBle);
            if (failure === undefined) {
                throw error;
            }
            this.#adapter.log.warn(`Commissioning failed (${failure.message}): ${inspect(error, { depth: 10 })}`);
            throw failure;
        }

        const nodeId = peer.state.commissioning.peerAddress?.nodeId;
        if (nodeId === undefined) {
            return { result: false, error: 'Commissioning finished without a node id' };
        }
        await this.registerCommissionedNode(nodeId, peer);

        return { result: true, nodeId: nodeId.toString() };
    }

    /**
     * Commissions the device at an address the caller supplied, which can be stale.
     *
     * @returns the commissioned peer, or `undefined` when nothing usable answered at the address, so the caller
     *   can discover the device instead. Any other failure is thrown.
     */
    async #commissionAtKnownAddress(
        serverNode: ServerNode,
        address: ServerAddressUdp,
        options: CommissioningDiscovery.Options,
    ): Promise<ClientNode | undefined> {
        const peer = await serverNode.peers.forDescriptor({ addresses: [address] });
        try {
            await peer.commission(options);
            return peer;
        } catch (error) {
            if (peer.lifecycle.isCommissioned) {
                throw error;
            }
            // An address-only descriptor never matches an existing peer, so a retry would add another one
            await peer
                .delete()
                .catch(deleteError =>
                    this.#adapter.log.warn(`Could not remove the peer of a failed commissioning: ${deleteError}`),
                );
            if (!isUnreachedAddress(error)) {
                throw error;
            }
            this.#adapter.log.info(
                `Commissioning at the supplied address ${address.ip}:${address.port} failed, discovering the device instead: ${error}`,
            );
            return undefined;
        }
    }

    async completeCommissioningForNode(nodeId: NodeId, discoveryData?: DiscoveryData): Promise<AddDeviceResult> {
        if (!this.#serverNode) {
            return {
                result: false,
                error: `Can not register NodeId "${nodeId}" because controller not initialized.`,
            };
        }

        const peer = await this.#serverNode.peers.completeCommissioning(nodeId, discoveryData);

        await this.registerCommissionedNode(nodeId, peer);

        return { result: true, nodeId: nodeId.toString() };
    }

    async registerCommissionedNode(nodeId: NodeId, peer?: ClientNode): Promise<void> {
        const peerAddress = this.#peerAddress(nodeId);
        const node = peer ?? (peerAddress === undefined ? undefined : this.#serverNode?.peers.get(peerAddress));
        if (node === undefined) {
            // should never happen
            throw new Error(`Node ${nodeId} is not connected but commissioning was successful. Should not happen.`);
        }

        await this.nodeToIoBrokerStructure(node, { operationalAddress: operationalAddressOf(node) });

        this.#adapter.log.debug(`Commissioning successfully completed with nodeId "${this.#nodeIdLogLabel(nodeId)}"`);
        this.#updateCallback();
    }

    async #discovery(obj: ioBroker.Message): Promise<void> {
        const serverNode = this.#serverNode;
        if (!serverNode) {
            return;
        }
        if (this.#activeDiscovery !== undefined) {
            // A second scan would report the same devices while leaving the first one running unstoppable,
            // so the caller joins the one in flight instead.
            this.#adapter.log.info(`Discovering already running, waiting for its result...`);
            this.#discoveryCallbacks.push(obj);
            return;
        }

        await this.#adapter.setState('controller.info.discovering', true, true);
        this.#discovering = true;
        this.#adapter.log.info(`Start the discovering...`);
        const discovery = serverNode.peers.discover({ timeout: Seconds(60) });
        this.#activeDiscovery = discovery;
        this.#discoveryCallbacks.push(obj);

        const observers = new ObserverGroup();
        // The same device announces repeatedly for as long as discovery runs.
        const seen = new Set<string>();
        observers.on(
            discovery.discovered,
            this.#contained('discovered device', node => {
                const commissioning = node.maybeStateOf(CommissioningClient);
                if (commissioning === undefined) {
                    return;
                }
                const device = RemoteDescriptor.fromLongForm(commissioning) as CommissionableDevice;
                const identifier = device.deviceIdentifier ?? JSON.stringify(device.addresses ?? []);
                if (seen.has(identifier)) {
                    return;
                }
                seen.add(identifier);
                this.#adapter.log.debug(`Discovered Device: ${Diagnostic.json(device)}`);
                if (this.#discovering) {
                    this.#adapter
                        .sendToGui({
                            command: 'discoveredDevice',
                            device,
                        })
                        .catch(error => this.#adapter.log.info(`Error sending to GUI: ${error}`));
                }
            }),
        );

        const finish = async (): Promise<void> => {
            observers.close();
            this.#discovering = false;
            await this.#adapter
                .setState('controller.info.discovering', false, true)
                .catch(error => this.#adapter.log.info(`Error setting state: ${error}`));
        };
        // The scan stays the active one until its callers have been answered, so a command arriving while
        // it finishes joins it and is answered here rather than waiting for a scan that is already over.
        const answer = (response: Record<string, unknown>): void => {
            const callers = this.#discoveryCallbacks;
            this.#discoveryCallbacks = [];
            this.#activeDiscovery = undefined;
            for (const caller of callers) {
                if (caller.callback) {
                    this.#adapter.sendTo(caller.from, caller.command, response, caller.callback);
                }
            }
        };

        discovery
            .then(async nodes => {
                const result = nodes
                    .map(node => node.maybeStateOf(CommissioningClient))
                    .filter(commissioning => commissioning !== undefined)
                    .map(commissioning => RemoteDescriptor.fromLongForm(commissioning) as CommissionableDevice);
                await finish();
                this.#adapter.log.info(`Discovering stopped. Found ${result.length} devices.`);
                answer({ result });
            })
            .catch(async error => {
                const errorText = inspect(error, { depth: 10 });
                await finish();
                this.#adapter.log.warn(`Error while handling command "${obj.command}" for controller: ${errorText}`);
                answer({ error: error.message });
            });
    }

    async #discoveryStop(): Promise<void> {
        const activeDiscovery = this.#activeDiscovery;
        if (activeDiscovery) {
            this.#discovering = false;
            await this.#adapter.setState('controller.info.discovering', false, true);
            this.#adapter.log.info(`Stop the discovering...`);
            // Resolves the discovery, so its own handler answers the callers and clears #activeDiscovery
            activeDiscovery.stop();
        }
    }

    async showNewCommissioningCode(nodeId: NodeId): Promise<{
        manualPairingCode: string;
        qrPairingCode: string;
    } | null> {
        const peerAddress = this.#peerAddress(nodeId);
        const node = peerAddress === undefined ? undefined : this.#serverNode?.peers.get(peerAddress);
        if (node) {
            return await node.openEnhancedCommissioningWindow();
        }
        return null;
    }

    async #otaFilesIn(path: string): Promise<string[]> {
        const entries = await readdir(path);
        return entries.filter(f => f.toLowerCase().endsWith('.ota'));
    }

    /**
     * Import custom OTA update files from a directory.
     *
     * With custom OTA updates disabled in the adapter settings, nothing is imported, because matter.js offers local
     * images only with `allowTestOtaImages`, which follows that setting. Files found in the directory are then only
     * logged.
     *
     * @param customPath Optional custom path. If not provided, uses adapter config or default.
     * @returns Number of imported files
     */
    async importCustomOtaUpdates(customPath?: string): Promise<number> {
        if (this.#otaProvider === undefined) {
            this.#adapter.log.debug('Not importing custom OTA updates, because the controller is not running');
            return 0;
        }
        const path = customPath || this.#adapter.customOtaPath;

        if (!this.#testNetDclEnabled) {
            const files = await this.#otaFilesIn(path).catch(() => new Array<string>());
            if (files.length > 0) {
                this.#adapter.log.info(
                    `Not importing ${files.length} OTA file(s) from "${path}", because "Allow test devices and custom/unofficial OTA updates" is disabled in the adapter settings`,
                );
            }
            return 0;
        }

        try {
            await mkdir(path, { recursive: true });
        } catch {
            // Directory might already exist
        }

        const otaService = this.#adapter.matterEnvironment.get(DclOtaUpdateService);

        let files: string[];
        try {
            files = await this.#otaFilesIn(path);
        } catch (error) {
            this.#adapter.log.warn(`Cannot read custom OTA directory "${path}": ${error}`);
            return 0;
        }

        if (files.length === 0) {
            this.#adapter.log.info(`No OTA files found in "${path}"`);
            return 0;
        }

        this.#adapter.log.info(`Found ${files.length} OTA files in "${path}"`);
        let imported = 0;

        for (const file of files) {
            const filePath = join(path, file);
            try {
                // Check if file exists and is readable
                const fileStat = await stat(filePath);
                if (!fileStat.isFile()) {
                    continue;
                }

                this.#adapter.log.debug(`Importing OTA file: ${file}`);

                // Create a stream for reading header info
                const stream1 = Readable.toWeb(createReadStream(filePath)) as ReadableStream<Uint8Array>;
                const updateInfo = await otaService.updateInfoFromStream(stream1, `file://${filePath}`);

                this.#adapter.log.info(
                    `OTA file "${file}": vendorId=${updateInfo.vid}, productId=${updateInfo.pid}, version=${updateInfo.softwareVersion}`,
                );

                // Create another stream for storing
                const stream2 = Readable.toWeb(createReadStream(filePath)) as ReadableStream<Uint8Array>;
                await otaService.store(stream2, updateInfo, 'local');

                imported++;
                this.#adapter.log.info(`Successfully imported OTA file: ${file}`);

                // Delete the original file after a successful import
                await unlink(filePath);
                this.#adapter.log.debug(`Deleted original OTA file: ${file}`);
            } catch (error) {
                this.#adapter.log.warn(`Failed to import OTA file "${file}": ${error}`);
            }
        }

        this.#adapter.log.info(`Imported ${imported} of ${files.length} OTA files`);
        return imported;
    }

    /**
     * Get network graph data for all connected nodes.
     * Collects WiFi and Thread diagnostics data for visualization.
     */
    getNetworkGraphData(): NetworkGraphData {
        const nodes: NetworkNodeData[] = [];

        for (const [nodeId, node] of this.#nodes) {
            try {
                const nodeData = this.#collectNodeNetworkData(nodeId, node);
                if (nodeData) {
                    nodes.push(nodeData);
                }
            } catch (error) {
                this.#adapter.log.debug(
                    `Error collecting network data for node ${this.#nodeIdLogLabel(nodeId)}: ${error}`,
                );
            }
        }

        return { nodes, timestamp: Date.now() };
    }

    /**
     * Refresh network diagnostics data for specified nodes by re-reading cluster attributes.
     * Uses getMultipleAttributes to send one efficient request per node.
     *
     * LIT nodes are deferred (see `refreshWithLongIdleTimeDeferral`) so a sleeping peer cannot block
     * this command's resolution for the rest of the batch, or for whatever else is waiting on the
     * shared controller-action queue this command runs under.
     */
    async refreshNodeNetworkData(nodeIds: string[]): Promise<void> {
        this.#adapter.log.debug(
            `Refreshing network data for nodes: ${nodeIds.map(nodeId => this.#nodeIdLogLabel(nodeId)).join(', ')}`,
        );

        const isLongIdleTime = (nodeIdStr: string): boolean => {
            const node = this.#nodes.get(nodeIdStr);
            // The root endpoint structure can still be unpopulated the first time this runs for a
            // node (mirrors #ensureIcdTracking); without the retry, #icd stays undefined and this
            // would default to "not LIT", awaiting a sleeping peer's read for the rest of the batch.
            node?.ensureIcdManager();
            return node?.icd?.longIdleTimeActive ?? false;
        };

        const readNode = async (nodeIdStr: string): Promise<void> => {
            try {
                await this.#refreshSingleNodeNetworkData(nodeIdStr);
            } catch (error) {
                this.#adapter.log.debug(
                    `Error refreshing network data for node ${this.#nodeIdLogLabel(nodeIdStr)}: ${error}`,
                );
            }
        };

        const readWithoutDuplicateLongIdleTimeReads = async (nodeIdStr: string): Promise<void> => {
            if (!isLongIdleTime(nodeIdStr)) {
                await readNode(nodeIdStr);
                return;
            }
            await runDedupedByKey(
                this.#pendingLongIdleTimeReads,
                nodeIdStr,
                () => readNode(nodeIdStr),
                () =>
                    this.#adapter.log.debug(
                        `Skipping refresh for node ${this.#nodeIdLogLabel(nodeIdStr)}: a LIT read is already pending`,
                    ),
            );
        };

        await refreshWithLongIdleTimeDeferral(nodeIds, isLongIdleTime, readWithoutDuplicateLongIdleTimeReads, () =>
            this.#sendNetworkGraphUpdate(),
        );

        // Send updated network graph data
        this.#sendNetworkGraphUpdate();
    }

    /**
     * Re-read one node's network diagnostics cluster (Thread or WiFi) by node type. NeighborTable,
     * RouteTable and WiFi signal attributes are otherwise reported only on subscription
     * (re)establishment; this is also what the periodic Thread topology poller calls per node.
     */
    /**
     * Narrows a wanted attribute list to the ones the peer actually exposes. Several diagnostics attributes
     * are conformance-optional (Rloc16 for one) and `getStateOf` rejects the whole read if a single requested
     * attribute is absent. `behaviors.elementsOf().attributes` is the same set matter.js validates against;
     * the cached state object is not, as it carries keys for unsupported attributes too.
     */
    #supportedAttributes<const T extends readonly string[]>(
        endpoint: Endpoint,
        type: Behavior.Type,
        wanted: T,
    ): T[number][] {
        const supported = endpoint.behaviors.elementsOf(type).attributes;
        return wanted.filter(name => supported.has(name));
    }

    async #refreshSingleNodeNetworkData(nodeIdStr: string): Promise<void> {
        const node = this.#nodes.get(nodeIdStr);
        if (!node) {
            this.#adapter.log.debug(`Node ${this.#nodeIdLogLabel(nodeIdStr)} not found for refresh`);
            return;
        }

        if (!node.isConnected) {
            this.#adapter.log.debug(`Node ${this.#nodeIdLogLabel(nodeIdStr)} is offline, skipping refresh`);
            return;
        }

        const networkType = this.#getNetworkType(node.node);

        if (networkType === 'thread') {
            const attributes = this.#supportedAttributes(node.node, ThreadNetworkDiagnosticsClient, [
                'channel',
                'routingRole',
                'neighborTable',
                'routeTable',
                'rloc16',
            ]);
            if (attributes.length === 0) {
                this.#adapter.log.debug(
                    `Node ${this.#nodeIdLogLabel(nodeIdStr)} exposes no Thread diagnostics attributes to refresh`,
                );
                return;
            }
            await node.node.getStateOf(ThreadNetworkDiagnosticsClient, attributes, {
                includeKnownVersions: true,
            });
        } else if (networkType === 'wifi') {
            const attributes = this.#supportedAttributes(node.node, WiFiNetworkDiagnosticsClient, [
                'bssid',
                'securityType',
                'wiFiVersion',
                'channelNumber',
                'rssi',
            ]);
            if (attributes.length === 0) {
                this.#adapter.log.debug(
                    `Node ${this.#nodeIdLogLabel(nodeIdStr)} exposes no WiFi diagnostics attributes to refresh`,
                );
                return;
            }
            await node.node.getStateOf(WiFiNetworkDiagnosticsClient, attributes, {
                includeKnownVersions: true,
            });
        } else {
            this.#adapter.log.debug(`Node ${this.#nodeIdLogLabel(nodeIdStr)} has no network diagnostics to refresh`);
            return;
        }

        this.#adapter.log.debug(`Successfully refreshed network data for node ${this.#nodeIdLogLabel(nodeIdStr)}`);
    }

    /**
     * Send network graph update to GUI with debouncing to avoid excessive updates.
     * Debounce time is 1 second to batch rapid changes.
     */
    #sendNetworkGraphUpdate(): void {
        if (this.#networkGraphUpdateTimer) {
            this.#adapter.clearTimeout(this.#networkGraphUpdateTimer);
        }
        if (this.#closing || this.#adapter.closing) {
            return;
        }
        this.#networkGraphUpdateTimer = this.#adapter.setTimeout(async () => {
            // getNetworkGraphData() walks every endpoint of every node and does a model lookup per device type
            if (!this.#adapter.shouldSendToGui) {
                return;
            }
            try {
                const data = this.getNetworkGraphData();
                await this.#adapter.sendToGui({
                    command: 'networkGraphUpdate',
                    networkGraphData: data,
                });
            } catch (error) {
                this.#adapter.log.debug(`Error sending network graph update: ${error}`);
            }
        }, 1000);
    }

    /**
     * Check if the cluster ID is relevant for network graph visualization.
     */
    #isNetworkRelevantCluster(clusterId: number): boolean {
        // WiFiNetworkDiagnostics cluster ID: 0x0036 (54)
        // ThreadNetworkDiagnostics cluster ID: 0x0035 (53)
        // NetworkCommissioning cluster ID: 0x0031 (49)
        return clusterId === 0x0036 || clusterId === 0x0035 || clusterId === 0x0031;
    }

    #collectNodeNetworkData(nodeId: string, node: GeneralMatterNode): NetworkNodeData | null {
        const networkType = this.#getNetworkType(node.node);
        const wifiDiagnostics = this.#getWiFiDiagnostics(node);
        const threadDiagnostics = this.#getThreadDiagnostics(node);

        // Get vendorId and productId from basicInformation
        const basicInfo = node.node.maybeStateOf(BasicInformationClient);
        const vendorId =
            basicInfo?.vendorId !== undefined ? `0x${basicInfo.vendorId.toString(16).toUpperCase()}` : undefined;
        const productId =
            basicInfo?.productId !== undefined ? `0x${basicInfo.productId.toString(16).toUpperCase()}` : undefined;

        return {
            nodeId,
            name: node.name,
            vendorId,
            productId,
            deviceType: this.#getPrimaryDeviceType(node),
            isConnected: node.isConnected,
            networkType,
            wifi: wifiDiagnostics,
            thread: threadDiagnostics,
        };
    }

    /**
     * Primary application Matter device-type id of a node, for icon selection. Prefers an
     * application device type on any endpoint over utility types (Root/OTA/Power), which are
     * commonly reported alongside the real device type.
     */
    #getPrimaryDeviceType(node: GeneralMatterNode): number | undefined {
        const rootEndpoint = node.node;
        if (rootEndpoint === undefined) {
            return undefined;
        }
        // Infrastructure device types that should never drive the node icon. The Matter
        // DeviceClassification reports Aggregator as a non-utility ("simple") app type, so
        // it lands in appTypes and would otherwise mask the real bridged device behind it.
        const INFRA_DEVICE_TYPES = new Set<number>([
            0x000e, // Aggregator
            0x0013, // Bridged Node
            0x0011, // Power Source
            0x0012, // OTA Requestor
            0x0014, // OTA Provider
            0x0016, // Root Node
            0x0019, // Secondary Network Interface
        ]);
        // Children first so a real device endpoint wins over the root/aggregator endpoint.
        const endpoints = new Array<Endpoint>();
        const collect = (endpoint: Endpoint): void => {
            for (const child of endpoint.parts) {
                collect(child);
            }
            endpoints.push(endpoint);
        };
        try {
            collect(rootEndpoint);
            let fallback: number | undefined;
            for (const endpoint of endpoints) {
                const { appTypes, primaryDeviceType } = identifyDeviceTypes(endpoint);
                const appType = appTypes.find(t => !INFRA_DEVICE_TYPES.has(t.deviceType.id));
                if (appType !== undefined) {
                    return appType.deviceType.id;
                }
                if (fallback === undefined) {
                    fallback = primaryDeviceType?.deviceType.id;
                }
            }
            return fallback;
        } catch {
            return undefined;
        }
    }

    #getNetworkType(node: ClientNode): NetworkType {
        const properties = ClientNodePhysicalProperties(node);
        if (properties.threadActive || properties.supportsThread) {
            return 'thread';
        }
        if (properties.supportsWifi) {
            return 'wifi';
        }
        if (properties.supportsEthernet) {
            return 'ethernet';
        }

        return 'unknown';
    }

    #getWiFiDiagnostics(node: GeneralMatterNode): WiFiDiagnosticsData | undefined {
        if (!node.isConnected) {
            return undefined;
        }

        const wifiState = node.node.maybeStateOf(WiFiNetworkDiagnosticsClient);
        if (wifiState === undefined) {
            return undefined;
        }

        const bssidRaw = wifiState.bssid ?? null;
        let bssid: string | null = null;
        if (bssidRaw) {
            // Convert Uint8Array to base64 string
            bssid = Buffer.from(new Uint8Array(bssidRaw as ArrayBuffer)).toString('base64');
        }

        return {
            bssid,
            rssi: wifiState.rssi ?? null,
            channel: wifiState.channelNumber ?? null,
            securityType: wifiState.securityType ?? null,
            wifiVersion: wifiState.wiFiVersion ?? null,
        };
    }

    #getThreadDiagnostics(node: GeneralMatterNode): ThreadDiagnosticsData | undefined {
        if (!node.isConnected) {
            return undefined;
        }

        try {
            const threadState = node.node.maybeStateOf(ThreadNetworkDiagnosticsClient);
            if (threadState === undefined) {
                return undefined;
            }

            // Get extended address from General Diagnostics cluster
            const extendedAddress = this.#getExtendedAddress(node);

            // Get neighbor table
            const neighborTableRaw = threadState.neighborTable ?? [];

            const neighborTable: ThreadNeighborEntry[] = neighborTableRaw.map(entry => ({
                extAddress: this.#bigIntToBase64(entry.extAddress),
                rloc16: entry.rloc16,
                age: entry.age,
                averageRssi: entry.averageRssi,
                lastRssi: entry.lastRssi,
                lqi: entry.lqi,
                frameErrorRate: entry.frameErrorRate,
                messageErrorRate: entry.messageErrorRate,
                rxOnWhenIdle: entry.rxOnWhenIdle,
                fullThreadDevice: entry.fullThreadDevice,
                fullNetworkData: entry.fullNetworkData,
                isChild: entry.isChild,
            }));

            // Get route table
            const routeTableRaw = threadState.routeTable ?? [];

            const routeTable: ThreadRouteEntry[] = routeTableRaw.map(entry => ({
                extAddress: this.#bigIntToBase64(entry.extAddress),
                rloc16: entry.rloc16,
                routerId: entry.routerId,
                nextHop: entry.nextHop,
                pathCost: entry.pathCost,
                lqiIn: entry.lqiIn,
                lqiOut: entry.lqiOut,
                age: entry.age,
                allocated: entry.allocated,
                linkEstablished: entry.linkEstablished,
            }));

            // Get extended PAN ID
            let extendedPanId: string | null = null;
            const extPanIdRaw = threadState.extendedPanId;
            if (extPanIdRaw !== undefined && extPanIdRaw !== null) {
                extendedPanId = this.#bigIntToBase64(extPanIdRaw);
            }

            // Thread spec version from NetworkCommissioning (only present on Thread interfaces)
            let threadVersion: number | null = null;
            const netCommState = node.node.maybeStateOf(NetworkCommissioningClient);
            if (netCommState !== undefined && 'threadVersion' in netCommState) {
                const v = netCommState.threadVersion;
                threadVersion = typeof v === 'number' ? v : null;
            }

            return {
                channel: threadState.channel ?? null,
                routingRole: threadState.routingRole ?? null,
                extendedPanId,
                rloc16: threadState.rloc16 ?? null,
                extendedAddress,
                threadVersion,
                neighborTable,
                routeTable,
            };
        } catch {
            return undefined;
        }
    }

    #getExtendedAddress(node: GeneralMatterNode): string | null {
        try {
            const diagState = node.node.maybeStateOf(GeneralDiagnosticsClient);
            if (diagState === undefined) {
                return null;
            }

            const networkInterfaces = diagState.networkInterfaces ?? null;

            if (!networkInterfaces?.length) {
                return null;
            }

            // Find Thread interface (type 4) or use first with hardware address
            const threadIface = networkInterfaces.find(i => i.type === 4) || networkInterfaces[0];
            if (!threadIface?.hardwareAddress) {
                return null;
            }

            return Buffer.from(new Uint8Array(threadIface.hardwareAddress as ArrayBuffer)).toString('base64');
        } catch {
            return null;
        }
    }

    /**
     * Convert a bigint (like extended address) to base64 string
     */
    #bigIntToBase64(value: bigint | number): string {
        const bigValue = typeof value === 'number' ? BigInt(value) : value;
        // Convert bigint to 8-byte buffer (big-endian)
        const bytes = new Uint8Array(8);
        let remaining = bigValue;
        for (let i = 7; i >= 0; i--) {
            bytes[i] = Number(remaining & 0xffn);
            remaining >>= 8n;
        }
        return Buffer.from(bytes).toString('base64');
    }

    async stop(): Promise<void> {
        this.#closing = true;
        this.#adapter.log.info(`Stopping Controller...`);
        // A failed start() is reported to its own caller
        await this.#starting?.catch(() => {});

        // An in-flight setUtcTime or topology read on a node that silently went offline is not cancelable and
        // can outlast the adapter's stopTimeout, so shutdown never waits for them longer than this. Adapter
        // timers are unavailable during unload, hence the matter.js one.
        const stopWithin = async (name: string, work: Promise<void>): Promise<void> => {
            const timeout = Time.sleep(`${name}-shutdown`, SHUTDOWN_STEP_BUDGET);
            try {
                await Promise.race([work, timeout]);
            } finally {
                timeout.cancel();
            }
        };

        const steps: ShutdownStep[] = [
            // Nothing may reach nodes that are about to be torn down
            {
                what: 'change observers',
                run: () => {
                    this.#observers.close();
                    this.#unwatchAllPeers();
                },
            },
            // First, so they are written even when the slower steps below do not finish before the process ends.
            // A report or build already running can still set them again; destroying the nodes writes them last.
            {
                what: 'connection states',
                run: () =>
                    runShutdownSteps(
                        [...this.#nodes.values()].map(node => ({
                            what: `connection state of node ${node.logLabel}`,
                            run: () => node.setDisconnected(),
                        })),
                        (what, error) =>
                            this.#adapter.log.warn(`Error writing ${what}: ${inspect(error, { depth: 10 })}`),
                    ),
            },
            {
                what: 'discovery',
                run: async () => {
                    if (this.#discovering) {
                        await this.#discoveryStop();
                    }
                },
            },
            {
                what: 'network graph update timer',
                run: () => {
                    if (this.#networkGraphUpdateTimer) {
                        this.#adapter.clearTimeout(this.#networkGraphUpdateTimer);
                        this.#networkGraphUpdateTimer = undefined;
                    }
                },
            },
            // Diagnostics streams stop before the registry they depend on
            {
                what: 'Thread diagnostics',
                run: async () => {
                    const service = this.#threadDiagnostics;
                    this.#threadDiagnostics = undefined;
                    await service?.stop();
                },
            },
            {
                what: 'border router registry',
                run: async () => {
                    const registry = this.#borderRouterRegistry;
                    this.#borderRouterRegistry = undefined;
                    await registry?.stop();
                },
            },
            {
                what: 'time synchronization',
                run: async () => {
                    const manager = this.#timeSyncManager;
                    this.#timeSyncManager = undefined;
                    if (manager) {
                        await stopWithin('time-sync', manager.stop());
                    }
                },
            },
            {
                what: 'Thread topology poller',
                run: async () => {
                    const poller = this.#threadDetailsPoller;
                    this.#threadDetailsPoller = undefined;
                    if (poller) {
                        await stopWithin('thread-details-poller', poller.stop());
                    }
                },
            },
            // Before the nodes go; a camera whose EndSession misses the budget keeps the session until its own timeout
            {
                what: 'camera sessions',
                run: async () => {
                    const service = this.#cameraService;
                    this.#cameraService = undefined;
                    if (service) {
                        await stopWithin('camera-sessions', service.close());
                    }
                },
            },
            {
                what: 'nodes',
                run: async () => {
                    await runShutdownSteps(
                        [...this.#nodes.values()].map(node => ({
                            what: `node ${node.logLabel}`,
                            run: () => node.destroy(),
                        })),
                        (what, error) =>
                            this.#adapter.log.warn(`Error stopping ${what}: ${inspect(error, { depth: 10 })}`),
                    );
                    this.#nodes.clear();
                },
            },
            {
                what: 'controller node',
                run: async () => {
                    const serverNode = this.#serverNode;
                    this.#serverNode = undefined;
                    this.#otaProvider = undefined;
                    this.#cameraRequestor = undefined;
                    await serverNode?.close();
                },
            },
            // After the node, which closes its BLE connections through it. The gateway may not answer any more.
            {
                what: 'BLE proxy',
                run: () => stopWithin('ble-proxy', this.#closeRemoteBle()),
            },
            {
                what: 'DCL certificate service',
                run: () => this.#closeCertificateService(),
            },
        ];
        await runShutdownSteps(steps, (what, error) =>
            this.#adapter.log.warn(`Error stopping ${what}: ${inspect(error, { depth: 10 })}`),
        );
    }

    /**
     * Removes the node from the controller, telling the device to leave the fabric when it is reachable.
     *
     * The node is removed locally even when the device could not be told, because a node that cannot be
     * removed would stay in the controller for as long as the device stays dead.
     *
     * @returns whether the device confirmed the removal. When it did not, the device may still hold the fabric
     *   and needs a factory reset before it can be paired again.
     */
    async decommissionNode(nodeId: string): Promise<{ deviceNotified: boolean }> {
        const serverNode = this.#serverNode;
        if (!serverNode) {
            throw new Error(`Can not decommission NodeId "${nodeId}" because controller not initialized.`);
        }
        const removedNodeId = NodeId(BigInt(nodeId));
        const removedPeerAddress = this.#peerAddress(removedNodeId);
        const peer = removedPeerAddress === undefined ? undefined : serverNode.peers.get(removedPeerAddress);
        // Before the first await, so no build queued behind this one recreates the node, also when the delete fails
        const watched = peer === undefined ? undefined : this.#watchedPeers.get(peer);
        if (watched !== undefined) {
            this.#retire(watched);
        }
        // Shares nodeToIoBrokerStructure's lock so a concurrent rebuild can't race the delete below.
        const slot = await this.#getNodeLock(nodeId).obtainSlot();
        let deviceNotified = false;
        try {
            try {
                if (peer === undefined) {
                    this.#adapter.log.warn(
                        `Node "${this.#nodeIdLogLabel(nodeId)}" is unknown to the controller; removing it locally only. It may still hold our fabric.`,
                    );
                } else {
                    // Decommissioning talks to the device; a peer we cannot reach is only dropped locally.
                    if (peer.lifecycle.isConnected) {
                        try {
                            await peer.decommission();
                        } catch (error) {
                            this.#adapter.log.warn(
                                `Decommissioning node "${this.#nodeIdLogLabel(nodeId)}" failed, removing it locally only. It may still hold our fabric: ${inspect(error, { depth: 10 })}`,
                            );
                        }
                        // The device has left the fabric once the peer is no longer commissioned, even when
                        // the local removal after that failed
                        deviceNotified = !peer.lifecycle.isCommissioned;
                    }
                    if (!peer.lifecycle.isGone) {
                        await peer.delete();
                    }
                }
            } finally {
                // Runs also when the delete failed, so the timers and ioBroker objects do not outlive the node
                this.#unregisterNodeFromTimeSync(removedNodeId);
                this.#unregisterNodeFromThreadPolling(removedNodeId);
                this.#cameraService?.nodeRemoved(removedNodeId);
                await this.#nodes.get(nodeId)?.destroy();
                this.#nodes.delete(nodeId);
            }
        } finally {
            slot.close();
        }
        this.#pruneNodeLock(nodeId);
        this.#updateCallback();
        return { deviceNotified };
    }

    async queryUpdates(): Promise<
        {
            peerAddress: PeerAddress;
            info: SoftwareUpdateInfo;
        }[]
    > {
        if (!this.otaProvider) {
            this.#adapter.log.warn('No OTA provider available, cannot query for updates');
            return [];
        }
        // Query OTA provider for updates using dynamic behavior access
        const updatesAvailable = await this.otaProvider.act(agent =>
            agent.get(SoftwareUpdateManager).queryUpdates({
                includeStoredUpdates: true,
            }),
        );
        this.#adapter.log.info(`OTA updates available for ${updatesAvailable.length} nodes`);
        return updatesAvailable;
    }
}

export default Controller;
