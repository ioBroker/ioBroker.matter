import {
    AttributeId,
    asJson,
    ClusterBehavior,
    ClusterId,
    EventId,
    type ChangeNotificationService,
    type EndpointNumber,
    camelize,
    serialize,
    type CommandId,
    type Endpoint,
    type NodeId,
    type SoftwareUpdateInfo,
    Diagnostic,
    SoftwareUpdateManager,
    ObserverGroup,
    Semaphore,
    ServerAddress,
    Observable,
    deepCopy,
    CommissioningClient,
    ClientNodePhysicalProperties,
    NetworkClient,
    NodeConnectionState,
    Seconds,
    type ClientNode,
} from '@matter/main';
import type { MatterModel } from '@matter/main/model';
import type { ThreadNetworkDiagnostics } from '@matter/main/clusters';
import { OtaSoftwareUpdateRequestor } from '@matter/main/clusters';
import {
    BasicInformationClient,
    BridgedDeviceBasicInformationClient,
    GeneralDiagnosticsClient,
    WiFiNetworkDiagnosticsClient,
    ThreadNetworkDiagnosticsClient,
    OperationalCredentialsClient,
    OtaSoftwareUpdateRequestorClient,
} from '@matter/main/behaviors';
import { PeerAddress, type DecodedEventData } from '@matter/main/protocol';
import { ClusterLookup, SpecificationVersion } from '@matter/main/types';
import { AttributeModel, Matter, Metatype } from '@matter/main/model';
import { keepsHexAttributeStateId } from './customClusterIds';
import {
    AggregatorEndpointDefinition,
    BridgedNodeEndpointDefinition,
    type OtaProviderEndpoint,
} from '@matter/main/endpoints';
import type { MatterControllerConfig } from '../ioBrokerTypes';
import { SubscribeManager } from '../lib';
import type { SubscribeCallback } from '../lib/SubscribeManager';
import { TeardownRegistry } from '../lib/TeardownRegistry';
import {
    bytesToIpV4,
    bytesToIpV6,
    bytesToMac,
    commandHasFields,
    decamelize,
    toHex,
    toUpperCaseHex,
} from '../lib/utils';
import type { MatterAdapter } from '../main';
import type { GenericDeviceToIoBroker } from './to-iobroker/GenericDeviceToIoBroker';
import ioBrokerDeviceFabric, { childEndpointsAreOwnDevices, identifyDeviceTypes } from './to-iobroker/ioBrokerFactory';
import { type StructuredJsonFormData, TranslatableText } from '../lib/JsonConfigUtils';
import type { DeviceStatus, ConfigConnectionType } from '@iobroker/dm-utils';
import { VendorIds } from '../lib/vendorIDs';
import { NodeIcdManager } from './NodeIcdManager';
import { isConnectedForIoBroker } from './nodeConnection';
import { formatPeerLogLabel } from './nodeLogLabel';
import { describeRawStateInput, is64BitInteger, isSafeInteger, rawStateToMatterValue } from './rawStateValue';

export type PairedNodeConfig = {
    nodeId: NodeId;
    exposeMatterApplicationClusterData: boolean;
    exposeMatterSystemClusterData: boolean;
};

const SystemClusters = new Set<ClusterId>([
    ClusterId(0x0004), // Groups
    ClusterId(0x0005), // Scenes
    ClusterId(0x001d), // Descriptor
    ClusterId(0x001e), // Binding
    ClusterId(0x001f), // Access Control
    ClusterId(0x002b), // Localization Configuration
    ClusterId(0x002c), // Time Format Localization
    ClusterId(0x002d), // Unit Localization
    ClusterId(0x002e), // Power Source Configuration
    ClusterId(0x0030), // General Commissioning
    ClusterId(0x0031), // Network Commissioning
    ClusterId(0x0032), // Diagnostic Logs
    ClusterId(0x0033), // General Diagnostics
    ClusterId(0x0034), // Software Diagnostics
    ClusterId(0x0035), // Thread Network Diagnostics
    ClusterId(0x0036), // Wi-Fi Network Diagnostics
    ClusterId(0x0037), // Ethernet Network Diagnostics
    ClusterId(0x0038), // Time Synchronization
    ClusterId(0x0039), // Bridged Device Basic Information
    ClusterId(0x0040), // Fixed Label
    ClusterId(0x0041), // User Label
    ClusterId(0x003c), // Administrator Commissioning
    ClusterId(0x003e), // Node Operational Credentials
    ClusterId(0x003f), // Group Key Management
    ClusterId(0x0046), // ICD Management
    ClusterId(0x0062), // Scenes Management
]);

export type GenericNodeConfiguration = {
    subscriptionMaxIntervalS?: number;
};

export type NodeDetails = {
    manufacturer?: string;
    model?: string;
    color?: string;
    backgroundColor?: string;
};

/** Per notification kind: the decoded report field for the timestamp as sent, and for the absolute time. */
const EVENT_TIMESTAMP_FIELDS = {
    epoch: { sent: 'epochTimestamp', absolute: 'epochTimestamp' },
    system: { sent: 'systemTimestamp', absolute: 'systemTimestamp' },
    'epoch-delta': { sent: 'deltaEpochTimestamp', absolute: 'epochTimestamp' },
    'system-delta': { sent: 'deltaSystemTimestamp', absolute: 'systemTimestamp' },
} as const;

/**
 * An event occurrence in the shape of a decoded event report.
 *
 * The notification carries the event's data fields on their own, while the device mappings and the raw
 * `events.<name>` state carry the report entry around them. A delta timestamp is reported as the absolute time when
 * matter.js could resolve it, otherwise as the delta the peer sent.
 */
export function decodedEventOf(change: ChangeNotificationService.OccurrenceProperties): DecodedEventData<unknown> {
    const fields = EVENT_TIMESTAMP_FIELDS[change.timestampKind];
    const timestamp =
        change.resolvedTimestamp === undefined
            ? { [fields.sent]: change.timestamp }
            : { [fields.absolute]: change.resolvedTimestamp };
    return {
        eventNumber: change.number,
        priority: change.priority,
        ...timestamp,
        // An event that carries no fields at all has no payload, and it still occurred
        data: change.payload ?? {},
    };
}

/** The address the peer is reachable on, in the `host:port` form the ioBroker state carries. */
export function operationalAddressOf(peer: ClientNode): string | undefined {
    const [address] = peer.state.commissioning?.addresses ?? [];
    if (address === undefined) {
        return undefined;
    }
    // matter.js knows udp, tcp, ble and ip schemes, so the prefix is not of one fixed length
    const url = ServerAddress.urlFor(address);
    const scheme = url.indexOf('://');
    return scheme === -1 ? url : url.substring(scheme + 3);
}

/**
 * The numeric id of a changed attribute.
 *
 * A peer carries attributes the global Matter model has no entry for - vendor specific ones, and anything
 * matter.js could not recognize, which it names `attr$<hex>`. Both are in the schema matter.js built for
 * that peer's behavior, so that decides before the global model does.
 */
export function resolveAttributeId(
    behavior: ClusterBehavior.Type,
    attributeName: string,
    matter?: MatterModel,
): number | undefined {
    return (
        behavior.schema?.attributes(attributeName)?.id ??
        ClusterLookup.attributeId(behavior.cluster.id, attributeName, matter)
    );
}

export class GeneralMatterNode {
    readonly nodeId: string;
    /**
     * The node id for log lines, with the peer address as matter.js prints it, see {@link formatPeerLogLabel}. Taken at
     * construction, so logging never reads the state of a peer that is being destroyed.
     */
    readonly logLabel: string;
    readonly nodeBaseId: string;
    readonly connectionStateId: string;
    readonly connectionStatusId: string;
    readonly connectedAddressStateId: string;
    readonly updateAvailableStateId: string;
    readonly icdModeStateId: string;
    exposeMatterApplicationClusterData: boolean;
    exposeMatterSystemClusterData: boolean;
    #endpointMap = new Map<number, { baseId: string; endpoint: Endpoint }>();
    #deviceMap = new Map<number, GenericDeviceToIoBroker>();
    #attributeTypeMap = new Map<string, ioBroker.CommonType>();
    #attributeLeafIdMap = new Map<string, string>();
    #eventMap = new Set<string>();
    #subscriptions = new Map<string, SubscribeCallback>();
    #name?: string;
    #details: NodeDetails = {};
    #connectedAddress?: string;
    #hasAggregatorEndpoint = false;
    #enabled = true;
    #subscriptionMaxIntervalS?: number;
    /**
     * Raised by everything that retires the current structure, so a build that is still running between its
     * awaits notices it is building for a node state that no longer exists.
     */
    #generation = 0;
    /** One build of this node at a time: they clear each other's structure and write the same objects. */
    readonly #buildLock = new Semaphore('general-matter-node-build');
    /** Set by destroy() before it waits for the build lock, so a build queued behind it never starts. */
    #destroyed = false;
    #softwareUpdateAvailable?: SoftwareUpdateInfo;
    #softwareUpdateInProgress = false;
    #currentUpdateState?: OtaSoftwareUpdateRequestor.UpdateState;
    #updateObservers?: ObserverGroup;
    #icd?: NodeIcdManager;
    /** Undoes what this node generation attached to the ClientNode, which outlives it. */
    #teardown: TeardownRegistry;
    // Outlives #icd across #clear()/#createIcdManager() cycles (e.g. applyConfiguration()'s
    // clear-and-rebuild), so a subscriber only needs to attach once per GeneralMatterNode rather than
    // once per NodeIcdManager instance.
    readonly #icdChanged = Observable<[]>();

    get icd(): NodeIcdManager | undefined {
        return this.#icd;
    }

    get icdChanged(): Observable<[]> {
        return this.#icdChanged;
    }

    /**
     * Retries ICD detection if it has not succeeded yet. `initialize()` and `handleStateChange()` can
     * both run before the peer's root endpoint structure is populated, in which case `#icd` stays
     * undefined even for a genuinely ICD-capable node; callers that need an up-to-date answer (e.g.
     * `ControllerNode`'s registration paths) call this again on every registration attempt rather than
     * relying on a single earlier attempt having succeeded.
     */
    ensureIcdManager(): void {
        this.#createIcdManager();
    }

