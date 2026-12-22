import { Bytes, createPromise, Logger, Observable, Seconds, Time, Timestamp } from '@matter/main';
import { MatterBle } from '@matter/main/protocol';
import type { BleGatewayClient, BleGatewayPacket, BleGattConnection } from '../../lib/ble-gateway-client';
import { BleProxyClientDisconnectedError } from './BleProxyConnection';
import type { BleProxyLink } from './BleProxyLink';
import {
    type BinaryFrame,
    BinaryFrameOpcode,
    BleProxyCommandError,
    type BleProxyCommandMap,
    type BleProxyCommandName,
    BleProxyErrorCode,
    type BleProxyErrorCodeValue,
    BleProxyEvent,
    type BleProxyEventName,
    type DeviceDiscoveredData,
} from './BleProxyProtocol';

const logger = Logger.get('BleGatewayLink');

const SCAN_SUBSCRIPTION = 'matter-commissioning';
/** At most one packet per device and second from the gateway during a scan. */
const SCAN_INTERVAL_MS = 1_000;
/** An unchanged advertisement is reported again after this time, so the scanner sees that the device is still there. */
const REPORT_INTERVAL = Seconds(30);
/** The gateway needs up to 10 s more to discover the services, together less than the 60 s of a proxy command. */
const DISCOVER_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 15_000;

interface GatewayConnection {
    readonly connection: BleGattConnection;
    /** Where the data frames go: the characteristic written last, as the proxy protocol defines it. */
    writeCharacteristic?: string;
}

type Commands = {
    readonly [C in BleProxyCommandName]: (
        args: BleProxyCommandMap[C]['args'],
    ) => Promise<BleProxyCommandMap[C]['result']>;
};

export function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * The ble-gateway adapter as a BLE proxy: the commands of the proxy protocol run through its message interface, on its
 * own Bluetooth controller or on a remote radio (the ioBroker app). Lives as long as the gateway instance runs.
 */
export class BleGatewayLink implements BleProxyLink {
    readonly id: string;
    readonly #client: BleGatewayClient;
    readonly #connections = new Map<number, GatewayConnection>();
    /** What was last reported for each address in the running scan. */
    readonly #reported = new Map<string, { content: string; at: Timestamp }>();
    /** Rejects the commands still waiting for the gateway, see {@link close}. */
    readonly #abortWaiting = new Set<(error: Error) => void>();
    #nextHandle = 1;
    #connected = true;
    #scanning = false;

    readonly binaryFrameReceived = new Observable<[frame: BinaryFrame]>();
    readonly eventReceived = new Observable<[event: BleProxyEventName, data: Record<string, unknown>]>();
    readonly closed = new Observable<[]>();

    constructor(client: BleGatewayClient, gateway: string) {
        this.#client = client;
        this.id = gateway;
    }

    get connected(): boolean {
        return this.#connected;
    }

