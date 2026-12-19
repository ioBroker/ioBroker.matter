import { expect } from 'chai';
import {
    Crypto,
    Endpoint,
    EndpointNumber,
    Entropy,
    Environment,
    FabricIndex,
    MockCrypto,
    MockStorageService,
    Network,
    NetworkSimulator,
    NodeId,
    ServerNode,
} from '@matter/main';
import { WebRtcTransportRequestorServer } from '@matter/main/behaviors/web-rtc-transport-requestor';
import { Status, StatusResponseError, StreamUsage } from '@matter/main/types';
import type { CameraGuiEvent } from '../../src/ioBrokerTypes';
import {
    CameraControllerEndpoint,
    CameraService,
    isCameraMessageCommand,
    toGuiValue,
    type CameraMessageResponse,
    type CameraServiceOptions,
} from '../../src/matter/camera/CameraService';
import type { CameraDeviceIo, CameraState } from '../../src/matter/camera/CameraStreamManager';
import { ServerError, ServerErrorCode } from '../../src/matter/camera/ServerError';
import {
    ICE_CANDIDATE_FRAMING_BYTES,
    ICE_CANDIDATES_BYTE_BUDGET,
} from '../../src/matter/camera/startingSessionSignalling';
import { ENDPOINT, NODE, STATE, VIDEO_OFFER } from './cameraStreamManager.test';
import { MockTime } from './mockTime';

interface Invoked {
    command: string;
    fields: Record<string, unknown>;
}

/** A camera that answers every allocation and offer; `respond` can answer a command first. */
function fakeCamera(
    state: CameraState,
    respond?: (invoked: Invoked) => unknown,
): { io: CameraDeviceIo; invoked: Invoked[] } {
    const invoked = new Array<Invoked>();
    let nextSessionId = 42;
    const io: CameraDeviceIo = {
        readCameraState: async () => state,
        readWebRtcSessions: async () => [],
        abandonSession: async () => {},
        missingCameraClusters: async () => [],
        invoke: async args => {
            const entry = { command: args.command, fields: args.fields };
            invoked.push(entry);
            const answer = respond?.(entry);
            if (answer !== undefined) {
                return answer;
            }
            switch (args.command) {
                case 'videoStreamAllocate':
                    return { videoStreamId: 9 };
                case 'provideOffer': {
                    const webRtcSessionId = nextSessionId++;
                    args.sessionEstablishing?.(webRtcSessionId);
                    return { webRtcSessionId };
                }
            }
            return undefined;
        },
    };
    return { io, invoked };
}

async function requestorNode(): Promise<{ node: ServerNode; requestor: Endpoint<CameraControllerEndpoint> }> {
    MockTime.reset();
    const env = new Environment('camera-service-test');
    const crypto = MockCrypto();
    env.set(Entropy, crypto);
    env.set(Crypto, crypto);
    new MockStorageService(env);
    env.set(Network, new NetworkSimulator().addHost(0x81));
    const node = new ServerNode(ServerNode.RootEndpoint, { environment: env });
    const requestor = await node.add(new Endpoint(CameraControllerEndpoint, { id: 'camera-controller' }));
    await node.start();
    if (!node.lifecycle.isOnline) {
        await node.lifecycle.online;
    }
    return { node, requestor };
}

const LOCAL_NODE = NodeId(100);

/** Records the candidates of every `ProvideIceCandidates` invoke instead of sending it to a node. */
class SignallingRecorder extends CameraService {
    readonly sends = new Array<unknown[]>();
    onInvoke: (index: number) => void | Promise<void> = () => {};

    override async invokeWebRtcSignallingCommand(
        args: Parameters<CameraService['invokeWebRtcSignallingCommand']>[0],
    ): Promise<void> {
        const carried = args.fields.iceCandidates;
        this.sends.push(Array.isArray(carried) ? carried : []);
        await this.onInvoke(this.sends.length - 1);
    }

    /** The `candidate` string of every candidate sent, in send order. */
    get order(): string[] {
        return this.sends
            .flat()
            .map(entry =>
                typeof entry === 'object' && entry !== null && 'candidate' in entry ? String(entry.candidate) : '',
            );
    }
}
const FABRIC = FabricIndex(1);