    constructor(
        protected readonly adapter: MatterAdapter,
        readonly node: ClientNode,
        controllerConfig: MatterControllerConfig,
        /**
         * Whether the peer's subscription applied a first report since the controller started watching it. Read on
         * every connection state write, so it answers for the peer, not for this instance, which a rebuild replaces.
         */
        private readonly firstReportApplied: () => boolean,
        private readonly otaProvider?: Endpoint<OtaProviderEndpoint>,
    ) {
        this.nodeId = node.state.commissioning.peerAddress?.nodeId.toString() ?? node.id;
        const peerAddress = node.state.commissioning.peerAddress;
        this.logLabel = peerAddress === undefined ? this.nodeId : formatPeerLogLabel(peerAddress);
        this.nodeBaseId = `controller.${this.nodeId}`;
        this.connectionStateId = `${this.nodeBaseId}.info.connection`;
        this.connectionStatusId = `${this.nodeBaseId}.info.status`;
        this.connectedAddressStateId = `${this.nodeBaseId}.info.connectedAddress`;
        this.updateAvailableStateId = `${this.nodeBaseId}.info.updateAvailable`;
        this.icdModeStateId = `${this.nodeBaseId}.info.icdMode`;
        this.exposeMatterApplicationClusterData = controllerConfig.defaultExposeMatterApplicationClusterData ?? false;
        this.exposeMatterSystemClusterData = controllerConfig.defaultExposeMatterSystemClusterData ?? false;
        this.#teardown = this.#newTeardownRegistry();
    }