    async sendCommand<C extends BleProxyCommandName>(
        command: C,
        ...rest: BleProxyCommandMap[C]['args'] extends undefined ? [] : [args: BleProxyCommandMap[C]['args']]
    ): Promise<BleProxyCommandMap[C]['result']> {
        this.#throwIfClosed();
        const { promise: closed, rejecter } = createPromise<never>();
        this.#abortWaiting.add(rejecter);
        try {
            return await Promise.race([this.#commands[command](rest[0]), closed]);
        } finally {
            this.#abortWaiting.delete(rejecter);
        }
    }

    /** Frames of one connection reach the device in the order of the calls: the gateway runs its operations in turn. */
    sendBinaryFrame(opcode: number, connectionHandle: number, payload: Uint8Array): void {
        this.#throwIfClosed();
        const entry = this.#connections.get(connectionHandle);
        if (opcode !== BinaryFrameOpcode.WriteData || entry?.writeCharacteristic === undefined) {
            logger.debug(`[${this.id}] Dropped a frame for handle ${connectionHandle}`);
            return;
        }
        entry.connection.write(entry.writeCharacteristic, Buffer.from(payload)).catch(error => {
            // The device misses this part from now on, so the session on this connection can not go on
            if (this.#connections.has(connectionHandle)) {
                logger.warn(`[${this.id}] Writing to ${entry.connection.address} failed: ${messageOf(error)}`);
                this.#release(entry.connection);
                this.#connectionLost(connectionHandle, 'write failed');
            }
        });
    }

    /** Commands that still wait for the gateway fail at once, a connect for example would wait up to 45 s. */
    close(): void {
        if (!this.#connected) {
            return;
        }
        this.#connected = false;
        for (const abort of [...this.#abortWaiting]) {
            abort(new BleProxyClientDisconnectedError(`The connection to ${this.id} ended before it answered`));
        }
        if (this.#scanning) {
            void this.#client.unsubscribe(SCAN_SUBSCRIPTION);
        }
        for (const { connection } of this.#connections.values()) {
            this.#release(connection);
        }
        this.#connections.clear();
        this.closed.emit();
    }

    readonly #commands: Commands = {
        start_scan: async ({ service_uuids: serviceUuids }) => {
            this.#reported.clear();
            this.#scanning = true;
            await this.#client.subscribe(
                SCAN_SUBSCRIPTION,
                { serviceUuids },
                packet => this.#handlePacket(packet),
                SCAN_INTERVAL_MS,
            );
        },

        stop_scan: () => {
            this.#scanning = false;
            return this.#client.unsubscribe(SCAN_SUBSCRIPTION);
        },

        connect: async ({ address }) => {
            let connection: BleGattConnection;
            try {
                connection = await this.#client.gattConnect(address, {
                    discoverTimeoutMs: DISCOVER_TIMEOUT_MS,
                    connectTimeoutMs: CONNECT_TIMEOUT_MS,
                    mtu: MatterBle.MAXIMUM_ATT_MTU,
                    writeAndSubscribe: true,
                });
            } catch (error) {
                throw new BleProxyCommandError(BleProxyErrorCode.ConnectionFailed, messageOf(error));
            }
            if (!this.#connected) {
                this.#release(connection);
                this.#throwIfClosed();
            }
            const handle = this.#nextHandle;
            this.#nextHandle = (handle % 0xffff) + 1;
            this.#connections.set(handle, { connection });
            connection.onDisconnect(reason => this.#connectionLost(handle, reason));
            logger.info(`[${this.id}] Connected to ${address} through radio "${connection.radio}"`);
            return { connection_handle: handle, mtu: connection.mtu };
        },

        disconnect: async ({ connection_handle: handle }) => {
            const { connection } = this.#connection(handle);
            this.#connections.delete(handle);
            await connection.disconnect();
        },

        discover_services: ({ connection_handle: handle }) => {
            const uuids = new Set(this.#connection(handle).connection.characteristics.map(c => c.serviceUuid));
            return Promise.resolve({ services: [...uuids].map(uuid => ({ uuid })) });
        },

        discover_characteristics: ({ connection_handle: handle, service_uuid: serviceUuid }) =>
            Promise.resolve({
                characteristics: this.#connection(handle)
                    .connection.characteristics.filter(c => c.serviceUuid === serviceUuid)
                    .map(({ uuid, properties }) => ({ uuid, properties })),
            }),

        read_characteristic: async ({ connection_handle: handle, characteristic_uuid: uuid }) => {
            const { connection } = this.#connection(handle);
            const value = await this.#run(handle, BleProxyErrorCode.ReadFailed, () => connection.read(uuid));
            return { value: value.toString('base64') };
        },

        write_characteristic: async ({ connection_handle: handle, characteristic_uuid: uuid, value, response }) => {
            const entry = this.#connection(handle);
            await this.#run(handle, BleProxyErrorCode.WriteFailed, () =>
                entry.connection.write(uuid, Buffer.from(value, 'base64'), !response),
            );
            entry.writeCharacteristic = uuid;
        },

        subscribe_characteristic: ({ connection_handle: handle, characteristic_uuid: uuid }) => {
            const { connection } = this.#connection(handle);
            return this.#run(handle, BleProxyErrorCode.SubscribeFailed, () =>
                connection.subscribe(uuid, data => this.#handleNotification(handle, data)),
            );
        },

        // One command for the gateway as well: two would put the message bus between the write and the subscription,
        // and the device answers the BTP handshake request without waiting for that.
        write_and_subscribe: async args => {
            const { connection_handle: handle, write_uuid: writeUuid } = args;
            const entry = this.#connection(handle);
            entry.writeCharacteristic = writeUuid;
            await this.#run(handle, BleProxyErrorCode.WriteFailed, () =>
                entry.connection.writeAndSubscribe(
                    writeUuid,
                    Buffer.from(args.write_value, 'base64'),
                    args.subscribe_uuid,
                    data => this.#handleNotification(handle, data),
                    { withoutResponse: !args.write_response },
                ),
            );
        },

