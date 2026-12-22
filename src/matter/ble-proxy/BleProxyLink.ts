import type { Observable } from '@matter/main';
import type { BinaryFrame, BleProxyCommandMap, BleProxyCommandName, BleProxyEventName } from './BleProxyProtocol';

/**
 * One BLE proxy the controller works through: a client of the `/ble` WebSocket ({@link BleProxyConnection}) or the
 * ble-gateway adapter ({@link BleGatewayLink}). Commands, events and frames are those of the BLE proxy protocol.
 */
export interface BleProxyLink {
    /** For the log. */
    readonly id: string;
    readonly connected: boolean;
    readonly binaryFrameReceived: Observable<[frame: BinaryFrame]>;
    readonly eventReceived: Observable<[event: BleProxyEventName, data: Record<string, unknown>]>;
    /** Emitted once when the link is gone. */
    readonly closed: Observable<[]>;

    /**
     * @throws {BleProxyCommandError} when the proxy answers with an error
     */
    sendCommand<C extends BleProxyCommandName>(
        command: C,
        ...rest: BleProxyCommandMap[C]['args'] extends undefined ? [] : [args: BleProxyCommandMap[C]['args']]
    ): Promise<BleProxyCommandMap[C]['result']>;
    sendBinaryFrame(opcode: number, connectionHandle: number, payload: Uint8Array): void;
    close(): void;
}
