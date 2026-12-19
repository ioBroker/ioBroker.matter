// The adapter's glue around the camera streaming code ported from matter-js/matterjs-server
// (@matter-server/ws-controller), Apache-2.0, Copyright 2025-2026 Open Home Foundation.
// SPDX-License-Identifier: Apache-2.0
//
// Upstream, three classes own these parts: `ControllerCommandHandler` (the WebRTC requestor endpoint, the provider
// sessions and the invokes), `MatterController` (the camera stream manager and its observers) and
// `WebSocketControllerHandler` (the `camera_*` commands and the routing of their events). The adapter has one
// controller and talks to the admin GUI through `sendTo` and `sendToGui`, so they are folded into this class. The
// commands take and answer the same argument and result shapes as the matterjs-server WebSocket API (schema 14).

import { EndpointNumber, Logger, NodeId, type ClientNode, type Endpoint, type FabricIndex } from '@matter/main';
import { WebRtcTransportProviderClient } from '@matter/main/behaviors/web-rtc-transport-provider';
import { WebRtcTransportRequestorServer } from '@matter/main/behaviors/web-rtc-transport-requestor';
import { BasicInformation } from '@matter/main/clusters/basic-information';
import { WebRtcTransportProvider } from '@matter/main/clusters/web-rtc-transport-provider';
import { CameraControllerDevice } from '@matter/main/devices/camera-controller';
import { Invoke, InvokeResult, type Specifier } from '@matter/main/protocol';
import { ValidationError } from '@matter/main/types';
import {
    parseCapabilitiesArgs,
    parseIceCandidatesArgs,
    parseReleaseStreamArgs,
    parseSignallingArgs,
    parseSnapshotArgs,
    parseStartStreamArgs,
    parseStopStreamArgs,
    toWireCapabilities,
    toWireSnapshotResult,
    toWireStartStreamResult,
    type CameraSignallingCommandName,
} from './cameraCommands';
import { CameraStreamManager, type CameraDeviceIo, type SnapshotResult } from './CameraStreamManager';
import type { CameraGuiEvent, GuiNodeId } from '../../ioBrokerTypes';
import type { CameraSessionEnded, CameraStreamEvicted, ManagedSession } from './cameraTypes';
import { MatterCameraDeviceIo, type CameraNodeAccess } from './MatterCameraDeviceIo';
import { ServerError, ServerErrorCode } from './ServerError';
import { iceCandidateSends, StartingSessionSignalling, unknownClientSessionKey } from './startingSessionSignalling';
import { toProviderCommandFields, type SessionEstablishingCommandName } from './webRtcProviderArguments';
import { WebRtcProviderSessions } from './WebRtcProviderSessions';
import type { WebRtcCallbackData } from './wireTypes';

const logger = Logger.get('CameraService');

/** The controller's own camera endpoint, which receives the WebRTC callbacks a camera sends back. */
export const CameraControllerEndpoint = CameraControllerDevice.with(WebRtcTransportRequestorServer);
export type CameraControllerEndpoint = typeof CameraControllerEndpoint;

/**
 * The adapter messages and the matterjs-server command each of them stands for. `release_owner` is the adapter's
 * own: a page that goes away ends its sessions with it.
 */
export const CAMERA_MESSAGE_COMMANDS = {
    controllerCameraGetCapabilities: 'camera_get_capabilities',
    controllerCameraStartStream: 'camera_start_stream',
    controllerCameraStopStream: 'camera_stop_stream',
    controllerCameraSnapshot: 'camera_snapshot',
    controllerCameraReleaseStream: 'camera_release_stream',
    controllerCameraProvideAnswer: 'camera_provide_answer',
    controllerCameraProvideIceCandidates: 'camera_provide_ice_candidates',
    controllerCameraReleaseOwner: 'release_owner',
} as const;

export type CameraMessageCommand = keyof typeof CAMERA_MESSAGE_COMMANDS;

