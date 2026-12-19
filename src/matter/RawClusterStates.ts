import { asJson, ClusterBehavior, ClusterId, Diagnostic, EventId, camelize, type Endpoint } from '@matter/main';
import { AttributeModel, Matter, Metatype } from '@matter/main/model';
import { keepsHexAttributeStateId } from './customClusterIds';
import { SubscribeManager } from '../lib';
import type { SubscribeCallback } from '../lib/SubscribeManager';
import { commandHasFields, toHex } from '../lib/utils';
import type { MatterAdapter } from '../main';
import { childEndpointsAreOwnDevices, identifyDeviceTypes } from './to-iobroker/ioBrokerFactory';
import { describeRawStateInput, is64BitInteger, isSafeInteger, rawStateToMatterValue } from './rawStateValue';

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

/** Which raw cluster data to expose; an absent flag falls back to the node-wide setting. */
export type RawClusterExposure = {
    exposeMatterSystemClusterData?: boolean;
    exposeMatterApplicationClusterData?: boolean;
};

/** The numbers in a global list attribute such as `attributeList`, which the cluster state holds as plain values. */
function numberList(value: unknown): number[] {
    return Array.isArray(value) ? value.filter((entry): entry is number => typeof entry === 'number') : [];
}

/**
 * The raw cluster states of one paired node: `<device>.data.<endpoint path>.<cluster hex>` with the attributes,
 * events and commands of each cluster, independent of any device type mapping.
 *
 * The owner calls {@link setupEndpoint} while it walks the endpoint structure, forwards attribute and event
 * changes to {@link applyChangedAttribute} and {@link applyTriggeredEvent}, and on every rebuild or destroy
 * calls {@link unsubscribeAll} and {@link clear}.
 */
export class RawClusterStates {
    #endpointMap = new Map<number, { baseId: string; endpoint: Endpoint }>();
    #attributeTypeMap = new Map<string, ioBroker.CommonType>();
    #attributeLeafIdMap = new Map<string, string>();
    #eventMap = new Set<string>();
    #subscriptions = new Map<string, SubscribeCallback>();

    /**
     * @param adapter the adapter the states are written through
     * @param nodeId the node id written into the native part of each cluster folder
     * @param logLabel the node label for log lines
     * @param nodeExposure the node-wide exposure settings, read each time an endpoint has no own setting
     */
    constructor(
        private readonly adapter: MatterAdapter,
        private readonly nodeId: string,
        private readonly logLabel: string,
        private readonly nodeExposure: () => Required<RawClusterExposure>,
    ) {}

    /**
     * Creates or deletes the raw data folder below an endpoint's device object, sets up the cluster states of the
     * endpoint and of each child endpoint that belongs to the same device, and subscribes the writable ones.
     */
    async setupEndpoint(
        endpoint: Endpoint,
        endpointDeviceBaseId: string,
        options?: RawClusterExposure,
        path?: number[],
    ): Promise<void> {
        this.adapter.log.info(
            `${''.padStart((path?.length ?? 0) * 2)}Endpoint ${endpoint.number} (${String(endpoint.type?.name ?? endpoint.number)}):`,
        );

        const exposeMatterSystemClusterData =
            options?.exposeMatterSystemClusterData ?? this.nodeExposure().exposeMatterSystemClusterData;
        const exposeMatterApplicationClusterData =
            options?.exposeMatterApplicationClusterData ?? this.nodeExposure().exposeMatterApplicationClusterData;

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

        await this.#initializeEndpointRawDataStates(
            endpoint,
            endpointDeviceBaseDataId,
            options,
            endpointPath.join('-'),
        );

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
            await this.setupEndpoint(childEndpoint, endpointDeviceBaseDataId, options, endpointPath);
        }
    }

    /** Writes a changed attribute value to its raw state, if that attribute has one. */
    async applyChangedAttribute(
        endpointId: number,
        clusterId: number,
        attributeId: number,
        value: unknown,
    ): Promise<void> {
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

    /**
     * Writes a triggered event to its raw `events.<eventName>` state, if that event has one.
     *
     * @param endpointId the endpoint number
     * @param clusterId the cluster id
     * @param eventId the event id
     * @param eventName the camelCase name of the event
     * @param events the occurrences in the shape of a decoded event report
     */
    async applyTriggeredEvent(
        endpointId: number,
        clusterId: number,
        eventId: number,
        eventName: string,
        events: unknown[],
    ): Promise<void> {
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

    /** Releases the subscriptions of the writable attribute and command states. */
    async unsubscribeAll(): Promise<void> {
        for (const [id, handler] of this.#subscriptions) {
            await SubscribeManager.unsubscribe(`${this.adapter.namespace}.${id}`, handler);
        }
        this.#subscriptions.clear();
    }

    /** Forgets the endpoints, attribute types and events, so later changes write no raw state until the next setup. */
    clear(): void {
        this.#endpointMap.clear();
        this.#attributeTypeMap.clear();
        this.#attributeLeafIdMap.clear();
        this.#eventMap.clear();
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

    async #initializeEndpointRawDataStates(
        endpoint: Endpoint,
        endpointDeviceBaseDataId: string,
        options: RawClusterExposure | undefined,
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
            options?.exposeMatterSystemClusterData ?? this.nodeExposure().exposeMatterSystemClusterData;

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
            const clusterState = endpoint.maybeStateOf(behaviorId);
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

            const featureMap = clusterState.featureMap;
            const globalIds = AttributeModel.globalIds;
            const supportedFeatures = Object.entries(
                typeof featureMap === 'object' && featureMap !== null ? featureMap : {},
            )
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

            let addedAttributes = 0;
            for (const attributeId of numberList(clusterState.attributeList)) {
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
            for (const commandId of numberList(clusterState.acceptedCommandList)) {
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
}