    #newTeardownRegistry(): TeardownRegistry {
        return new TeardownRegistry(error =>
            this.adapter.log.warn(`Node ${this.logLabel}: Error while tearing down: ${error.message}`),
        );
    }

    async #clear(options?: { keepConnectionState?: boolean }): Promise<void> {
        this.#generation++;
        // Clear out all things from before
        // #clear() is a re-init point, not only a teardown point, so the next generation needs a fresh registry.
        const previousTeardown = this.#teardown;
        this.#teardown = this.#newTeardownRegistry();
        await previousTeardown.close();

        this.#icd?.close();
        this.#icd = undefined;

        for (const [id, handler] of this.#subscriptions) {
            await SubscribeManager.unsubscribe(`${this.adapter.namespace}.${id}`, handler);
        }
        this.#subscriptions.clear();

        for (const device of this.#deviceMap.values()) {
            // One endpoint that fails to tear down must not leave the rest of the node half destroyed
            try {
                await device.destroy(options);
            } catch (error) {
                this.adapter.log.warn(`Node ${this.logLabel}: Error destroying device: ${error}`);
            }
        }
        this.#deviceMap.clear();

        this.#endpointMap.clear();
        this.#attributeTypeMap.clear();
        this.#attributeLeafIdMap.clear();
        this.#eventMap.clear();
    }

    get devices(): Map<number, GenericDeviceToIoBroker> {
        return this.#deviceMap;
    }

    get hasAggregatorEndpoint(): boolean {
        return this.#hasAggregatorEndpoint;
    }

    async initialize(nodeDetails?: { operationalAddress?: string }): Promise<void> {
        // #clear() retires whatever is building, so a run waiting here leaves the structure it finds alone
        this.#generation++;
        const slot = await this.#buildLock.obtainSlot();
        try {
            if (this.#destroyed) {
                return;
            }
            await this.#initialize(nodeDetails);
        } finally {
            slot.close();
        }
    }

    async #initialize(nodeDetails?: { operationalAddress?: string }): Promise<void> {
        await this.#clear({ keepConnectionState: true });
        const generation = this.#generation;

        const existingObject = await this.adapter.getObjectAsync(this.nodeBaseId);
        if (existingObject?.native?.enabled !== undefined) {
            this.#enabled = existingObject.native.enabled;
        }
        // Before the seeding gate: a peer matter.js has as disabled never connects and so never seeds, and
        // `setEnabled` would not reach it either because the flag it compares already says enabled.
        await this.#applyEnabledToNode(this.#enabled);

        if (!this.node.lifecycle.isSeeded) {
            // An offline peer never becomes seeded, so this must be observed rather than awaited.
            this.adapter.log.warn(
                `Node "${this.logLabel}" has not yet been initialized! Waiting for initial connection.`,
            );
            const observers = new ObserverGroup();
            observers.on(this.node.lifecycle.seeded, () => {
                this.adapter.log.info(`Node "${this.logLabel}" has been delayed connected. Initialize now!`);
                this.initialize(nodeDetails).catch(error =>
                    this.adapter.log.info(`Error while initializing node: ${error}`),
                );
            });
            // The lifecycle belongs to the ClientNode, which outlives every GeneralMatterNode built for it;
            // without this a node replaced before it ever connected stays reachable through the observer.
            this.#teardown.add(() => observers.close());
            return;
        }

        const rootEndpoint = this.node;

        if (existingObject) {
            if (existingObject.native?.exposeMatterApplicationClusterData !== undefined) {
                this.exposeMatterApplicationClusterData = existingObject.native.exposeMatterApplicationClusterData;
            }
            if (existingObject.native?.exposeMatterSystemClusterData !== undefined) {
                this.exposeMatterSystemClusterData = existingObject.native.exposeMatterSystemClusterData;
            }
            this.#storeSubscriptionInterval(existingObject.native?.subscriptionMaxIntervalS);
        }
        // Runs for every node, so the interval floor applies whether or not a ceiling is configured.
        await this.#applySubscriptionInterval();
        // create device
        const deviceObj: ioBroker.Object = {
            _id: this.nodeBaseId,
            type: 'folder',
            common: {
                name: this.nodeId,
                statusStates: {
                    onlineId: `${this.adapter.namespace}.${this.connectionStateId}`,
                },
            },
            native: {
                nodeId: this.nodeId,
                // Only as defaults: the values were read from the object above, and writing them back would undo
                // a change the user made to the object while this build was running
                ...(existingObject?.native?.exposeMatterApplicationClusterData === undefined
                    ? { exposeMatterApplicationClusterData: this.exposeMatterApplicationClusterData }
                    : {}),
                ...(existingObject?.native?.exposeMatterSystemClusterData === undefined
                    ? { exposeMatterSystemClusterData: this.exposeMatterSystemClusterData }
                    : {}),
            },
        };

        const info = rootEndpoint.maybeStateOf(BasicInformationClient);
        if (info !== undefined) {
            this.#details = {
                manufacturer: info.vendorName,
                model: info.productName,
            };

            if (existingObject && existingObject.common.name) {
                deviceObj.common.name = existingObject.common.name;
            } else {
                deviceObj.common.name = info.productName ?? 'Unknown';
            }
            deviceObj.native.vendorId = toUpperCaseHex(info.vendorId ?? 0);
            deviceObj.native.vendorName = this.#details.manufacturer;
            deviceObj.native.productId = this.#details.model;
            deviceObj.native.nodeLabel = info.nodeLabel;
            deviceObj.native.productLabel = info.productLabel;
            deviceObj.native.serialNumber = info.serialNumber;
        }
        this.#name = (deviceObj.common.name || this.nodeId) as string;

        await this.adapter.extendObjectAsync(deviceObj._id, deviceObj);

        await this.adapter.setObjectNotExists(`${this.nodeBaseId}.info`, {
            type: 'channel',
            common: {
                name: 'Node connection info',
            },
            native: {},
        });

        await this.adapter.setObjectNotExists(this.connectionStateId, {
            type: 'state',
            common: {
                name: 'Connected',
                role: 'indicator.connected',
                type: 'boolean',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExists(this.connectionStatusId, {
            type: 'state',
            common: {
                name: 'Connection status',
                role: 'state',
                type: 'number',
                states: {
                    [NodeConnectionState.Connected]: 'connected',
                    [NodeConnectionState.Disconnected]: 'disconnected',
                    [NodeConnectionState.Reconnecting]: 'reconnecting',
                    [NodeConnectionState.WaitingForDeviceDiscovery]: 'waitingForDeviceDiscovery',
                },
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExists(this.icdModeStateId, {
            type: 'state',
            common: {
                name: 'ICD mode',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
                states: {
                    '': 'Not applicable',
                    sit: 'Standard',
                    lit: 'Battery Saver',
                    litOffline: 'Battery Saver (offline)',
                    pending: 'Changing',
                },
            },
            native: {},
        });

        await this.adapter.setObjectNotExists(this.connectedAddressStateId, {
            type: 'state',
            common: {
                name: 'Connected Address',
                role: 'info.ip',
                type: 'string',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExists(this.updateAvailableStateId, {
            type: 'state',
            common: {
                name: 'Update Available',
                role: 'json',
                type: 'string',
                read: true,
                write: false,
            },
            native: {},
        });

        if (generation !== this.#generation) {
            return;
        }

        const { connectionState } = this.node.lifecycle;
        await this.adapter.setState(
            this.connectionStateId,
            isConnectedForIoBroker(connectionState, this.firstReportApplied()),
            true,
        );
        await this.adapter.setState(this.connectionStatusId, connectionState, true);

        this.#createIcdManager();
        if (this.#icd === undefined) {
            // Not ICD-capable (or not yet known to be): still record the "not applicable" mode explicitly.
            this.#publishIcdMode();
        }

        // A restored peer is connected before this runs and its state change does not replay, so the caller
        // does not always have an address to hand over.
        this.#connectedAddress = nodeDetails?.operationalAddress ?? operationalAddressOf(this.node);
        await this.adapter.setState(this.connectedAddressStateId, this.#connectedAddress ?? null, true);

        // Restore update info from persisted state if available
        await this.#restoreUpdateInfoFromState();

        if (generation !== this.#generation) {
            return;
        }

        await this.#processRootEndpointStructure(rootEndpoint, {
            endpointBaseName: deviceObj.native.nodeLabel || deviceObj.common.name,
        });
        await this.#markVanishedDevicesOffline(generation);
    }

    /**
     * Sets the connection state of every device below this node that the build did not create again to offline.
     * A rebuild keeps the connection states of the devices it replaces, so the state of a device whose endpoint
     * went away would otherwise stay online.
     */
    async #markVanishedDevicesOffline(generation: number): Promise<void> {
        const namespace = `${this.adapter.namespace}.`;
        const withNamespace = (id: string): string => (id.startsWith(namespace) ? id : `${namespace}${id}`);
        const kept = new Set([...this.#deviceMap.values()].map(device => withNamespace(device.connectionStateId)));
        kept.add(withNamespace(this.connectionStateId));
        const prefix = withNamespace(`${this.nodeBaseId}.`);
        const { rows } = await this.adapter.getObjectViewAsync('system', 'state', {
            startkey: prefix,
            endkey: `${prefix}\u9999`,
        });
        for (const { id } of rows) {
            if (generation !== this.#generation) {
                return;
            }
            if (!id.endsWith('.info.connection') || kept.has(id)) {
                continue;
            }
            if ((await this.adapter.getStateAsync(id))?.val === true) {
                await this.adapter.setState(id, false, true);
            }
        }
    }

    /** The peer's address on our fabric. A commissioned node always carries one. */
    get peerAddress(): PeerAddress {
        const peerAddress = this.node.state.commissioning.peerAddress;
        if (peerAddress === undefined) {
            throw new Error(`Node "${this.nodeId}" is not commissioned`);
        }
        return peerAddress;
    }

    /**
     * The interval the device actually granted, which can exceed the one we asked for. matter.js negotiates it
     * on the sustained subscription and does not surface it publicly.
     */
    get #negotiatedSubscriptionIntervalS(): number | undefined {
        return this.node.behaviors.internalsOf(NetworkClient).activeSubscription?.maxInterval;
    }

    /**
     * Whether the peer is Connected right now, with a live subscription over an open session. Reads, commands and
     * software updates are only tried then. The `info.connection` state also counts a node that is reconnecting,
     * see {@link isConnectedForIoBroker}.
     */
    get isConnected(): boolean {
        return this.node.lifecycle.isConnected;
    }

    get isEnabled(): boolean {
        return this.#enabled;
    }

    async setEnabled(enabled: boolean): Promise<void> {
        if (enabled === this.#enabled) {
            return;
        }
        try {
            await this.#applyEnabledToNode(enabled);
            await this.adapter.extendObjectAsync(this.nodeBaseId, {
                native: {
                    enabled,
                },
            });
        } catch (error) {
            this.adapter.log.error(`Error while ${enabled ? 'enabling' : 'disabling'} node: ${error}`);
            return;
        }
        this.#enabled = enabled;
    }

    /**
     * matter.js persists the disabled flag itself and skips disabled peers when the controller comes online,
     * so the two stores can disagree — after a restore of the ioBroker objects, for instance. Ours is the one
     * the user edits, so it wins.
     */
    async #applyEnabledToNode(enabled: boolean): Promise<void> {
        const shouldBeDisabled = !enabled;
        if (this.node.state.network.isDisabled === shouldBeDisabled) {
            return;
        }
        this.adapter.log.info(`Node "${this.logLabel}" is ${enabled ? 'enabled' : 'disabled'}, applying to the peer`);
        await (enabled ? this.node.enable() : this.node.disable());
    }

    get name(): string {
        return this.#name || this.nodeId;
    }

    get details(): NodeDetails {
        return this.#details;
    }

    /** Get the software update availability message if an update is available */
    get softwareUpdateAvailable(): SoftwareUpdateInfo | undefined {
        return this.#softwareUpdateAvailable;
    }

    /**
     * Set the software update availability and persist to state.
     *
     * @param info The update info or undefined to clear
     */
    setSoftwareUpdateAvailable(info: SoftwareUpdateInfo | undefined): void {
        this.#softwareUpdateAvailable = info;
        // Persist to state (fire and forget)
        this.adapter
            .setState(this.updateAvailableStateId, info !== undefined ? JSON.stringify(info) : null, true)
            .catch(error => {
                this.adapter.log.warn(`Failed to persist update available state: ${error}`);
            });
    }

    /**
     * Clear the software update availability and persist to state.
     * This should be called when an update is completed or no longer available.
     */
    async clearSoftwareUpdateAvailable(): Promise<void> {
        this.#softwareUpdateAvailable = undefined;
        await this.adapter.setState(this.updateAvailableStateId, null, true);
    }

    /** Check if a software update is currently in progress */
    get softwareUpdateInProgress(): boolean {
        return this.#softwareUpdateInProgress;
    }

    /**
     * Start a software update for this node.
     * Shows progress via sendToGui with cancel support during Querying/Downloading states.
     */
    async startSoftwareUpdate(): Promise<void> {
        const updateInfo = this.#softwareUpdateAvailable;
        if (!updateInfo) {
            throw new Error('No software update available');
        }

        const otaProvider = this.otaProvider;
        if (!otaProvider) {
            throw new Error('OTA provider not available');
        }

        if (this.#softwareUpdateInProgress) {
            throw new Error('Software update already in progress');
        }

        const basicInfo = this.node.maybeStateOf(BasicInformationClient);
        if (!basicInfo) {
            throw new Error('Node basic information not available');
        }

        // Availability can come from a persisted state that outlived the peer's actual cluster set, and
        // eventsOf() throws for a behavior the peer does not expose. Checked before the progress dialog
        // opens, so a mismatch cannot leave that dialog stranded.
        if (!this.node.behaviors.has(OtaSoftwareUpdateRequestorClient)) {
            throw new Error('Node does not support over-the-air software updates');
        }

        // The in-memory flag is lost with a restart or rebuild, the device keeps its own state
        if (!this.isConnected) {
            throw new Error('Node is not connected. Retry when it is online');
        }
        const deviceUpdateState = this.node.maybeStateOf(OtaSoftwareUpdateRequestorClient)?.updateState;
        if (
            deviceUpdateState !== undefined &&
            deviceUpdateState !== OtaSoftwareUpdateRequestor.UpdateState.Idle &&
            deviceUpdateState !== OtaSoftwareUpdateRequestor.UpdateState.Unknown
        ) {
            throw new Error(
                `Node is already updating (state: ${OtaSoftwareUpdateRequestor.UpdateState[deviceUpdateState]})`,
            );
        }

        this.#softwareUpdateInProgress = true;
        this.adapter.log.info(
            `Starting software update for node ${this.logLabel} to version ${updateInfo.softwareVersionString} (${updateInfo.softwareVersion}), source: ${updateInfo.source}`,
        );

        // Show the initial progress dialog with cancel support
        await this.adapter.sendToGui({
            command: 'progress',
            progress: {
                title: this.adapter.getText('Software Update'),
                text: this.adapter.getText('Querying for update...'),
                subText: this.adapter.getText(
                    'Updates can take several minutes and may appear stuck. Please be patient.',
                ),
                indeterminate: true,
                cancelable: true,
                cancelNodeId: this.nodeId,
            },
        });

        // Get the OTA events from the ClientNode
        const otaEvents = this.node.eventsOf(OtaSoftwareUpdateRequestorClient);

        // Set up observers for OTA progress events
        this.#updateObservers = new ObserverGroup();

        // Listen for stateTransition events
        this.#updateObservers.on(otaEvents.stateTransition, async (payload, _context) => {
            const { newState, previousState, targetSoftwareVersion } = payload;
            this.adapter.log.debug(
                `OTA state transition for node ${this.logLabel}: ${OtaSoftwareUpdateRequestor.UpdateState[newState]} (target: ${targetSoftwareVersion})`,
            );
            await this.updateSoftwareUpdateProgress(newState, previousState);
        });

        // Listen for updateStateProgress attribute changes. Kept inside the observer group so
        // #cleanupUpdateObservers() still removes it.
        const progressChanged = otaEvents.updateStateProgress$Changed;
        if (progressChanged !== undefined) {
            this.#updateObservers.on(progressChanged, async (value, _oldValue, _context) => {
                if (value !== null) {
                    await this.updateSoftwareUpdateProgress(undefined, undefined, value);
                }
            });
        }

        try {
            // Trigger the update via the OTA provider
            await otaProvider.act(agent => {
                return agent.get(SoftwareUpdateManager).forceUpdate(this.peerAddress, {
                    vendorId: basicInfo.vendorId,
                    productId: basicInfo.productId,
                    targetSoftwareVersion: updateInfo.softwareVersion,
                });
            });

            // The progress updates will now come from the OTA Update Requestor cluster events
            // via the observers we set up above. When the update completes, the updateDone event
            // from the SoftwareUpdateManager will call onSoftwareUpdateComplete() which cleans up.
        } catch (error) {
            this.#cleanupUpdateObservers();
            this.#softwareUpdateInProgress = false;
            // Close the progress dialog on error
            await this.adapter.sendToGui({
                command: 'progress',
                progress: { close: true },
            });
            throw error;
        }
    }

    /**
     * Clean up the update observers.
     */
    #cleanupUpdateObservers(): void {
        if (this.#updateObservers) {
            this.#updateObservers.close();
            this.#updateObservers = undefined;
        }
        this.#currentUpdateState = undefined;
    }

    /**
     * Restore update info from persisted state.
     * This is called during initialization and when the node connects.
     * It compares the persisted update version with the current software version
     * and clears the state if the update has been applied.
     */
    async #restoreUpdateInfoFromState(): Promise<void> {
        try {
            const state = await this.adapter.getStateAsync(this.updateAvailableStateId);
            if (!state?.val || state.val === 'null') {
                return;
            }

            const persistedInfo = JSON.parse(state.val as string) as SoftwareUpdateInfo;
            const currentSoftwareVersion = this.node.maybeStateOf(BasicInformationClient)?.softwareVersion;

            if (currentSoftwareVersion !== undefined && currentSoftwareVersion >= persistedInfo.softwareVersion) {
                // Update has been applied (or a newer version is installed), clear the state
                this.adapter.log.debug(
                    `Node ${this.logLabel}: Current version ${currentSoftwareVersion} >= persisted update version ${persistedInfo.softwareVersion}, clearing update state`,
                );
                await this.clearSoftwareUpdateAvailable();
            } else if (this.#softwareUpdateAvailable === undefined) {
                // Restore the update info if we don't have any in memory
                this.adapter.log.info(
                    `Node ${this.logLabel}: Restoring update info from state (version ${persistedInfo.softwareVersion})`,
                );
                this.#softwareUpdateAvailable = persistedInfo;
            }
        } catch (error) {
            this.adapter.log.warn(`Failed to restore update info from state for node ${this.logLabel}: ${error}`);
        }
    }

    #createIcdManager(): void {
        if (this.#icd !== undefined || this.#destroyed) {
            return;
        }
        let icd: NodeIcdManager;
        try {
            icd = new NodeIcdManager(this.node);
        } catch (error) {
            // Battery Saver Mode is an optional extra; a node must still come up without it.
            this.adapter.log.warn(`Could not set up ICD handling for node "${this.logLabel}": ${error}`);
            return;
        }
        if (!icd.supported) {
            icd.close();
            return;
        }
        this.#icd = icd;
        icd.changed.on(() => {
            this.#publishIcdMode();
            this.#icdChanged.emit();
        });
        this.#publishIcdMode();
    }

    #publishIcdMode(): void {
        const mode = this.#icd?.mode ?? '';
        this.adapter.setState(this.icdModeStateId, mode, true).catch(() => {});
        this.adapter.refreshControllerDevices();
    }

    /**
     * Cancel an ongoing software update.
     */
    async cancelSoftwareUpdate(): Promise<void> {
        const otaProvider = this.otaProvider;
        if (!this.#softwareUpdateInProgress || !otaProvider) {
            return;
        }

        this.adapter.log.info(`Cancelling software update for node ${this.logLabel}`);

        await otaProvider.act(agent => agent.get(SoftwareUpdateManager).removeConsent(this.peerAddress));
        this.#cleanupUpdateObservers();
        this.#softwareUpdateInProgress = false;

        // Close the progress dialog
        await this.adapter.sendToGui({
            command: 'progress',
            progress: { close: true },
        });
    }

    /**
     * Called when the software update fails or is cancelled (from ControllerNode event handler).
     */
    async onSoftwareUpdateFailed(): Promise<void> {
        if (!this.#softwareUpdateInProgress) {
            return;
        }

        this.adapter.log.warn(`Software update failed or was cancelled for node ${this.logLabel}`);
        this.#cleanupUpdateObservers();
        this.#softwareUpdateInProgress = false;

        // Close the progress dialog
        await this.adapter.sendToGui({
            command: 'progress',
            progress: { close: true },
        });

        // Show failure dialog
        await this.adapter.sendToGui({
            command: 'updateFailed',
        });
    }

    /**
     * Called when the software update completes (from ControllerNode event handler).
     */
    async onSoftwareUpdateComplete(completed: boolean): Promise<void> {
        if (!this.#softwareUpdateInProgress) {
            return;
        }

        if (completed) {
            this.adapter.log.info(`Software update successfully completed for node ${this.logLabel}`);
        } else {
            this.adapter.log.info(`Software update ended or cancelled for node ${this.logLabel}`);
        }
        this.#cleanupUpdateObservers();
        this.#softwareUpdateInProgress = false;

        // Close the progress dialog
        await this.adapter.sendToGui({
            command: 'progress',
            progress: { close: true },
        });

        // Show success dialog if update completed successfully
        if (completed) {
            await this.adapter.sendToGui({
                command: 'updateSuccess',
            });
        }
    }

    /**
     * Update the software update progress.
     */
    async updateSoftwareUpdateProgress(
        newState?: OtaSoftwareUpdateRequestor.UpdateState,
        previousState?: OtaSoftwareUpdateRequestor.UpdateState,
        progress?: number,
    ): Promise<void> {
        if (!this.#softwareUpdateInProgress) {
            return;
        }

        const prevState = previousState ?? this.#currentUpdateState ?? OtaSoftwareUpdateRequestor.UpdateState.Idle;
        // Update state if provided, otherwise use the last known state
        if (newState !== undefined) {
            this.#currentUpdateState = newState;
        }
        const currentState = this.#currentUpdateState;

        let text: ioBroker.Translated;
        let indeterminate = true;
        let value: number | undefined;
        // Cancel is only available during Querying and Downloading states
        let cancelable = false;

        switch (currentState) {
            case OtaSoftwareUpdateRequestor.UpdateState.Querying:
            case OtaSoftwareUpdateRequestor.UpdateState.DelayedOnQuery:
                text = this.adapter.getText('Querying for update...');
                cancelable = true;
                break;
            case OtaSoftwareUpdateRequestor.UpdateState.Downloading:
                value = progress ?? 0;
                text = this.adapter.getText('Downloading update... %s%', value);
                indeterminate = false;
                cancelable = true;
                break;
            case OtaSoftwareUpdateRequestor.UpdateState.Applying:
            case OtaSoftwareUpdateRequestor.UpdateState.DelayedOnApply:
                text = this.adapter.getText('Applying update...');
                break;
            case OtaSoftwareUpdateRequestor.UpdateState.RollingBack:
                text = this.adapter.getText('Rolling back update...');
                break;
            case OtaSoftwareUpdateRequestor.UpdateState.Idle:
                // Update complete or canceled, consider finished
                await this.onSoftwareUpdateComplete(prevState === OtaSoftwareUpdateRequestor.UpdateState.Applying);
                return;
            default:
                text = this.adapter.getText('Update state: %s', String(currentState));
        }

        await this.adapter.sendToGui({
            command: 'progress',
            progress: {
                title: this.adapter.getText('Software Update'),
                text,
                subText: this.adapter.getText(
                    'Updates can take several minutes and may appear stuck. Please be patient.',
                ),
                indeterminate,
                value,
                cancelable,
                cancelNodeId: this.nodeId,
            },
        });
    }

    get nodeConfiguration(): { subscriptionMaxIntervalS?: number } {
        return {
            subscriptionMaxIntervalS: this.#subscriptionMaxIntervalS,
        };
    }

    setNodeConfiguration(config: GenericNodeConfiguration): void {
        if (this.#storeSubscriptionInterval(config.subscriptionMaxIntervalS)) {
            this.#applySubscriptionInterval().catch(error =>
                this.adapter.log.warn(`Node "${this.logLabel}": Could not apply the subscription interval: ${error}`),
            );
        }
    }

    /** Validates and keeps the ceiling without applying it, so a caller can apply it exactly once. */
    #storeSubscriptionInterval(subscriptionMaxIntervalS: number | undefined): boolean {
        if (subscriptionMaxIntervalS === undefined || subscriptionMaxIntervalS === 0) {
            return false;
        }
        if (isNaN(subscriptionMaxIntervalS) || subscriptionMaxIntervalS < 30 || subscriptionMaxIntervalS > 2_147_482) {
            this.adapter.log.warn(
                `Invalid polling interval ${subscriptionMaxIntervalS} seconds, use ${this.#subscriptionMaxIntervalS ? `former value of ${Math.round(this.#subscriptionMaxIntervalS)}` : ' default value'}.`,
            );
            return false;
        }
        this.#subscriptionMaxIntervalS = subscriptionMaxIntervalS;
        return true;
    }

    /** The sustained subscription re-establishes itself when this changes, so no reconnect is needed. */
    async #applySubscriptionInterval(): Promise<void> {
        await this.node.set({
            network: {
                defaultSubscription: {
                    minIntervalFloor: Seconds(1),
                    ...(this.#subscriptionMaxIntervalS === undefined
                        ? {}
                        : { maxIntervalCeiling: Seconds(this.#subscriptionMaxIntervalS) }),
                },
            },
        });
    }

    async applyConfiguration(config: PairedNodeConfig, forcedUpdate = false): Promise<void> {
        if (
            !forcedUpdate &&
            config.exposeMatterApplicationClusterData === this.exposeMatterApplicationClusterData &&
            config.exposeMatterSystemClusterData === this.exposeMatterSystemClusterData
        ) {
            return;
        }
        this.exposeMatterApplicationClusterData = config.exposeMatterApplicationClusterData;
        this.exposeMatterSystemClusterData = config.exposeMatterSystemClusterData;

        const rootEndpoint = this.node;
        if (rootEndpoint === undefined) {
            this.adapter.log.warn(`Node "${this.logLabel}" has not yet been initialized! Should not not happen`);
            return;
        }

        // Shares the build lock with initialize(): both clear the structure and then rebuild it, so running
        // them at once leaves the maps and subscriptions of one half inside the other's structure.
        this.#generation++;
        const slot = await this.#buildLock.obtainSlot();
        try {
            if (this.#destroyed) {
                return;
            }
            await this.#clear({ keepConnectionState: true });
            // #clear() closed the ICD manager; recreate it before the structure rebuild (matching
            // initialize()'s order) so a throw below cannot leave the node without one.
            this.#createIcdManager();
            const generation = this.#generation;
            await this.#processRootEndpointStructure(rootEndpoint);
            await this.#markVanishedDevicesOffline(generation);
        } finally {
            slot.close();
        }
    }

    // On Root level we create devices for all endpoints because these are devices
    async #processRootEndpointStructure(
        rootEndpoint: Endpoint,
        options?: {
            endpointBaseName?: string;
        },
    ): Promise<void> {
        // Redetected below, but a node that lost its aggregator must not keep reporting one
        this.#hasAggregatorEndpoint = false;

        const generation = this.#generation;
        await this.#endpointToIoBrokerDevices(generation, rootEndpoint, rootEndpoint, this.nodeBaseId, options);

        for (const childEndpoint of rootEndpoint.parts) {
            if (generation !== this.#generation) {
                // Retired while building, so the rest belongs to whoever cleared it
                return;
            }
            await this.#endpointToIoBrokerDevices(generation, childEndpoint, rootEndpoint, this.nodeBaseId, options);
        }
    }

    async #endpointToIoBrokerDevices(
        generation: number,
        endpoint: Endpoint,
        rootEndpoint: Endpoint,
        baseId: string,
        options?: {
            exposeMatterSystemClusterData?: boolean;
            exposeMatterApplicationClusterData?: boolean;
            connectionStateId?: string;
            endpointBaseName?: string;
        },
    ): Promise<void> {
        if (generation !== this.#generation) {
            // Retired while building, so the rest belongs to whoever cleared it
            return;
        }
        const id = endpoint.number;
        if (id === undefined) {
            this.adapter.log.warn(`Node ${this.logLabel}: Endpoint ${endpoint.id} has no number!`);
            return;
        }

        const deviceTypes = identifyDeviceTypes(endpoint);
        const { appTypes, primaryDeviceType } = deviceTypes;
        if (appTypes.length > 1) {
            this.adapter.log.info(
                `Node ${this.logLabel}: Multiple device types detected: ${appTypes.map(t => t.deviceType.name).join(', ')}`,
            );
        }

        const deviceTypeName = primaryDeviceType?.deviceType.name ?? endpoint.id ?? 'Unknown';

        this.adapter.log.info(
            `Node ${this.logLabel}: Endpoint ${id} to ioBroker Devices ${endpoint.id} / ${deviceTypeName}`,
        );

        const endpointDeviceBaseId = `${baseId}.${deviceTypeName}-${id}`;

        // Only the global setting is relevant for the root endpoint
        if (id === 0 && !this.exposeMatterSystemClusterData) {
            await this.adapter.delObjectAsync(endpointDeviceBaseId, { recursive: true });
            return;
        }

        const existingObject = await this.adapter.getObjectAsync(endpointDeviceBaseId);
        const customExposeMatterSystemClusterData =
            existingObject?.native?.exposeMatterSystemClusterData ?? options?.exposeMatterSystemClusterData;
        let customExposeMatterApplicationClusterData =
            existingObject?.native?.exposeMatterApplicationClusterData ?? options?.exposeMatterApplicationClusterData;
        let connectionStateId = options?.connectionStateId ?? `${this.adapter.namespace}.${this.connectionStateId}`;

        // TODO: Add TagList support
        const bridgedBasicInfo = endpoint.maybeStateOf(BridgedDeviceBasicInformationClient);
        const endpointName = bridgedBasicInfo?.nodeLabel ?? `${deviceTypeName}-${id}`;
        const endpointBaseName =
            primaryDeviceType?.deviceType.id === AggregatorEndpointDefinition.deviceType
                ? options?.endpointBaseName
                : options?.endpointBaseName
                  ? `${options?.endpointBaseName} - ${endpointName ?? '???'}`
                  : (endpointName ?? '???');

        const childrenAreOwnDevices = childEndpointsAreOwnDevices(id, deviceTypes);
        // Read at recursion time: the bridged node below assigns its own connection state first
        const childOptions = (): { connectionStateId: string; endpointBaseName?: string } => ({
            connectionStateId,
            endpointBaseName,
        });

        if (primaryDeviceType === undefined) {
            this.adapter.log.warn(
                `Node ${this.logLabel}: Unknown device type: ${serialize(endpoint.type.name)}. Please report this issue.`,
            );
        } else if (
            primaryDeviceType.deviceType.id === AggregatorEndpointDefinition.deviceType ||
            primaryDeviceType.deviceType.id === BridgedNodeEndpointDefinition.deviceType
        ) {
            // An Aggregator device type has a slightly different structure
            this.#hasAggregatorEndpoint = true;
            this.adapter.log.info(`Node ${this.logLabel}: ${primaryDeviceType.deviceType.name} device type detected`);
            await this.adapter.extendObjectAsync(endpointDeviceBaseId, {
                type: 'folder',
                common: {
                    name: existingObject
                        ? undefined
                        : primaryDeviceType?.deviceType.id === AggregatorEndpointDefinition.deviceType
                          ? options?.endpointBaseName
                              ? `${options?.endpointBaseName} - ${deviceTypeName}-${id}`
                              : `${deviceTypeName}-${id}`
                          : endpointBaseName,
                },
                native: {
                    nodeId: this.nodeId,
                    endpointId: id,
                },
            });

            if (primaryDeviceType.deviceType.id === BridgedNodeEndpointDefinition.deviceType) {
                const ioBrokerDevice = await ioBrokerDeviceFabric(
                    this.node,
                    endpoint,
                    rootEndpoint,
                    this.adapter,
                    endpointDeviceBaseId,
                    connectionStateId,
                    endpointBaseName ?? String(endpoint.type?.name ?? endpoint.number),
                );
                connectionStateId = ioBrokerDevice.connectionStateId;
                this.#deviceMap.set(id, ioBrokerDevice);
            }

            if (childrenAreOwnDevices) {
                for (const childEndpoint of [...endpoint.parts]) {
                    await this.#endpointToIoBrokerDevices(
                        generation,
                        childEndpoint,
                        rootEndpoint,
                        endpointDeviceBaseId,
                        childOptions(),
                    );
                }
            }
        } else {
            await this.adapter.extendObjectAsync(endpointDeviceBaseId, {
                type: 'device',
                common: {
                    name: existingObject ? undefined : endpointBaseName,
                },
                native: {
                    nodeId: this.nodeId,
                    endpointId: id,
                },
            });

            if (id !== 0) {
                // Ignore the root endpoint
                const ioBrokerDevice = await ioBrokerDeviceFabric(
                    this.node,
                    endpoint,
                    rootEndpoint,
                    this.adapter,
                    endpointDeviceBaseId,
                    connectionStateId,
                    endpointBaseName ?? String(endpoint.type?.name ?? endpoint.number),
                );
                connectionStateId = ioBrokerDevice.connectionStateId;
                this.#deviceMap.set(id, ioBrokerDevice);

                if (
                    !ioBrokerDevice.deviceTypeSupported &&
                    customExposeMatterApplicationClusterData === undefined &&
                    !this.exposeMatterApplicationClusterData
                ) {
                    // Without a mapping the raw application clusters are the only access to this endpoint.
                    // Only when the user has not decided yet - an explicit No has to stick.
                    customExposeMatterApplicationClusterData = true;

                    await this.adapter.extendObjectAsync(endpointDeviceBaseId, {
                        native: {
                            exposeMatterApplicationClusterData: true,
                        },
                    });
                }

                if (childrenAreOwnDevices) {
                    for (const childEndpoint of [...endpoint.parts]) {
                        await this.#endpointToIoBrokerDevices(
                            generation,
                            childEndpoint,
                            rootEndpoint,
                            endpointDeviceBaseId,
                            childOptions(),
                        );
                    }
                }
            }
        }

        await this.#processEndpointRawDataStructure(endpoint, endpointDeviceBaseId, {
            exposeMatterSystemClusterData: customExposeMatterSystemClusterData,
            exposeMatterApplicationClusterData: customExposeMatterApplicationClusterData,
        });
    }

    async #processEndpointRawDataStructure(
        endpoint: Endpoint,
        endpointDeviceBaseId: string,
        options?: {
            exposeMatterSystemClusterData?: boolean;
            exposeMatterApplicationClusterData?: boolean;
        },
        path?: number[],
    ): Promise<void> {
        this.adapter.log.info(
            `${''.padStart((path?.length ?? 0) * 2)}Endpoint ${endpoint.number} (${String(endpoint.type?.name ?? endpoint.number)}):`,
        );

        const exposeMatterSystemClusterData =
            options?.exposeMatterSystemClusterData ?? this.exposeMatterSystemClusterData;
        const exposeMatterApplicationClusterData =
            options?.exposeMatterApplicationClusterData ?? this.exposeMatterApplicationClusterData;

        const id = endpoint.number;
        if (id === undefined) {
            this.adapter.log.warn(
                `Node ${this.logLabel}: Endpoint ${String(endpoint.type?.name ?? 'unknown')} has no number!`,
            );
            return;
        }
        const endpointPath = path === undefined ? [id] : [...path, id];

        const endpointDeviceBaseDataId = `${endpointDeviceBaseId}.data`;
        if ((id === 0 && !exposeMatterSystemClusterData) || (id !== 0 && !exposeMatterApplicationClusterData)) {
            await this.adapter.delObjectAsync(endpointDeviceBaseDataId, { recursive: true });
            return;
        }

        await this.adapter.setObjectNotExists(endpointDeviceBaseDataId, {
            type: 'folder',
            common: {
                name: `Raw endpoint ${id} data`,
            },
            native: {},
        });

        await this.initializeEndpointRawDataStates(endpoint, endpointDeviceBaseDataId, options, endpointPath.join('-'));

        if (id === 0) {
            return;
        }

        // Below the endpoint the device walk stopped at, every descendant belongs to that same device.
        const ownsChildren = path !== undefined || !childEndpointsAreOwnDevices(id, identifyDeviceTypes(endpoint));
        if (!ownsChildren) {
            // Each of those children carries its raw data under its own device object, so a copy nested here
            // would never be updated again.
            await this.adapter.delObjectAsync(`${endpointDeviceBaseDataId}.data`, { recursive: true });
            return;
        }

        for (const childEndpoint of endpoint.parts) {
            await this.#processEndpointRawDataStructure(childEndpoint, endpointDeviceBaseDataId, options, endpointPath);
        }
    }

    #getAttributeMapId(endpointId: number, clusterId: number, attributeId: number): string {
        return `${endpointId}.${clusterId}.${attributeId}`;
    }

    #getAttributeStateLeafId(clusterId: number, attributeId: number, attrModel?: AttributeModel): string {
        const cacheId = `${clusterId}.${attributeId}`;
        if (attrModel === undefined) {
            const cached = this.#attributeLeafIdMap.get(cacheId);
            if (cached !== undefined) {
                return cached;
            }
            attrModel = Matter.clusters(clusterId)?.attributes(attributeId);
        }
        const leafId =
            attrModel && !keepsHexAttributeStateId(clusterId, attributeId)
                ? camelize(attrModel.name)
                : toHex(attributeId);
        this.#attributeLeafIdMap.set(cacheId, leafId);
        return leafId;
    }

    #getEventMapId(endpointId: number, clusterId: number, eventId: number): string {
        return `${endpointId}.${clusterId}.${eventId}`;
    }

    #determineIoBrokerDatatype(
        endpointId: number,
        clusterId: number,
        attributeId: number,
        isUnknown: boolean,
        attrModel?: AttributeModel,
    ): { type: ioBroker.CommonType; states?: Record<number, string> } {
        const knownType = this.#attributeTypeMap.get(this.#getAttributeMapId(endpointId, clusterId, attributeId));
        if (knownType !== undefined) {
            return { type: knownType };
        }

        let type: ioBroker.CommonType;
        const states: Record<number, string> = {};
        if (isUnknown) {
            type = 'mixed';
        } else {
            const attributeModel = attrModel ?? Matter.clusters(clusterId)?.attributes(attributeId);
            const effectiveType = attributeModel?.effectiveType;
            const metatype = attributeModel?.effectiveMetatype;
            if (attributeModel === undefined || metatype === undefined) {
                type = 'mixed';
            } else if (metatype === Metatype.integer || metatype === Metatype.float) {
                type = 'number';
            } else if (metatype.startsWith('enum')) {
                type = 'number';
                attributeModel?.members.forEach(member => {
                    if (member.id === undefined || member.name === undefined) {
                        return;
                    }
                    states[member.id] = member.name;
                });
            } else if (effectiveType === 'bool') {
                type = 'boolean';
            } else if (effectiveType === 'string') {
                type = 'string';
            } else {
                type = 'object';
            }
        }
        this.#attributeTypeMap.set(this.#getAttributeMapId(endpointId, clusterId, attributeId), type);
        return { type, states: Object.keys(states).length > 0 ? states : undefined };
    }

    async initializeEndpointRawDataStates(
        endpoint: Endpoint,
        endpointDeviceBaseDataId: string,
        options:
            | {
                  exposeMatterSystemClusterData?: boolean;
                  exposeMatterApplicationClusterData?: boolean;
              }
            | undefined,
        path: string,
    ): Promise<void> {
        if (endpoint.number === undefined) {
            this.adapter.log.warn(
                `Node ${this.logLabel}: Endpoint ${String(endpoint.type?.name ?? 'unknown')} has no number!`,
            );
            return;
        }
        const endpointBaseId = `${endpointDeviceBaseDataId}.${path}`;

        const exposeMatterSystemClusterData =
            options?.exposeMatterSystemClusterData ?? this.exposeMatterSystemClusterData;

        this.#endpointMap.set(endpoint.number, { baseId: endpointBaseId, endpoint });

        await this.adapter.setObjectNotExists(endpointBaseId, {
            type: 'folder',
            common: {
                name: path,
            },
            native: {},
        });

        for (const [behaviorId, BehaviorType] of Object.entries(endpoint.behaviors.supported)) {
            if (!ClusterBehavior.is(BehaviorType)) {
                continue;
            }
            const clusterId = BehaviorType.cluster.id;
            const clusterState = (endpoint.state as any)[behaviorId];
            if (!clusterState) {
                continue;
            }
            // TODO make Configurable
            const clusterBaseId = `${endpointBaseId}.${toHex(clusterId)}`;
            if (!exposeMatterSystemClusterData && SystemClusters.has(clusterId)) {
                await this.adapter.delObjectAsync(clusterBaseId, { recursive: true });
                continue;
            }

            const clusterModel = Matter.clusters(clusterId);
            const clusterName = clusterModel?.name ?? `Cluster_${toHex(clusterId)}`;
            await this.adapter.extendObjectAsync(clusterBaseId, {
                type: 'folder',
                common: {
                    name: clusterName,
                },
                native: {
                    nodeId: this.nodeId,
                    endpointId: endpoint.number,
                    clusterId,
                },
            });

            const featureMap: Record<string, boolean> = clusterState.featureMap ?? {};
            const globalIds = AttributeModel.globalIds;
            const supportedFeatures = Object.entries(featureMap)
                .filter(([, v]) => v === true)
                .map(([k]) => k);
            await this.adapter.setObjectNotExists(`${clusterBaseId}.supportedFeatures`, {
                type: 'state',
                common: {
                    name: 'Supported Features',
                    role: 'state',
                    type: 'string',
                    read: true,
                    write: false,
                },
                native: {},
            });
            await this.adapter.setState(`${clusterBaseId}.supportedFeatures`, supportedFeatures.join(', '), true);

            const attributeList: AttributeId[] = clusterState.attributeList ?? [];
            let addedAttributes = 0;
            for (const attributeId of attributeList) {
                if (globalIds.has(attributeId)) {
                    continue;
                }
                const attrModel = clusterModel?.attributes(attributeId);
                const unknown = !attrModel;
                const attrName = attrModel ? camelize(attrModel.name) : `unknownAttribute_${toHex(attributeId)}`;
                const attributeBaseId = `${clusterBaseId}.attributes.${this.#getAttributeStateLeafId(clusterId, attributeId, attrModel)}`;

                const determined = this.#determineIoBrokerDatatype(
                    endpoint.number,
                    clusterId,
                    attributeId,
                    unknown,
                    attrModel,
                );
                const targetStates = determined.states;
                let targetType = determined.type;
                if (
                    targetType === 'number' &&
                    attrModel !== undefined &&
                    is64BitInteger(attrModel) &&
                    (await this.adapter.getObjectAsync(attributeBaseId))?.common.type === 'mixed'
                ) {
                    targetType = 'mixed';
                    this.#attributeTypeMap.set(
                        this.#getAttributeMapId(endpoint.number, clusterId, attributeId),
                        targetType,
                    );
                }
                const writeModel = attrModel?.effectiveAccess?.writable
                    ? BehaviorType.schema.attributes(attributeId)
                    : undefined;
                await this.adapter.extendObjectAsync(attributeBaseId, {
                    type: 'state',
                    common: {
                        name: attrName,
                        role: 'state',
                        // A report since the type was determined may have made the state mixed
                        type:
                            this.#attributeTypeMap.get(
                                this.#getAttributeMapId(endpoint.number, clusterId, attributeId),
                            ) ?? targetType,
                        read: true,
                        write: writeModel !== undefined,
                        states: targetStates,
                        desc: writeModel && describeRawStateInput(writeModel),
                    },
                    native: {},
                });
                addedAttributes++;

                // An attribute the peer never reported is absent from its state, so what is there is worth
                // publishing whether or not the peer is reachable right now.
                const attributeValue = clusterState[attributeId];
                if (attributeValue !== undefined) {
                    await this.#setAttributeState(
                        attributeBaseId,
                        endpoint.number,
                        clusterId,
                        attributeId,
                        attributeValue,
                    );
                }

                if (writeModel !== undefined) {
                    const handler: SubscribeCallback = async state => {
                        if (!state || state.ack) {
                            return;
                        }
                        const converted = rawStateToMatterValue(BehaviorType.supervisor, writeModel, state.val);
                        if (!converted.ok) {
                            this.adapter.log.warn(
                                `Node ${this.logLabel}: Not writing ${attributeBaseId}: expected ${converted.expected}, ${converted.reason}`,
                            );
                            return;
                        }
                        try {
                            await endpoint.setStateOf(behaviorId, { [writeModel.propertyName]: converted.value });
                        } catch (error) {
                            this.adapter.log.warn(`Node ${this.logLabel}: Error writing ${attributeBaseId}: ${error}`);
                        }
                    };
                    this.#subscriptions.set(attributeBaseId, handler);
                    await SubscribeManager.subscribe(`${this.adapter.namespace}.${attributeBaseId}`, handler);
                }
            }
            if (addedAttributes > 0) {
                await this.adapter.setObjectNotExists(`${clusterBaseId}.attributes`, {
                    type: 'folder',
                    common: {
                        name: 'Attributes',
                    },
                    native: {},
                });
            }

            let addedEvents = 0;
            // matter.js delivers exactly the events of this schema, which follows the peer's features; the
            // EventList attribute is deprecated (D) in the specification and current devices do not report it
            for (const eventModel of BehaviorType.schema.conformant.events) {
                const eventId = EventId(eventModel.id);
                const eventName = camelize(eventModel.name);
                const eventBaseId = `${clusterBaseId}.events.${eventName}`;

                this.#eventMap.add(this.#getEventMapId(endpoint.number, clusterId, eventId));
                await this.adapter.extendObjectAsync(eventBaseId, {
                    type: 'state',
                    common: {
                        name: eventName,
                        role: 'state',
                        type: 'object',
                        read: true,
                        write: false,
                    },
                    native: {},
                });
                addedEvents++;
            }
            if (addedEvents > 0) {
                await this.adapter.setObjectNotExists(`${clusterBaseId}.events`, {
                    type: 'folder',
                    common: {
                        name: 'Events',
                    },
                    native: {},
                });
            }

            let addedCommands = 0;
            const acceptedCommandList: CommandId[] = clusterState.acceptedCommandList ?? [];
            for (const commandId of acceptedCommandList) {
                const commandModel = clusterModel?.commands(commandId);
                const requestModel = BehaviorType.schema.commands(commandId);
                if (!commandModel || !requestModel) {
                    continue;
                }
                const commandName = camelize(commandModel.name);
                const commandBaseId = `${clusterBaseId}.commands.${commandName}`;

                const hasArguments = commandHasFields(commandModel);

                await this.adapter.extendObjectAsync(commandBaseId, {
                    type: 'state',
                    common: {
                        name: commandName,
                        role: hasArguments ? 'json' : 'button',
                        type: hasArguments ? 'string' : 'boolean',
                        desc: hasArguments ? describeRawStateInput(requestModel) : undefined,
                        read: false,
                        write: true,
                    },
                    native: {},
                });

                const handler: SubscribeCallback = async state => {
                    // Only controls are processed
                    if (!state || state.ack) {
                        return;
                    }

                    let request: unknown;
                    if (hasArguments) {
                        const converted = rawStateToMatterValue(BehaviorType.supervisor, requestModel, state.val);
                        if (!converted.ok) {
                            this.adapter.log.warn(
                                `Node ${this.logLabel}: Not invoking ${commandBaseId}: expected ${converted.expected}, ${converted.reason}`,
                            );
                            return;
                        }
                        request = converted.value;
                    }

                    try {
                        // matter.js sends a timed request by itself for a command the model marks as timed
                        await endpoint.commandsOf(behaviorId)[commandName](request);
                    } catch (error) {
                        this.adapter.log.warn(`Node ${this.logLabel}: Error invoking ${commandBaseId}: ${error}`);
                    }
                };
                this.#subscriptions.set(commandBaseId, handler);
                await SubscribeManager.subscribe(`${this.adapter.namespace}.${commandBaseId}`, handler);
                addedCommands++;
            }
            if (addedCommands > 0) {
                await this.adapter.setObjectNotExists(`${clusterBaseId}.commands`, {
                    type: 'folder',
                    common: {
                        name: 'Commands',
                    },
                    native: {},
                });
            }
        }
    }

    /**
     * One change notification covers a whole behavior, so it can carry several attributes at once, and an
     * absent property list means every attribute of that behavior may have changed.
     */
    async handleChangedAttributes(
        endpoint: Endpoint,
        behavior: ClusterBehavior.Type,
        properties: string[] | undefined,
    ): Promise<void> {
        const endpointId = endpoint.number;
        const clusterId = behavior.cluster.id;
        const state: Record<string, unknown> = endpoint.stateOf(behavior);
        for (const attributeName of properties ?? Object.keys(state)) {
            const attributeId = resolveAttributeId(behavior, attributeName, this.node.matter);
            if (attributeId === undefined) {
                continue;
            }
            await this.#handleChangedAttribute(
                endpointId,
                clusterId,
                AttributeId(attributeId),
                attributeName,
                state[attributeName],
            );
        }
    }

    async #handleChangedAttribute(
        endpointId: EndpointNumber,
        clusterId: ClusterId,
        attributeId: AttributeId,
        attributeName: string,
        value: unknown,
    ): Promise<void> {
        this.adapter.log.debug(
            `handleChangedAttribute "${this.logLabel}": Attribute ${endpointId}/${toHex(clusterId)}/${attributeName} changed to ${Diagnostic.json(
                value,
            )}`,
        );

        if (endpointId === 0) {
            for (const device of this.#deviceMap.values()) {
                try {
                    await device.handleChangedAttribute({ clusterId, endpointId, attributeId, attributeName, value });
                } catch (error) {
                    this.adapter.log.warn(`Failed to set changed attribute: ${error.message}`);
                }
            }
        } else {
            const device = this.#deviceMap.get(endpointId);
            if (device !== undefined) {
                try {
                    await device.handleChangedAttribute({ clusterId, endpointId, attributeId, attributeName, value });
                } catch (error) {
                    this.adapter.log.warn(`Failed to set changed attribute: ${error.message}`);
                }
            }
        }

        const targetType = this.#attributeTypeMap.get(this.#getAttributeMapId(endpointId, clusterId, attributeId));
        const endpointBaseId = this.#endpointMap.get(endpointId)?.baseId;
        if (targetType === undefined || endpointBaseId === undefined) {
            return;
        }
        await this.#setAttributeState(
            `${endpointBaseId}.${toHex(clusterId)}.attributes.${this.#getAttributeStateLeafId(clusterId, attributeId)}`,
            endpointId,
            clusterId,
            attributeId,
            value,
        );
    }

    async handleTriggeredEvent(change: ChangeNotificationService.EventOccurrence): Promise<void> {
        if (!ClusterBehavior.is(change.behavior)) {
            return;
        }
        const endpointId = change.endpoint.number;
        const clusterId = change.behavior.cluster.id;
        // The mappings and the raw event states use the camelCase name
        const eventName = change.event.propertyName;
        const eventId = EventId(change.event.id);
        const events = [decodedEventOf(change)];
        this.adapter.log.debug(
            `handleTriggeredEvent "${this.logLabel}": Event ${endpointId}/${toHex(clusterId)}/${eventName} triggered with ${Diagnostic.json(
                events,
            )}`,
        );

        const targets = endpointId === 0 ? [...this.#deviceMap.values()] : [this.#deviceMap.get(endpointId)];
        for (const device of targets) {
            try {
                await device?.handleTriggeredEvent({ clusterId, endpointId, eventId, eventName, events });
            } catch (error) {
                this.adapter.log.warn(`Failed to handle triggered event: ${error.message}`);
            }
        }

        if (!this.#eventMap.has(this.#getEventMapId(endpointId, clusterId, eventId))) {
            return;
        }
        const endpointBaseId = this.#endpointMap.get(endpointId)?.baseId;
        if (endpointBaseId === undefined) {
            return;
        }
        await this.adapter.setState(
            `${endpointBaseId}.${toHex(clusterId)}.events.${eventName}`,
            Diagnostic.json(events),
            true,
        );
    }

    handleStateChange(state: NodeConnectionState, nodeDetails?: { operationalAddress?: string }): void {
        const connected = state === NodeConnectionState.Connected;
        this.adapter
            .setState(this.connectionStateId, isConnectedForIoBroker(state, this.firstReportApplied()), true)
            .catch(() => {});
        this.adapter.setState(this.connectionStatusId, state, true).catch(() => {});

        // A node offline at startup has no root endpoint behaviors yet, so retry ICD detection on connect.
        const hadIcd = this.#icd !== undefined;
        this.#createIcdManager();
        if (hadIcd && this.#icd !== undefined) {
            // A reconnect after an adapter restart can arrive after the check-in window has already lapsed.
            // (A freshly created manager already published from inside #createIcdManager().)
            this.#publishIcdMode();
        }
        if (connected && nodeDetails) {
            this.#connectedAddress = nodeDetails.operationalAddress;
            this.adapter.setState(this.connectedAddressStateId, this.#connectedAddress ?? null, true).catch(() => {});
        }

        switch (state) {
            case NodeConnectionState.Connected: {
                this.adapter.log.info(`Node "${this.logLabel}" connected`);
                const negotiatedIntervalS = this.#negotiatedSubscriptionIntervalS;
                if (this.#subscriptionMaxIntervalS && negotiatedIntervalS !== this.#subscriptionMaxIntervalS) {
                    this.adapter.log.info(
                        `Node "${this.logLabel}" subscription interval was requested with ${this.#subscriptionMaxIntervalS}s but device returned ${negotiatedIntervalS === undefined ? 'none' : `${negotiatedIntervalS}s`}`,
                    );
                }
                // Check persisted update info and compare with current version
                this.#restoreUpdateInfoFromState().catch(error => {
                    this.adapter.log.warn(`Failed to restore update info on connect: ${error}`);
                });
                break;
            }
            case NodeConnectionState.Disconnected:
                this.adapter.log.info(`Node "${this.logLabel}" disconnected`);
                break;
            case NodeConnectionState.Reconnecting:
                this.adapter.log.info(`Node "${this.logLabel}" reconnecting`);
                break;
            case NodeConnectionState.WaitingForDeviceDiscovery:
                this.adapter.log.info(`Node "${this.logLabel}" offline, waiting for device discovery`);
                break;
        }
    }

    /**
     * Writes the raw state of an attribute whose type {@link #determineIoBrokerDatatype} has set. A 64-bit integer
     * beyond the safe integer range arrives as a bigint; only text holds it exactly, so its number state becomes
     * `mixed` first and stays so, also for later small values.
     */
    async #setAttributeState(
        stateId: string,
        endpointId: number,
        clusterId: number,
        attributeId: number,
        attributeValue: unknown,
    ): Promise<void> {
        const mapId = this.#getAttributeMapId(endpointId, clusterId, attributeId);
        const targetType = this.#attributeTypeMap.get(mapId);
        if (targetType === undefined) {
            return;
        }
        if (targetType === 'number' && typeof attributeValue === 'bigint' && !isSafeInteger(attributeValue)) {
            await this.adapter.extendObjectAsync(stateId, { common: { type: 'mixed' } });
            this.#attributeTypeMap.set(mapId, 'mixed');
        }
        await this.adapter.setState(
            stateId,
            this.#formatAttributeServerValue(
                endpointId,
                attributeValue,
                this.#attributeTypeMap.get(mapId) ?? targetType,
            ),
            true,
        );
    }

    #formatAttributeServerValue(
        _endpointId: number,
        attributeValue: any,
        targetType: ioBroker.CommonType,
    ): ioBroker.StateValue {
        let value: any;
        if (attributeValue === null || attributeValue === undefined) {
            value = null;
        } else if (typeof attributeValue === 'bigint' && (targetType === 'number' || targetType === 'mixed')) {
            value = isSafeInteger(attributeValue) ? Number(attributeValue) : attributeValue.toString();
        } else if (targetType === 'object') {
            value = asJson(attributeValue);
        } else if (targetType === 'number') {
            if (typeof attributeValue === 'number') {
                value = attributeValue;
            } else {
                value = 'NaN';
            }
        } else if (targetType === 'boolean') {
            value = !!attributeValue;
        } else if (targetType === 'string') {
            value = attributeValue.toString();
        } else {
            if (typeof attributeValue === 'object') {
                value = asJson(attributeValue);
            } else {
                value = attributeValue;
            }
        }
        return value;
    }

    /**
     * Ends this instance for good. A build that is running is retired and finishes first; a build queued behind it,
     * such as a delayed initialize() or a configuration change, does nothing afterwards. Safe to call again.
     *
     * @param options optional settings
     * @param options.keepConnectionState leave the connection states of the node and of its devices as they are, for
     *   an instance a rebuild of the same peer replaces; the replacement writes them itself
     */
    async destroy(options?: { keepConnectionState?: boolean }): Promise<void> {
        this.#destroyed = true;
        this.#generation++;
        const slot = await this.#buildLock.obtainSlot();
        try {
            this.#cleanupUpdateObservers();
            // Each device writes its connection state after closing its observers, so no late report undoes it
            try {
                await this.#clear(options);
            } finally {
                // #clear() can reject while the states DB goes away during unload
                if (!options?.keepConnectionState) {
                    await this.#setNodeDisconnected();
                }
                // #clear() hands the next build an open registry; nothing builds again, so anything added later
                // is undone at once
                await this.#teardown.close();
            }
        } finally {
            slot.close();
        }
    }

    /**
     * Writes the connection states of the node and of its devices as disconnected, as a disconnect does; all other
     * states keep their values until the node reports again. Never throws: a failed write is logged and the other
     * writes still happen.
     */
    async setDisconnected(): Promise<void> {
        await this.#setNodeDisconnected();
        for (const device of this.#deviceMap.values()) {
            await device.setDisconnected();
        }
    }

    async #setNodeDisconnected(): Promise<void> {
        await this.#writeDisconnected(this.connectionStateId, false);
        await this.#writeDisconnected(this.connectionStatusId, NodeConnectionState.Disconnected);
    }

    async #writeDisconnected(id: string, value: ioBroker.StateValue): Promise<void> {
        try {
            await this.adapter.setState(id, value, true);
        } catch (error) {
            this.adapter.log.warn(`Node ${this.logLabel}: Error setting connection state ${id}: ${error}`);
        }
    }

    /**
     * Removes the node from the controller and deletes its ioBroker objects.
     *
     * @returns whether the device confirmed the removal. When it did not, the node is removed anyway and the
     *   device may still hold our fabric.
     */
    async remove(): Promise<{ deviceNotified: boolean }> {
        if (this.adapter.controllerNode === undefined) {
            throw new Error('Controller seems not to be initialized ... can not unpair device!');
        }
        const result = await this.adapter.controllerNode.decommissionNode(this.nodeId);
        await this.destroy();
        this.adapter.log.info(`Node "${this.logLabel}" removed. Removing Storage in ${this.nodeBaseId}`);
        await this.adapter.delObjectAsync(this.nodeBaseId, { recursive: true });
        return result;
    }

    async rename(newName: string): Promise<void> {
        this.#name = newName;
        await this.adapter.extendObjectAsync(this.nodeBaseId, { common: { name: newName } });
    }

    getNodeDetails(): StructuredJsonFormData {
        const result: StructuredJsonFormData = {};

        const details = this.node.maybeStateOf(BasicInformationClient);

        if (details) {
            result.node = {};

            const peerAddress = PeerAddress(this.node.maybeStateOf(CommissioningClient)?.peerAddress);

            result.node.nodeId = this.nodeId;
            if (peerAddress) {
                // eslint-disable-next-line @typescript-eslint/no-base-to-string
                result.node.peerAddress = peerAddress.toString();
            }
            result.node.vendorName = details.vendorName;
            result.node.vendorId = toUpperCaseHex(details.vendorId);
            result.node.productName = details.productName;
            result.node.productId = toUpperCaseHex(details.productId);
            result.node.nodeLabel = details.nodeLabel;
            result.node.location = details.location;
            result.node.hardwareVersion = `${details.hardwareVersionString} (${details.hardwareVersion})`;
            result.node.softwareVersion = `${details.softwareVersionString} (${details.softwareVersion})`;
            if (details.productUrl) {
                result.node.productUrl = details.productUrl;
            }
            if (details.serialNumber) {
                result.node.serialNumber = details.serialNumber;
            }
            if (details.uniqueId) {
                result.node.uniqueId = details.uniqueId;
            }

            const properties = ClientNodePhysicalProperties(this.node);
            result.capabilities = {
                ...properties,

                threadPan: properties.threadPan !== undefined ? toUpperCaseHex(properties.threadPan) : undefined,

                // hide these two entries
                dataRevision: undefined,
                rootEndpointServerList: undefined,
            };

            if (this.node.lifecycle.isConnected) {
                result.network = {
                    connectedAddress: this.#connectedAddress,
                };
                const generalDiag = this.node.maybeStateOf(GeneralDiagnosticsClient);
                if (generalDiag !== undefined) {
                    try {
                        const networkInterfaces = generalDiag.networkInterfaces;
                        if (networkInterfaces) {
                            const interfaces = networkInterfaces.filter(({ isOperational }) => isOperational);
                            if (interfaces.length) {
                                interfaces.forEach(({ name, hardwareAddress, iPv4Addresses, iPv6Addresses }, index) => {
                                    result.network[`__header__${index}_${name}`] = new TranslatableText(
                                        'Interface %s',
                                        `${index} "${name}"`,
                                    );
                                    result.network[`${index}_${name}__HardwareAddress`] = bytesToMac(hardwareAddress);
                                    result.network[`${index}_${name}__IPv4Addresses`] = iPv4Addresses
                                        .map(ip => bytesToIpV4(ip))
                                        .join(', ');
                                    result.network[`${index}_${name}__IPv6Addresses`] = iPv6Addresses
                                        .map(ip => bytesToIpV6(ip))
                                        .join(', ');
                                });
                            }
                        }
                    } catch (e) {
                        this.adapter.log.info(`Failed to get network interfaces: ${e}`);
                    }
                }
            }

            result.specification = {};
            if (typeof details.specificationVersion === 'number' && details.specificationVersion !== 0) {
                const { major, minor, patch } = SpecificationVersion.decode(details.specificationVersion);
                result.specification.specificationVersion = `${major}.${minor}.${patch}`;
            } else {
                if (typeof details.dataModelRevision === 'number') {
                    if (details.dataModelRevision <= 16) {
                        result.specification.specificationVersion = '<1.2.0';
                    } else if (details.dataModelRevision === 17) {
                        result.specification.specificationVersion = '1.2.0';
                    } else {
                        result.specification.specificationVersion = 'unknown';
                    }
                }
            }
            if (typeof details.dataModelRevision === 'number') {
                result.specification.dataModelRevision = details.dataModelRevision;
            }
            if (details.maxPathsPerInvoke) {
                result.specification.maxPathsPerInvoke = details.maxPathsPerInvoke;
            }
            if (
                details.capabilityMinima !== undefined &&
                details.capabilityMinima !== null &&
                typeof details.capabilityMinima === 'object'
            ) {
                if ('caseSessionsPerFabric' in details.capabilityMinima) {
                    result.specification.sessionsPerFabric = details.capabilityMinima.caseSessionsPerFabric;
                }
                if ('subscriptionsPerFabric' in details.capabilityMinima) {
                    result.specification.subscriptionsPerFabric = details.capabilityMinima.subscriptionsPerFabric;
                }
            }
        }

        const rootEndpoint = this.node;
        if (rootEndpoint) {
            result.rootEndpointClusters = {};
            for (const [behaviorId, BehaviorType] of Object.entries(rootEndpoint.behaviors.supported)) {
                if (!ClusterBehavior.is(BehaviorType)) {
                    continue;
                }
                const clusterState = (rootEndpoint.state as any)[behaviorId];
                if (!clusterState) {
                    continue;
                }
                const featureMap: Record<string, boolean> = clusterState.featureMap ?? {};
                const activeFeatures = Object.entries(featureMap)
                    .filter(([, v]) => v === true)
                    .map(([k]) => decamelize(k));
                result.rootEndpointClusters[`__header__${behaviorId}`] = decamelize(behaviorId);
                result.rootEndpointClusters[`${behaviorId}__Features`] = activeFeatures.length
                    ? activeFeatures.join(', ')
                    : new TranslatableText('Basic features set');
                result.rootEndpointClusters[`${behaviorId}__Revision`] = clusterState.clusterRevision;
            }
        }

        return result;
    }

    getStatus(): DeviceStatus {
        const status: DeviceStatus = {
            connection: this.node.lifecycle.isConnected ? 'connected' : 'disconnected',
        };

        if (!this.node.lifecycle.isSeeded) {
            status.warning = this.adapter.getText('The Node is not yet initialized ... Trying to connect.');
        } else if (this.node.lifecycle.connectionState === NodeConnectionState.Reconnecting) {
            status.warning = this.adapter.getText('The Node is currently reconnecting ...');
        }

        if (this.node.lifecycle.isConnected) {
            const wifiNetworkDiagnostics = this.node.maybeStateOf(WiFiNetworkDiagnosticsClient);
            const rssi = wifiNetworkDiagnostics?.rssi;
            if (rssi !== null) {
                status.rssi = rssi;
            }

            if (status.rssi === undefined) {
                const threadNetworkDiagnostics = this.node.maybeStateOf(ThreadNetworkDiagnosticsClient);
                if (threadNetworkDiagnostics?.neighborTable !== undefined) {
                    const neighborTable = threadNetworkDiagnostics?.neighborTable;
                    const routeTable = threadNetworkDiagnostics.routeTable ?? [];
                    const rssi = this.#calculateThreadRssi(neighborTable, routeTable);
                    if (rssi !== undefined) {
                        status.rssi = rssi;
                    }
                }
            }
        }

        return status;
    }

    #calculateThreadRssi(
        neighborTable: Readonly<ThreadNetworkDiagnostics.NeighborTable[]>,
        routeTable: Readonly<ThreadNetworkDiagnostics.RouteTable[]>,
    ): number | undefined {
        // Create a lookup for router information
        const routerLookup = routeTable.reduce(
            (acc, router) => {
                acc[router.extAddress.toString()] = router;
                return acc;
            },
            {} as { [key: string]: ThreadNetworkDiagnostics.RouteTable },
        );

        if (!neighborTable.length) {
            return undefined;
        }

        // sort by frameErrorRate
        const neighbors = (deepCopy(neighborTable) as ThreadNetworkDiagnostics.NeighborTable[]).sort(
            (a, b) => a.frameErrorRate - b.frameErrorRate,
        );

        // Filter valid neighbors
        // When the first neighbor has a frame error rate of 0, we filter all error free,
        // else we use the first neighbor because least errors
        const validNeighbors =
            neighborTable[0]?.frameErrorRate === 0
                ? neighbors.filter(neighbor => {
                      const rssi = neighbor.averageRssi ?? neighbor.lastRssi;
                      return rssi !== null && neighbor.frameErrorRate === 0;
                  })
                : [neighbors[0]];

        if (!validNeighbors.length) {
            return undefined;
        } // No valid neighbors

        let weightedRssiSum = 0;
        let totalWeight = 0;

        validNeighbors.forEach(neighbor => {
            const rssi = (neighbor.averageRssi ?? neighbor.lastRssi) as number; // null filtered already above
            const lqi = neighbor.lqi;
            const routerInfo = routerLookup[neighbor.extAddress.toString()];

            // Determine weight
            let weight = lqi;
            if (routerInfo && routerInfo.linkEstablished) {
                weight *= 2; // Double weight for established router links
            }

            // Accumulate weighted RSSI
            weightedRssiSum += rssi * weight;
            totalWeight += weight;
        });

        // Compute overall RSSI
        return totalWeight > 0 ? Math.round(weightedRssiSum / totalWeight) : undefined;
    }

    get connectionType(): ConfigConnectionType {
        const properties = ClientNodePhysicalProperties(this.node);
        if (properties.threadActive || properties.supportsThread) {
            return 'thread';
        } else if (properties.supportsWifi) {
            return 'wifi';
        }
        return 'lan';
    }

    async getConnectionStatus(): Promise<StructuredJsonFormData> {
        const result: StructuredJsonFormData = {};

        result.connection = {
            __text__connected: this.node.lifecycle.isConnected
                ? 'The node is successfully connected.'
                : this.#enabled
                  ? 'The node is currently not connected.'
                  : 'The node is disabled.',
            status: new TranslatableText(decamelize(NodeConnectionState[this.node.lifecycle.connectionState])),
        };

        result.connection.address = this.#connectedAddress;
        const properties = ClientNodePhysicalProperties(this.node);
        if (properties.threadActive || properties.supportsThread) {
            result.connection.connectedVia = 'Thread';
        } else if (properties.supportsWifi) {
            result.connection.connectedVia = 'WiFi';
        } else if (properties.supportsEthernet) {
            result.connection.connectedVia = 'Ethernet';
        }

        if (this.node.lifecycle.isConnected) {
            const negotiatedIntervalS = this.#negotiatedSubscriptionIntervalS;
            if (negotiatedIntervalS !== undefined) {
                result.connection.subscriptionMaximumInterval = `${negotiatedIntervalS}s`;
            }
            const operationalCredentials = this.node.maybeStateOf(OperationalCredentialsClient);
            if (operationalCredentials !== undefined) {
                result.connection.__header__operationalCredentials = 'Connected Fabrics';
                // currentFabricIndex is our index in the peer's table rather than ours locally, and is read with
                // the list so that both describe the same snapshot.
                const credentials = await this.node.getStateOf(
                    OperationalCredentialsClient,
                    ['fabrics', 'currentFabricIndex'],
                    { fabricFilter: false },
                );
                const ownFabricIndex = credentials?.currentFabricIndex;
                const fabrics = credentials?.fabrics;
                if (fabrics) {
                    fabrics.forEach(fabric => {
                        const fabricId = fabric.fabricId;
                        const vendorId = fabric.vendorId;
                        const vendorName = VendorIds[vendorId]
                            ? `${VendorIds[vendorId]} (${toUpperCaseHex(vendorId)})`
                            : toUpperCaseHex(vendorId);
                        result.connection[`fabric${fabricId}__${vendorName}`] =
                            ownFabricIndex === fabric.fabricIndex
                                ? new TranslatableText('%s (Own)', fabric.label)
                                : fabric.label;
                        // TODO Add name lookup and button to manage beside own Fabric index
                    });
                }
            }
        }

        return result;
    }
}