export function isCameraMessageCommand(command: string): command is CameraMessageCommand {
    return Object.hasOwn(CAMERA_MESSAGE_COMMANDS, command);
}

/** Longest `owner` a GUI may state: it names one open admin page. */
const OWNER_MAX_LENGTH = 64;

/** An `owner` id as a GUI page states it. */
export function isCameraOwner(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= OWNER_MAX_LENGTH;
}

/** The answer to a camera message: `result` as in the matterjs-server API, or its error with code and details. */
export type CameraMessageResponse = { result: unknown } | { error: string; errorCode: number; details?: string };

/** What {@link CameraService.snapshot} asks of the camera. */
export interface SnapshotOptions {
    codec?: number;
}

export interface CameraServiceOptions {
    requestor: Endpoint<CameraControllerEndpoint>;
    fabricIndex: FabricIndex;
    /** This controller's node id on the fabric. */
    localNodeId(): NodeId;
    /**
     * The commissioned node with this id, if the controller knows it. Reports arrive from the start, so this must
     * find a node before its ioBroker structure is built; an unknown node counts as having no camera.
     */
    node(nodeId: NodeId): ClientNode | undefined;
    /** Pushes this controller's time to the node; cameras refuse STUN/TURN servers while their clock is unset. */
    syncTime(nodeId: NodeId): Promise<void>;
    formatNode(nodeId: NodeId): string;
    /** Must not throw. */
    sendToGui(event: CameraGuiEvent): void;
    /** The camera access of the stream manager; tests replace it, the controller leaves it to the service. */
    deviceIo?: CameraDeviceIo;
}

/** A field value matter.js refuses while encoding is a bad argument of the caller, not a controller failure. */
function invokeRequestOf(definition: Invoke.Definition): Invoke {
    try {
        return Invoke(definition);
    } catch (error) {
        if (error instanceof ValidationError) {
            throw new ServerError(ServerErrorCode.InvalidArguments, `Invalid command fields: ${error.message}`, error);
        }
        throw error;
    }
}

/** The GUI sends node ids as decimal strings; the ported parsers take numbers or bigints. */
function withNumericNodeId(args: unknown): unknown {
    if (typeof args !== 'object' || args === null || Array.isArray(args) || !('node_id' in args)) {
        return args;
    }
    const nodeId = args.node_id;
    if (typeof nodeId === 'string' && /^\d{1,20}$/.test(nodeId)) {
        return { ...args, node_id: BigInt(nodeId) };
    }
    return args;
}

/** ioBroker messages are JSON: a bigint goes as a number while it is exact, else as a decimal string. */
function toGuiNumber(value: bigint): number | string {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
        ? Number(value)
        : value.toString();
}

export function toGuiNodeId(nodeId: number | bigint): GuiNodeId {
    return typeof nodeId === 'bigint' ? toGuiNumber(nodeId) : nodeId;
}

/** Converts every bigint in a command result, see {@link toGuiNumber}. */
export function toGuiValue(value: unknown): unknown {
    if (typeof value === 'bigint') {
        return toGuiNumber(value);
    }
    if (Array.isArray(value)) {
        return value.map(toGuiValue);
    }
    if (typeof value === 'object' && value !== null && !(value instanceof Uint8Array)) {
        const result: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value)) {
            result[key] = toGuiValue(entry);
        }
        return result;
    }
    return value;
}

/** The text of a camera error; error 102 to 106 carry their details as JSON with a `message`. */
function errorText(error: ServerError): string {
    try {
        const details: unknown = JSON.parse(error.message);
        if (typeof details === 'object' && details !== null && 'message' in details) {
            return String(details.message);
        }
    } catch {
        // a plain message
    }
    return error.message;
}

/**
 * Camera streaming of the controller: the WebRTC requestor sessions, the stream allocation on the cameras and the
 * `controllerCamera*` messages of the admin GUI.
 *
 * The GUI is the WebRTC peer; the adapter only relays the signalling and allocates the streams. A session belongs to
 * the page (`owner`) that started it, and the events of a session carry its owner so other pages ignore them.
 */