        unsubscribe_characteristic: ({ connection_handle: handle, characteristic_uuid: uuid }) => {
            const { connection } = this.#connection(handle);
            return this.#run(handle, BleProxyErrorCode.InternalError, () => connection.unsubscribe(uuid));
        },

        // The MTU is negotiated when the gateway connects
        request_mtu: ({ connection_handle: handle }) =>
            Promise.resolve({ mtu: this.#connection(handle).connection.mtu }),
    };

    #throwIfClosed(): void {
        if (!this.#connected) {
            throw new BleProxyClientDisconnectedError(`${this.id} is not running`);
        }
    }

    #connection(handle: number): GatewayConnection {
        const entry = this.#connections.get(handle);
        if (entry === undefined) {
            throw new BleProxyCommandError(BleProxyErrorCode.NotConnected, `No connection with handle ${handle}`);
        }
        return entry;
    }

    async #run<T>(handle: number, code: BleProxyErrorCodeValue, operation: () => Promise<T>): Promise<T> {
        try {
            return await operation();
        } catch (error) {
            const lost = !this.#connections.has(handle);
            throw new BleProxyCommandError(lost ? BleProxyErrorCode.NotConnected : code, messageOf(error));
        }
    }

    #release(connection: BleGattConnection): void {
        connection.disconnect().catch(error => logger.debug(`[${this.id}] Error on disconnect:`, error));
    }

    #connectionLost(handle: number, reason: string): void {
        if (this.#connections.delete(handle)) {
            this.eventReceived.emit(BleProxyEvent.Disconnected, { connection_handle: handle, reason });
        }
    }

    #handleNotification(connectionHandle: number, payload: Uint8Array): void {
        if (!this.#connections.has(connectionHandle)) {
            return;
        }
        // Called by the message handler of the adapter, which must not fail
        try {
            this.binaryFrameReceived.emit({ opcode: BinaryFrameOpcode.Notification, connectionHandle, payload });
        } catch (error) {
            logger.warn(`[${this.id}] Error handling a notification:`, error);
        }
    }

    #handlePacket(packet: BleGatewayPacket): void {
        if (!this.#connected) {
            return;
        }
        const serviceData = packet.serviceData ?? [];
        const connectable = packet.connectable !== false; // a radio may not know it
        const content = `${connectable}|${serviceData.map(({ uuid, data }) => `${uuid}=${Bytes.toHex(data)}`).join('|')}`;
        const last = this.#reported.get(packet.address);
        const now = Time.nowUs;
        if (last !== undefined && last.content === content && Timestamp.delta(last.at, now) < REPORT_INTERVAL) {
            return;
        }
        this.#reported.set(packet.address, { content, at: now });
        const discovered: DeviceDiscoveredData = {
            address: packet.address,
            name: packet.localName,
            rssi: packet.rssi,
            connectable,
            service_data: Object.fromEntries(serviceData.map(({ uuid, data }) => [uuid, data.toString('base64')])),
            service_uuids: packet.serviceUuids,
        };
        try {
            this.eventReceived.emit(BleProxyEvent.DeviceDiscovered, { ...discovered });
        } catch (error) {
            logger.warn(`[${this.id}] Error handling an advertisement:`, error);
        }
    }
}
