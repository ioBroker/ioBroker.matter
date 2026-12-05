import { deepStrictEqual, strictEqual } from 'node:assert';
import type { Endpoint } from '@matter/main';
import {
    type CameraControllerEndpoint,
    CameraService,
    type CameraGuiEvent,
    isCameraMessageCommand,
    toGuiValue,
} from '../../src/matter/camera/CameraService';
import { ServerErrorCode } from '../../src/matter/camera/ServerError';

/** A service without a controller behind it: enough for what is answered before a node is reached. */
function detachedService(): { service: CameraService; events: CameraGuiEvent[] } {
    const events = new Array<CameraGuiEvent>();
    const service = new CameraService({
        requestor: {} as Endpoint<CameraControllerEndpoint>,
        fabricIndex: 1 as never,
        localNodeId: () => 1n as never,
        node: () => undefined,
        syncTime: async () => {},
        formatNode: nodeId => String(nodeId),
        sendToGui: async event => {
            events.push(event);
        },
    });
    return { service, events };
}

describe('CameraService', () => {
    describe('toGuiValue', () => {
        it('turns a bigint into a number while it is exact, and into a decimal string beyond', () => {
            strictEqual(toGuiValue(42n), 42);
            strictEqual(toGuiValue(BigInt(Number.MAX_SAFE_INTEGER) + 1n), '9007199254740992');
            strictEqual(toGuiValue(18446744073709551615n), '18446744073709551615');
        });

        it('converts nested objects and lists, and leaves other values as they are', () => {
            deepStrictEqual(
                toGuiValue({ node_id: 5n, list: [1n, 'a', null], nested: { flag: true, missing: undefined } }),
                { node_id: 5, list: [1, 'a', null], nested: { flag: true, missing: undefined } },
            );
        });
    });

    describe('isCameraMessageCommand', () => {
        it('accepts the camera messages and nothing else', () => {
            strictEqual(isCameraMessageCommand('controllerCameraStartStream'), true);
            strictEqual(isCameraMessageCommand('controllerCameraProvideIceCandidates'), true);
            strictEqual(isCameraMessageCommand('controllerCamera'), false);
            strictEqual(isCameraMessageCommand('controllerIdentify'), false);
        });
    });

    describe('handleMessage', () => {
        it('refuses a message without an owner', async () => {
            const { service } = detachedService();
            const response = await service.handleMessage('controllerCameraGetCapabilities', {
                args: { node_id: '1', endpoint_id: 1 },
            });
            strictEqual('errorCode' in response && response.errorCode, ServerErrorCode.InvalidArguments);
        });

        it('refuses an owner longer than one admin page id needs', async () => {
            const { service } = detachedService();
            const response = await service.handleMessage('controllerCameraGetCapabilities', {
                owner: 'x'.repeat(65),
                args: { node_id: '1', endpoint_id: 1 },
            });
            strictEqual('errorCode' in response && response.errorCode, ServerErrorCode.InvalidArguments);
        });

        it('reports a node the controller does not know, with the node id given as a decimal string', async () => {
            const { service } = detachedService();
            const response = await service.handleMessage('controllerCameraGetCapabilities', {
                owner: 'gui-test',
                args: { node_id: '9007199254740993', endpoint_id: 1 },
            });
            strictEqual('errorCode' in response && response.errorCode, ServerErrorCode.NodeNotExists);
        });

        it('answers nothing once closed', async () => {
            const { service, events } = detachedService();
            await service.close();
            const response = await service.handleMessage('controllerCameraGetCapabilities', {
                owner: 'gui-test',
                args: { node_id: '1', endpoint_id: 1 },
            });
            strictEqual('errorCode' in response && response.errorCode, ServerErrorCode.SDKStackError);
            deepStrictEqual(events, []);
        });
    });
});