describe('CameraService', () => {
    let node: ServerNode;
    let requestor: Endpoint<CameraControllerEndpoint>;
    let events: CameraGuiEvent[];

    beforeEach(async () => {
        ({ node, requestor } = await requestorNode());
        events = new Array<CameraGuiEvent>();
    });

    afterEach(async () => {
        try {
            await node.close();
        } finally {
            MockTime.disable();
        }
    });

    function serviceOptions(io?: CameraDeviceIo): CameraServiceOptions {
        return {
            requestor,
            fabricIndex: FABRIC,
            localNodeId: () => LOCAL_NODE,
            node: () => undefined,
            syncTime: async () => {},
            formatNode: nodeId => String(nodeId),
            sendToGui: event => {
                events.push(event);
            },
            ...(io === undefined ? {} : { deviceIo: io }),
        };
    }

    function serviceWith(io?: CameraDeviceIo): CameraService {
        return new CameraService(serviceOptions(io));
    }

    function startStream(service: CameraService, owner: string, key: string): Promise<CameraMessageResponse> {
        return service.handleMessage('controllerCameraStartStream', {
            owner,
            args: {
                node_id: String(NODE),
                endpoint_id: ENDPOINT,
                stream_usage: 'LiveView',
                sdp: VIDEO_OFFER,
                video: {},
                audio: false,
                client_session_key: key,
            },
        });
    }

    function sessionIdOf(response: CameraMessageResponse): unknown {
        if (!('result' in response) || typeof response.result !== 'object' || response.result === null) {
            throw new Error(`no result: ${JSON.stringify(response)}`);
        }
        return 'webrtc_session_id' in response.result ? response.result.webrtc_session_id : undefined;
    }

    /** The response of a start goes out first; the session's held events follow on the next turn. */
    async function heldEventsSent(): Promise<void> {
        await new Promise(resolve => setImmediate(resolve));
    }

    function endSessionsOf(invoked: Invoked[]): unknown[] {
        return invoked.filter(entry => entry.command === 'endSession').map(entry => entry.fields.webRtcSessionId);
    }

    describe('toGuiValue', () => {
        it('turns a bigint into a number while it is exact, and into a decimal string beyond', () => {
            expect(toGuiValue(42n)).to.equal(42);
            expect(toGuiValue(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).to.equal('9007199254740992');
            expect(toGuiValue(18446744073709551615n)).to.equal('18446744073709551615');
        });

        it('converts nested objects and lists, and leaves other values as they are', () => {
            expect(
                toGuiValue({ node_id: 5n, list: [1n, 'a', null], nested: { flag: true, missing: undefined } }),
            ).to.deep.equal({ node_id: 5, list: [1, 'a', null], nested: { flag: true, missing: undefined } });
        });
    });

    describe('isCameraMessageCommand', () => {
        it('accepts the camera messages and nothing else', () => {
            expect(isCameraMessageCommand('controllerCameraStartStream')).to.equal(true);
            expect(isCameraMessageCommand('controllerCameraProvideIceCandidates')).to.equal(true);
            expect(isCameraMessageCommand('controllerCameraReleaseOwner')).to.equal(true);
            expect(isCameraMessageCommand('controllerCamera')).to.equal(false);
            expect(isCameraMessageCommand('controllerIdentify')).to.equal(false);
        });
    });

    describe('handleMessage', () => {
        it('refuses a message without an owner', async () => {
            const response = await serviceWith().handleMessage('controllerCameraGetCapabilities', {
                args: { node_id: '1', endpoint_id: 1 },
            });
            expect(response).to.include({ errorCode: ServerErrorCode.InvalidArguments });
        });

        it('refuses an owner longer than one admin page id needs', async () => {
            const response = await serviceWith().handleMessage('controllerCameraGetCapabilities', {
                owner: 'x'.repeat(65),
                args: { node_id: '1', endpoint_id: 1 },
            });
            expect(response).to.include({ errorCode: ServerErrorCode.InvalidArguments });
        });

        it('reports a node the controller does not know, with the node id given as a decimal string', async () => {
            const response = await serviceWith().handleMessage('controllerCameraGetCapabilities', {
                owner: 'gui-test',
                args: { node_id: '9007199254740993', endpoint_id: 1 },
            });
            expect(response).to.include({ errorCode: ServerErrorCode.NodeNotExists });
        });

        it('answers with the camera error, its text taken from the JSON details', async () => {
            const { io } = fakeCamera(STATE);
            io.readCameraState = async () => {
                throw ServerError.cameraNotSupported({ missingClusters: [0x0553] });
            };
            const response = await serviceWith(io).handleMessage('controllerCameraGetCapabilities', {
                owner: 'gui-test',
                args: { node_id: String(NODE), endpoint_id: ENDPOINT },
            });
            if (!('error' in response)) {
                throw new Error('expected an error');
            }
            expect(response.errorCode).to.equal(ServerErrorCode.CameraNotSupported);
            expect(response.details).to.be.a('string');
            expect(JSON.parse(response.details ?? '')).to.include({ message: response.error });
            expect(response.error).to.not.include('{');
        });

        it('answers any other failure as a stack error with its message', async () => {
            const { io } = fakeCamera(STATE);
            io.readCameraState = async () => {
                throw new Error('read failed');
            };
            const response = await serviceWith(io).handleMessage('controllerCameraGetCapabilities', {
                owner: 'gui-test',
                args: { node_id: String(NODE), endpoint_id: ENDPOINT },
            });
            expect(response).to.deep.equal({ error: 'read failed', errorCode: ServerErrorCode.SDKStackError });
        });

        it('starts nothing while it closes (characterization)', async () => {
            const { io, invoked } = fakeCamera(STATE);
            const service = serviceWith(io);
            const closing = service.close();
            const response = await startStream(service, 'gui-a', 'gui-a-1');
            await closing;
            expect(response).to.include({ errorCode: ServerErrorCode.SDKStackError });
            expect(invoked).to.deep.equal([]);
        });

        it('starts nothing once closed', async () => {
            const { io, invoked } = fakeCamera(STATE);
            const service = serviceWith(io);
            await service.close();
            const response = await startStream(service, 'gui-a', 'gui-a-1');
            expect(response).to.include({ errorCode: ServerErrorCode.SDKStackError });
            expect(invoked).to.deep.equal([]);
        });
    });

    describe('candidates for an open session', () => {
        const OWNER = 'gui-a';
        const KEY = 'gui-a-1';
        const iceCandidates = Array.from({ length: 12 }, (_, index) => ({
            candidate: `candidate:${index}`.padEnd(150, 'x'),
            sdpMid: '0',
            sdpMLineIndex: 0,
        }));

        async function openSession(): Promise<{ service: SignallingRecorder; webRtcSessionId: unknown }> {
            const { io } = fakeCamera(STATE);
            const service = new SignallingRecorder(serviceOptions(io));
            const started = await startStream(service, OWNER, KEY);
            await heldEventsSent();
            return { service, webRtcSessionId: sessionIdOf(started) };
        }

        function provide(
            service: CameraService,
            session: { client_session_key: string } | { webrtc_session_id: unknown },
            list: ReadonlyArray<unknown> = iceCandidates,
        ): Promise<CameraMessageResponse> {
            return service.handleMessage('controllerCameraProvideIceCandidates', {
                owner: OWNER,
                args: { node_id: String(NODE), endpoint_id: ENDPOINT, ...session, ice_candidates: list },
            });
        }

        it('splits candidates named by id into invokes that each fit the byte budget, in order', async () => {
            const { service, webRtcSessionId } = await openSession();
            const response = await provide(service, { webrtc_session_id: webRtcSessionId });
            expect(response).to.deep.equal({ result: null });
            expect(service.sends.length).to.be.greaterThan(1);
            for (const send of service.sends) {
                // Each entry costs its framing plus its candidate and sdpMid bytes.
                expect(send.length * (ICE_CANDIDATE_FRAMING_BYTES + 151)).to.be.at.most(ICE_CANDIDATES_BYTE_BUDGET);
            }
            expect(service.sends.flat()).to.deep.equal(
                iceCandidates.map(({ candidate, sdpMid, sdpMLineIndex }) => ({
                    candidate,
                    sdpMid,
                    sdpmLineIndex: sdpMLineIndex,
                })),
            );
        });

        it("sends a later command's candidates after every invoke of an earlier one", async () => {
            const { service } = await openSession();
            let openGate = (): void => {};
            const gate = new Promise<void>(resolve => {
                openGate = resolve;
            });
            service.onInvoke = async index => {
                if (index === 0) {
                    await gate;
                }
            };
            const first = provide(service, { client_session_key: KEY });
            const later = provide(service, { client_session_key: KEY }, [
                { candidate: 'late', sdpMid: '0', sdpMLineIndex: 0 },
            ]);
            await new Promise(resolve => setTimeout(resolve, 10));
            openGate();
            await Promise.all([first, later]);
            expect(service.order.at(-1)).to.equal('late');
            expect(service.order).to.have.length(iceCandidates.length + 1);
        });

        it('splits candidates named by key into several invokes, every candidate once', async () => {
            const { service } = await openSession();
            const response = await provide(service, { client_session_key: KEY });
            expect(response).to.deep.equal({ result: null });
            expect(service.sends.length).to.be.greaterThan(1);
            expect(service.sends.flat()).to.have.length(iceCandidates.length);
        });

        it('tries every invoke after a refused one and answers the first refusal', async () => {
            const { service } = await openSession();
            service.onInvoke = index => {
                if (index === 0) {
                    throw new Error('first refused');
                }
            };
            const response = await provide(service, { client_session_key: KEY });
            expect(response).to.include({ error: 'first refused' });
            expect(service.sends.flat()).to.have.length(iceCandidates.length);
        });

        it('sends no further invoke once the key no longer names the session', async () => {
            const { service } = await openSession();
            service.onInvoke = async index => {
                if (index === 0) {
                    await service.handleMessage('controllerCameraStopStream', {
                        owner: OWNER,
                        args: { node_id: String(NODE), endpoint_id: ENDPOINT, client_session_key: KEY },
                    });
                }
            };
            const response = await provide(service, { client_session_key: KEY });
            expect(service.sends).to.have.length(1);
            expect(response).to.include({ errorCode: ServerErrorCode.InvalidArguments });
            if (!('error' in response)) {
                throw new Error('expected an error');
            }
            expect(response.error).to.contain(`client_session_key "${KEY}" names no session`);
        });
    });

    describe('events to the GUI', () => {
        it('forwards the signalling of a camera once initialized, with the node id as a number', async () => {
            const service = serviceWith();
            const session = {
                id: 7,
                peerNodeId: NodeId(42n),
                peerEndpointId: EndpointNumber(1),
                streamUsage: StreamUsage.LiveView,
                metadataEnabled: false,
                videoStreams: [10],
                fabricIndex: FABRIC,
            };
            const answer = async (): Promise<void> =>
                await requestor.act(async agent => {
                    const server = agent.get(WebRtcTransportRequestorServer);
                    await server.upsertSession(session);
                    server.events.answer.emit(session, 'v=0');
                });

            await answer();
            expect(events).to.deep.equal([]);

            await service.initialize();
            await answer();
            expect(events).to.deep.equal([
                {
                    event: 'webrtc_callback',
                    data: {
                        event_type: 'answer',
                        webrtc_session_id: 7,
                        node_id: 42,
                        endpoint_id: 1,
                        fabric_index: 1,
                        data: { sdp: 'v=0' },
                    },
                },
            ]);
        });

        it("sends the end of a removed node's session to the page that owns it", async () => {
            const { io } = fakeCamera(STATE);
            const service = serviceWith(io);
            await service.initialize();
            const started = await startStream(service, 'gui-a', 'gui-a-1');
            await heldEventsSent();

            service.nodeRemoved(NODE);

            expect(events).to.deep.equal([
                {
                    event: 'camera_session_ended',
                    owner: 'gui-a',
                    data: {
                        node_id: 5,
                        endpoint_id: 1,
                        webrtc_session_id: sessionIdOf(started),
                        cause: 'node_removed',
                        client_session_key: 'gui-a-1',
                    },
                },
            ]);
        });

        it('tells every page about a stream it evicted to make room', async () => {
            const foreignSnapshot = {
                snapshotStreamId: 6,
                overlays: { watermarkEnabled: undefined, osdEnabled: undefined },
                imageCodec: 0,
                minResolution: { width: 1920, height: 1080 },
                maxResolution: { width: 1920, height: 1080 },
                quality: 90,
                referenceCount: 0,
                frameRate: 1,
                encodedPixels: true,
                hardwareEncoder: true,
            };
            let freed = false;
            const { io } = fakeCamera({ ...STATE, allocatedSnapshotStreams: [foreignSnapshot] }, invoked => {
                if (invoked.command === 'snapshotStreamDeallocate') {
                    freed = true;
                }
                if (invoked.command === 'videoStreamAllocate' && !freed) {
                    throw StatusResponseError.create(Status.ResourceExhausted);
                }
                return undefined;
            });
            const service = serviceWith(io);
            await service.initialize();

            const started = await startStream(service, 'gui-a', 'gui-a-1');

            expect(started).to.have.property('result');
            expect(events).to.deep.equal([
                {
                    event: 'camera_stream_evicted',
                    data: { node_id: 5, endpoint_id: 1, kind: 'snapshot', stream_id: 6 },
                },
            ]);
        });

        it('sends nothing once closed', async () => {
            const { io } = fakeCamera(STATE);
            const service = serviceWith(io);
            await service.initialize();
            await startStream(service, 'gui-a', 'gui-a-1');
            await heldEventsSent();
            await service.close();
            events.length = 0;

            service.nodeRemoved(NODE);
            await requestor.act(agent =>
                agent.get(WebRtcTransportRequestorServer).events.end.emit(
                    {
                        id: 50,
                        peerNodeId: NODE,
                        peerEndpointId: ENDPOINT,
                        streamUsage: StreamUsage.LiveView,
                        metadataEnabled: false,
                        fabricIndex: FABRIC,
                    },
                    0,
                ),
            );

            expect(events).to.deep.equal([]);
        });
    });

    describe('releasing the sessions of a page', () => {
        it('ends only the sessions of the page that went away', async () => {
            const { io, invoked } = fakeCamera(STATE);
            const service = serviceWith(io);
            const first = await startStream(service, 'gui-a', 'gui-a-1');
            const second = await startStream(service, 'gui-b', 'gui-b-1');

            await service.releaseSessions('gui-a');

            expect(endSessionsOf(invoked)).to.deep.equal([sessionIdOf(first)]);
            await service.releaseSessions('gui-b');
            expect(endSessionsOf(invoked)).to.deep.equal([sessionIdOf(first), sessionIdOf(second)]);
        });

        it('ends the sessions of every page on close and tells each owning page first', async () => {
            const { io, invoked } = fakeCamera(STATE);
            const service = serviceWith(io);
            const first = await startStream(service, 'gui-a', 'gui-a-1');
            const second = await startStream(service, 'gui-b', 'gui-b-1');
            await heldEventsSent();

            await service.close();

            expect(endSessionsOf(invoked)).to.have.members([sessionIdOf(first), sessionIdOf(second)]);
            expect(
                events.map(event => (event.event === 'camera_session_ended' ? [event.owner, event.data.cause] : [])),
            ).to.have.deep.members([
                ['gui-a', 'released'],
                ['gui-b', 'released'],
            ]);
        });

        it('tells the page whose sessions the adapter released', async () => {
            const { io } = fakeCamera(STATE);
            const service = serviceWith(io);
            const first = await startStream(service, 'gui-a', 'gui-a-1');
            await startStream(service, 'gui-b', 'gui-b-1');
            await heldEventsSent();

            await service.releaseSessions('gui-a');

            expect(events).to.deep.equal([
                {
                    event: 'camera_session_ended',
                    owner: 'gui-a',
                    data: {
                        node_id: 5,
                        endpoint_id: 1,
                        webrtc_session_id: sessionIdOf(first),
                        cause: 'released',
                        client_session_key: 'gui-a-1',
                    },
                },
            ]);
        });

        it('ends the sessions of the page that sends release_owner', async () => {
            const { io, invoked } = fakeCamera(STATE);
            const service = serviceWith(io);
            const first = await startStream(service, 'gui-a', 'gui-a-1');
            await startStream(service, 'gui-b', 'gui-b-1');

            const response = await service.handleMessage('controllerCameraReleaseOwner', { owner: 'gui-a', args: {} });

            expect(response).to.deep.equal({ result: null });
            expect(endSessionsOf(invoked)).to.deep.equal([sessionIdOf(first)]);
        });
    });
});