export class CameraService implements CameraNodeAccess {
    readonly #options: CameraServiceOptions;
    readonly #providers: WebRtcProviderSessions;
    readonly #manager: CameraStreamManager;
    /** All pages share one: a `client_session_key` is unique per page, as the GUI puts its owner into it. */
    readonly #startingSessions = new StartingSessionSignalling();
    /** The ICE send of each open session still running, keyed by node, endpoint and session id. */
    readonly #openSessionIceSends = new Map<string, Promise<void>>();
    /** `closing` refuses commands while the sessions end; `closed` also sends no events. */
    #state: 'open' | 'closing' | 'closed' = 'open';
    readonly #onSessionVanished = (gone: ManagedSession): void => {
        this.removeTrackedWebRtcSession(gone.webRtcSessionId, gone.nodeId, gone.endpointId).catch(error =>
            logger.warn('Failed to drop a vanished camera session:', error),
        );
    };
    readonly #onSessionEnded = (ended: CameraSessionEnded): void => this.#sessionEnded(ended);
    readonly #onStreamEvicted = (evicted: CameraStreamEvicted): void => this.#streamEvicted(evicted);

    constructor(options: CameraServiceOptions) {
        this.#options = options;
        const { requestor } = options;
        this.#providers = new WebRtcProviderSessions({
            nodes: {
                localNodeId: () => this.localNodeId,
                providerEndpoints: nodeId => {
                    const endpoints = new Array<EndpointNumber>();
                    const node = options.node(nodeId);
                    if (node === undefined) {
                        return endpoints;
                    }
                    for (const endpoint of node.endpoints) {
                        if (endpoint.behaviors.has(WebRtcTransportProviderClient)) {
                            endpoints.push(EndpointNumber(endpoint.number));
                        }
                    }
                    return endpoints;
                },
                currentSessions: (nodeId, endpointId) => {
                    const endpoints = options.node(nodeId)?.endpoints;
                    if (endpoints === undefined || !endpoints.has(endpointId)) {
                        return undefined;
                    }
                    const endpoint = endpoints.for(endpointId);
                    if (!endpoint.behaviors.has(WebRtcTransportProviderClient)) {
                        return undefined;
                    }
                    return endpoint.stateOf(WebRtcTransportProviderClient).currentSessions;
                },
                providerRevision: (nodeId, endpointId) =>
                    // Globals, not the attribute cache: the cache stays empty after a restart until a report carries it.
                    this.#providerEndpoint(nodeId, endpointId).globalsOf(WebRtcTransportProviderClient).clusterRevision,
                invoke: (nodeId, endpointId, command, fields) =>
                    this.invokeCommand(this.getNode(nodeId), {
                        endpoint: endpointId,
                        cluster: WebRtcTransportProvider,
                        command,
                        fields,
                    }),
                syncTime: nodeId => options.syncTime(nodeId),
                formatNode: nodeId => options.formatNode(nodeId),
            },
            requestor: {
                endpointId: () => EndpointNumber(requestor.number),
                sessions: () => requestor.stateOf(WebRtcTransportRequestorServer).currentSessions,
                holdSignals: peer => WebRtcTransportRequestorServer.holdUnknownSignals(requestor, peer),
                act: async work => {
                    await requestor.act(agent => work(agent.get(WebRtcTransportRequestorServer)));
                },
            },
            fabricIndex: options.fabricIndex,
            reported: (nodeId, endpointId, present, restarted) => {
                try {
                    this.#manager.sessionsReported(nodeId, endpointId, present, restarted);
                } catch (error) {
                    logger.warn("Failed to apply a camera's session report:", error);
                }
            },
        });

        this.#manager = new CameraStreamManager(options.deviceIo ?? new MatterCameraDeviceIo(this));
        this.#manager.events.sessionVanished.on(this.#onSessionVanished);
        this.#manager.events.sessionEnded.on(this.#onSessionEnded);
        this.#manager.events.streamEvicted.on(this.#onStreamEvicted);
    }

    /** Wires the requestor's signalling events; until then, answers from cameras are not forwarded. */
    async initialize(): Promise<void> {
        await this.#options.requestor.act(agent => {
            this.#providers.attachCallbacks(agent.get(WebRtcTransportRequestorServer).events, data =>
                this.#webRtcCallback(data),
            );
        });
        logger.info('WebRTC callback bridge wired');
    }

    /**
     * Ends every camera session, so no stream stays pinned on a camera, tells the owning pages, and then sends no more
     * events to the GUI. Call before the controller node closes: the requestor's signalling observers go with the node.
     */
    async close(): Promise<void> {
        if (this.#state !== 'open') {
            return;
        }
        this.#state = 'closing';
        await this.#manager.stopAll().catch(error => logger.warn('Failed to release camera sessions on stop', error));
        this.#state = 'closed';
        this.#manager.events.sessionVanished.off(this.#onSessionVanished);
        this.#manager.events.sessionEnded.off(this.#onSessionEnded);
        this.#manager.events.streamEvicted.off(this.#onStreamEvicted);
    }

    /**
     * Takes a snapshot in the best resolution the camera offers, for the snapshot state and the views of the device
     * manager of a camera. It shares the camera's snapshot streams with the admin pages. `codec` limits it to one image
     * codec.
     */
    async snapshot(nodeId: NodeId, endpointId: EndpointNumber, options: SnapshotOptions = {}): Promise<SnapshotResult> {
        if (this.#state !== 'open') {
            throw new Error('Camera support is stopped');
        }
        return this.#manager.snapshot({ nodeId, endpointId, codec: options.codec });
    }

    /** Ends the sessions of one admin page (`owner`). */
    async releaseSessions(owner: string): Promise<void> {
        await this.#manager.releaseConnection(owner);
    }

    // --- Feeds from the controller node -------------------------------------------------------------------------

    /** An attribute of a node changed; `properties` are the changed attribute names of the cluster. */
    attributesChanged(
        nodeId: NodeId,
        endpointId: EndpointNumber,
        clusterId: number,
        properties: readonly string[] | undefined,
    ): void {
        if (clusterId !== WebRtcTransportProvider.id) {
            return;
        }
        // Without properties, every attribute of the cluster may have changed
        if (properties === undefined || properties.includes('currentSessions')) {
            this.#guard(nodeId, 'WebRTC session change', () =>
                this.#providers.attributeChanged(nodeId, {
                    endpointId,
                    clusterId: WebRtcTransportProvider.id,
                    attributeId: WebRtcTransportProvider.attributes.currentSessions.id,
                }),
            );
        }
    }

    eventTriggered(nodeId: NodeId, clusterId: number, eventId: number): void {
        if (clusterId === BasicInformation.id && eventId === BasicInformation.events.startUp.id) {
            this.#guard(nodeId, 'camera start-up', () =>
                this.#providers.eventTriggered(nodeId, {
                    clusterId: BasicInformation.id,
                    eventId: BasicInformation.events.startUp.id,
                }),
            );
        }
    }

    /** A report batch of the node was applied (`subscriptionAlive`). */
    reportCompleted(nodeId: NodeId): void {
        this.#guard(nodeId, 'subscription report', () => this.#providers.reportCompleted(nodeId));
    }

    endpointAdded(nodeId: NodeId): void {
        this.#guard(nodeId, 'endpoint added', () => this.#providers.endpointAdded(nodeId));
    }

    nodeRemoved(nodeId: NodeId): void {
        this.#guard(nodeId, 'node removal', () => this.#manager.nodeRemoved(nodeId));
        this.#providers
            .nodeRemoved(nodeId)
            .catch(error =>
                logger.warn(
                    `Could not drop the WebRTC sessions of removed node ${this.#options.formatNode(nodeId)}:`,
                    error,
                ),
            );
    }

    /** These feeds run inside matter.js observers: a throw would abort the emit for every other listener. */
    #guard(nodeId: NodeId, what: string, work: () => void): void {
        try {
            work();
        } catch (error) {
            logger.warn(`Camera handling of ${what} for node ${this.#options.formatNode(nodeId)} failed:`, error);
        }
    }

    // --- CameraNodeAccess -----------------------------------------------------------------------------------------

    get localNodeId(): NodeId {
        return this.#options.localNodeId();
    }

    getNode(nodeId: NodeId): ClientNode {
        const node = this.#options.node(nodeId);
        if (node === undefined) {
            throw ServerError.nodeNotExists(nodeId);
        }
        return node;
    }

    async invokeCommand(
        node: ClientNode,
        request: Invoke.ConcreteCommandRequest<Specifier.ClusterLike>,
    ): Promise<unknown> {
        return InvokeResult.responseOfSingleCommand(node.interaction.invoke(invokeRequestOf({ commands: [request] })));
    }

    invokeWebRtcProviderCommand(args: {
        nodeId: NodeId;
        endpointId: EndpointNumber;
        commandName: SessionEstablishingCommandName;
        fields: Record<string, unknown>;
        sessionEstablishing?: (webRtcSessionId: number) => void;
    }): Promise<unknown> {
        return this.#providers.establish(args);
    }

    async removeTrackedWebRtcSession(
        webRtcSessionId: number,
        nodeId: NodeId,
        endpointId: EndpointNumber,
    ): Promise<void> {
        await this.#providers.removeTracked(webRtcSessionId, nodeId, endpointId);
    }

    async abandonWebRtcSession(webRtcSessionId: number, nodeId: NodeId, endpointId: EndpointNumber): Promise<void> {
        await this.#providers.abandon(webRtcSessionId, nodeId, endpointId);
    }

    /** @throws {ServerError} when the endpoint has no WebRTC Transport Provider */
    #providerEndpoint(nodeId: NodeId, endpointId: EndpointNumber): Endpoint {
        const { endpoints } = this.getNode(nodeId);
        if (!endpoints.has(endpointId)) {
            throw ServerError.invalidArguments(
                `Node ${this.#options.formatNode(nodeId)} has no endpoint ${endpointId}`,
            );
        }
        const endpoint = endpoints.for(endpointId);
        if (!endpoint.behaviors.has(WebRtcTransportProviderClient)) {
            throw ServerError.cameraNotSupported({ missingClusters: [WebRtcTransportProvider.id] });
        }
        return endpoint;
    }

    // --- Messages from the GUI ------------------------------------------------------------------------------------

    /**
     * Handles one `controllerCamera*` message. Its payload is `{ owner, args }`: `owner` names the admin page and
     * `args` are the arguments of the matterjs-server command, with `node_id` as a decimal string.
     */
    async handleMessage(command: CameraMessageCommand, message: unknown): Promise<CameraMessageResponse> {
        try {
            if (this.#state !== 'open') {
                throw ServerError.sdkStackError('The controller is stopping');
            }
            const { owner, args } = this.#parseMessage(command, message);
            const { result, afterResponse } = await this.#dispatch(command, owner, args);
            if (afterResponse !== undefined) {
                // The response goes out once this returns; the session's held events follow it.
                setImmediate(() => {
                    try {
                        afterResponse();
                    } catch (error) {
                        logger.warn('Failed to send the held camera events:', error);
                    }
                });
            }
            return { result: toGuiValue(result) };
        } catch (error) {
            if (error instanceof ServerError) {
                return { error: errorText(error), errorCode: error.code, details: error.message };
            }
            logger.warn(`Camera command ${command} failed:`, error);
            return {
                error: error instanceof Error ? error.message : String(error),
                errorCode: ServerErrorCode.SDKStackError,
            };
        }
    }

    #parseMessage(command: CameraMessageCommand, message: unknown): { owner: string; args: unknown } {
        if (typeof message !== 'object' || message === null) {
            throw ServerError.invalidArguments(`${command} requires an object with owner and args`);
        }
        const owner = 'owner' in message ? message.owner : undefined;
        if (!isCameraOwner(owner)) {
            throw ServerError.invalidArguments(
                `${command} requires owner to be a string of 1 to ${OWNER_MAX_LENGTH} characters`,
            );
        }
        return { owner, args: withNumericNodeId('args' in message ? message.args : undefined) };
    }

    async #dispatch(
        command: CameraMessageCommand,
        owner: string,
        args: unknown,
    ): Promise<{ result: unknown; afterResponse?: () => void }> {
        switch (CAMERA_MESSAGE_COMMANDS[command]) {
            case 'camera_get_capabilities': {
                const { nodeId, endpointId } = parseCapabilitiesArgs(args);
                return { result: toWireCapabilities(await this.#manager.getCapabilities(nodeId, endpointId)) };
            }
            case 'camera_start_stream':
                return this.#startStream(args, owner);
            case 'camera_stop_stream': {
                const { nodeId, endpointId, session } = parseStopStreamArgs(args);
                const ended =
                    'webRtcSessionId' in session
                        ? await this.#manager.stopStream(nodeId, endpointId, session.webRtcSessionId, owner)
                        : await this.#manager.stopStreamByClientKey(
                              nodeId,
                              endpointId,
                              owner,
                              session.clientSessionKey,
                          );
                return { result: { ended } };
            }
            case 'camera_snapshot': {
                const parsed = parseSnapshotArgs(args);
                const result = toWireSnapshotResult(await this.#manager.snapshot(parsed));
                logger.debug(
                    `camera_snapshot for node ${this.#options.formatNode(parsed.nodeId)} endpoint ${parsed.endpointId}: codec ${result.codec}, ${result.resolution.width}x${result.resolution.height}, degraded ${result.degraded}, stream ${result.stream_id}`,
                );
                return { result };
            }
            case 'camera_release_stream': {
                const { nodeId, endpointId, kind, streamId } = parseReleaseStreamArgs(args);
                await this.#manager.releaseStream({ nodeId, endpointId, kind, streamId });
                return { result: null };
            }
            case 'camera_provide_answer':
                return { result: await this.#signallingCommand(args, 'camera_provide_answer') };
            case 'camera_provide_ice_candidates':
                return { result: await this.#provideIceCandidates(args, owner) };
            case 'release_owner':
                await this.#manager.releaseConnection(owner);
                return { result: null };
        }
    }

    /** The session's events are held until the response is sent, so the page knows the session id first. */
    async #startStream(args: unknown, owner: string): Promise<{ result: unknown; afterResponse: () => void }> {
        const parsed = parseStartStreamArgs(args);
        const starting = this.#startingSessions.begin(parsed.nodeId, parsed.endpointId, parsed.clientSessionKey);
        try {
            const result = await this.#manager.startStream({
                nodeId: parsed.nodeId,
                endpointId: parsed.endpointId,
                connectionId: owner,
                streamUsage: parsed.streamUsage,
                sdp: parsed.sdp,
                video: parsed.video,
                audio: parsed.audio,
                iceServers: parsed.iceServers,
                iceTransportPolicy: parsed.iceTransportPolicy,
                metadataEnabled: parsed.metadataEnabled,
                allowEviction: parsed.allowEviction,
                talkback: parsed.talkback,
                sessionEstablishing: webRtcSessionId => starting.established(webRtcSessionId),
                ...(parsed.clientSessionKey === undefined ? {} : { clientSessionKey: parsed.clientSessionKey }),
            });
            const provide = this.#iceCandidatesProvider(parsed.nodeId, parsed.endpointId);
            const trackedSessionId = this.#trackedSessionId(parsed.nodeId, parsed.endpointId, owner);
            return {
                result: toWireStartStreamResult(result),
                afterResponse: () => starting.release(provide, trackedSessionId),
            };
        } catch (error) {
            starting.drop();
            throw error;
        }
    }

    async #signallingCommand(args: unknown, command: CameraSignallingCommandName): Promise<null> {
        const { nodeId, endpointId, commandName, payload } = parseSignallingArgs(args, command);
        const fields = toProviderCommandFields(
            commandName,
            payload,
            `node ${this.#options.formatNode(nodeId)} endpoint ${endpointId}`,
            command,
        );
        await this.invokeWebRtcSignallingCommand({ nodeId, endpointId, commandName, fields });
        return null;
    }

    /**
     * Answers once the candidates were sent; for a session still starting, after the start's response. Candidates
     * that do not fit one Matter message go out in several invokes, each tried; the command answers the first
     * failure. With a key, each invoke goes out only while the key still names the session, as for queued
     * candidates.
     */
    async #provideIceCandidates(args: unknown, owner: string): Promise<null> {
        const { nodeId, endpointId, session, candidates, fieldsFor } = parseIceCandidatesArgs(args);
        const provide = this.#iceCandidatesProvider(nodeId, endpointId);
        const provideAll = async (webRtcSessionId: number, throwIfRenamed: () => void): Promise<void> => {
            let failure: { error: unknown } | undefined;
            for (const send of iceCandidateSends(candidates, candidate => candidate)) {
                try {
                    throwIfRenamed();
                    await provide(fieldsFor(webRtcSessionId, send));
                } catch (error) {
                    failure ??= { error };
                }
            }
            if (failure !== undefined) {
                throw failure.error;
            }
        };
        if ('webRtcSessionId' in session) {
            await this.#inSessionOrder(nodeId, endpointId, session.webRtcSessionId, () =>
                provideAll(session.webRtcSessionId, () => {}),
            );
            return null;
        }
        const { clientSessionKey } = session;
        const queued = this.#startingSessions.queueCandidates(
            nodeId,
            endpointId,
            clientSessionKey,
            candidates,
            fieldsFor,
        );
        if (queued !== undefined) {
            await queued;
            return null;
        }
        const trackedSessionId = this.#trackedSessionId(nodeId, endpointId, owner);
        const webRtcSessionId = trackedSessionId(clientSessionKey);
        if (webRtcSessionId === undefined) {
            throw unknownClientSessionKey(clientSessionKey, nodeId, endpointId);
        }
        await this.#inSessionOrder(nodeId, endpointId, webRtcSessionId, () =>
            provideAll(webRtcSessionId, () => {
                if (trackedSessionId(clientSessionKey) !== webRtcSessionId) {
                    throw unknownClientSessionKey(clientSessionKey, nodeId, endpointId);
                }
            }),
        );
        return null;
    }

    /**
     * Runs `send` after the previous ICE send for the same open session settled, so the invokes of one command
     * are never interleaved with another command's and candidates reach the camera in the order the commands
     * came. Sends for other sessions are not held.
     */
    async #inSessionOrder(
        nodeId: NodeId,
        endpointId: EndpointNumber,
        webRtcSessionId: number,
        send: () => Promise<void>,
    ): Promise<void> {
        const key = `${nodeId}/${endpointId}/${webRtcSessionId}`;
        const previous = this.#openSessionIceSends.get(key);
        const current = (async (): Promise<void> => {
            await previous?.catch(() => {});
            await send();
        })();
        this.#openSessionIceSends.set(key, current);
        try {
            await current;
        } finally {
            if (this.#openSessionIceSends.get(key) === current) {
                this.#openSessionIceSends.delete(key);
            }
        }
    }

    #trackedSessionId(nodeId: NodeId, endpointId: EndpointNumber, owner: string) {
        return (clientSessionKey: string): number | undefined =>
            this.#manager.clientSessionId(nodeId, endpointId, owner, clientSessionKey);
    }

    #iceCandidatesProvider(nodeId: NodeId, endpointId: EndpointNumber) {
        return (fields: Record<string, unknown>): Promise<void> =>
            this.invokeWebRtcSignallingCommand({ nodeId, endpointId, commandName: 'ProvideIceCandidates', fields });
    }

    /** The session id is not checked against local records: the camera answers for ids it does not hold. */
    async invokeWebRtcSignallingCommand(args: {
        nodeId: NodeId;
        endpointId: EndpointNumber;
        commandName: 'ProvideAnswer' | 'ProvideIceCandidates';
        fields: Record<string, unknown>;
    }): Promise<void> {
        const { nodeId, endpointId, commandName, fields } = args;
        this.#providerEndpoint(nodeId, endpointId);
        await this.invokeCommand(this.getNode(nodeId), {
            endpoint: endpointId,
            cluster: WebRtcTransportProvider,
            command: commandName === 'ProvideAnswer' ? 'provideAnswer' : 'provideIceCandidates',
            fields,
        });
    }

    // --- Events to the GUI ----------------------------------------------------------------------------------------

    #send(event: CameraGuiEvent): void {
        if (this.#state === 'closed') {
            return;
        }
        this.#options.sendToGui(event);
    }

    /** Runs inside the requestor's event emit: nothing here may throw. */
    #webRtcCallback(data: WebRtcCallbackData): void {
        try {
            const nodeId = NodeId(BigInt(data.node_id));
            const endpointId = EndpointNumber(data.endpoint_id);
            // Resolved now: the id of a peer `End` is dropped right after this emit.
            const owner = this.#manager.signallingOwner(nodeId, endpointId, data.webrtc_session_id);
            const routed = {
                ...data,
                node_id: toGuiNodeId(data.node_id),
                ...(owner?.clientSessionKey === undefined ? {} : { client_session_key: owner.clientSessionKey }),
            };
            const send = (): void =>
                this.#send({
                    event: 'webrtc_callback',
                    ...(owner === undefined ? {} : { owner: owner.connectionId }),
                    data: routed,
                });
            if (!this.#startingSessions.hold(nodeId, endpointId, data.webrtc_session_id, send)) {
                send();
            }
            if (data.event_type === 'end') {
                // Deferred: a throw inside the emit would abort it for the other listeners.
                Promise.resolve()
                    .then(() =>
                        this.#manager.endedByPeer(nodeId, endpointId, data.webrtc_session_id, data.data?.reason),
                    )
                    .catch(error => logger.warn('Failed to drop the camera session a peer ended:', error));
            }
        } catch (error) {
            logger.warn('Failed to route a WebRTC callback:', error);
        }
    }

    #sessionEnded(ended: CameraSessionEnded): void {
        const event: CameraGuiEvent = {
            event: 'camera_session_ended',
            ...(ended.ownerId === undefined ? {} : { owner: ended.ownerId }),
            data: {
                node_id: toGuiNodeId(ended.nodeId),
                endpoint_id: ended.endpointId,
                webrtc_session_id: ended.webRtcSessionId,
                cause: ended.cause,
                ...(ended.reason === undefined ? {} : { reason: ended.reason }),
                ...(ended.clientSessionKey === undefined ? {} : { client_session_key: ended.clientSessionKey }),
                ...(ended.requestedBy === undefined ? {} : { requested_by: ended.requestedBy }),
            },
        };
        const send = (): void => this.#send(event);
        if (!this.#startingSessions.hold(ended.nodeId, ended.endpointId, ended.webRtcSessionId, send)) {
            send();
        }
    }

    #streamEvicted(evicted: CameraStreamEvicted): void {
        this.#send({
            event: 'camera_stream_evicted',
            data: {
                node_id: toGuiNodeId(evicted.nodeId),
                endpoint_id: evicted.endpointId,
                kind: evicted.kind,
                stream_id: evicted.streamId,
            },
        });
    }
}
