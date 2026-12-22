import type { BleGatewayAdapter } from '../../src/matter/ble-proxy/BleGatewayBackend';
import { MATTER_SERVICE, type SimulatedMatterPeripheral } from './simulatedMatterPeripheral';

type Callback = (result: unknown) => void;
interface Payload {
    [key: string]: any;
}

const GATEWAY = 'ble-gateway.0';
const ALIVE = `system.adapter.${GATEWAY}.alive`;

/**
 * The message interface of the ble-gateway adapter with one simulated device, and the part of the matter adapter that
 * talks to it. Every message takes {@link latencyMs}, as it does over the message bus of ioBroker.
 */
export class FakeBleGateway {
    alive = true;
    /** What `getStatus` tells; undefined for a version before 0.4.0. */
    features: string[] | undefined = ['gattWriteAndSubscribe'];
    latencyMs = 5;
    /** The matter adapter is in "unload", where js-controller sets no timers any more. */
    stopping = false;
    /** Makes the gateway refuse a scan, as it does without a usable Bluetooth controller. */
    refuseScan = false;
    /** False for a gateway that is not started yet or hangs: `getStatus` gets no answer. */
    answerStatus = true;
    /** A gateway that does not answer `gattConnect`, as while it waits for the device. */
    holdConnect = false;
    /** How long the gateway looks for its Bluetooth controller before it registers a subscription and answers. */
    subscribeDelayMs = 0;
    /** Factor for the timers of the matter adapter, to run its retries faster. */
    timeScale = 1;
    /** Whether the device advertises as soon as a scan starts. */
    advertiseOnSubscribe = true;
    /** The subscriptions the gateway has registered and sends packets for. */
    readonly subscriptions = new Set<string>();
    readonly commands = new Array<string>();
    readonly logs = { info: new Array<string>(), warn: new Array<string>(), error: new Array<string>() };
    lastConnect?: Payload;
    lastSubscribe?: Payload;
    /** The handlers of the matter adapter. */
    onMessage: (obj: ioBroker.Message) => void = () => {};
    onStateChange: (id: string, state: ioBroker.State | null) => void = () => {};
    #connection = 0;

    constructor(readonly peripheral: SimulatedMatterPeripheral) {
        peripheral.c2.on('data', (data: Buffer) =>
            this.push('gattNotify', {
                connectionId: `gatt${this.#connection}`,
                service: MATTER_SERVICE,
                characteristic: peripheral.c2.uuid,
                data: data.toString('hex'),
            }),
        );
        peripheral.on('disconnect', () =>
            this.push('gattDisconnected', { connectionId: `gatt${this.#connection}`, reason: 'link lost' }),
        );
    }

    readonly adapter: BleGatewayAdapter = {
        log: {
            debug: () => {},
            info: message => this.logs.info.push(message),
            warn: message => this.logs.warn.push(message),
            error: message => this.logs.error.push(message),
        },
        sendTo: (instance, command, message, callback) =>
            this.#receive(instance, command, message as Payload, callback),
        subscribeForeignStatesAsync: () => Promise.resolve(),
        unsubscribeForeignStatesAsync: () => Promise.resolve(),
        getForeignStateAsync: id => Promise.resolve(id === ALIVE ? { val: this.alive } : null),
        setTimeout: (callback, ms) => {
            if (this.stopping) {
                this.logs.warn.push('setTimeout called, but adapter is shutting down');
                return undefined;
            }
            return setTimeout(callback, ms * this.timeScale) as unknown as ioBroker.Timeout;
        },
        clearTimeout: timer => clearTimeout(timer as unknown as NodeJS.Timeout),
    };

    setAlive(alive: boolean): void {
        this.alive = alive;
        this.onStateChange(ALIVE, { val: alive, ack: true } as ioBroker.State);
    }

    push(command: string, message: Payload, from = `system.adapter.${GATEWAY}`): void {
        setTimeout(() => this.onMessage({ command, message, from } as ioBroker.Message), this.latencyMs);
    }

    advertise(): void {
        const { address, rssi, advertisement } = this.peripheral;
        this.push('blePacket', {
            subscriptionId: this.lastSubscribe?.subscriptionId,
            address,
            addressType: 'random',
            rssi,
            ts: Date.now(),
            serviceData: advertisement.serviceData.map(({ uuid, data }) => ({ uuid, data: data.toString('hex') })),
        });
    }

    #receive(instance: string, command: string, message: Payload, callback?: Callback): void {
        if (instance !== GATEWAY || !this.alive) {
            return;
        }
        this.commands.push(command);
        if ((command === 'getStatus' && !this.answerStatus) || (command === 'gattConnect' && this.holdConnect)) {
            return;
        }
        const answer = (result: unknown): void => {
            setTimeout(() => callback?.(result), this.latencyMs);
        };
        setTimeout(() => {
            this.#run(command, message ?? {}).then(
                result => answer({ ok: true, ...result }),
                error => answer({ error: error.message }),
            );
        }, this.latencyMs);
    }

    async #run(command: string, message: Payload): Promise<object> {
        const { c1, c2 } = this.peripheral;
        const data = Buffer.from(message.data ?? '', 'hex');
        switch (command) {
            case 'getStatus':
                return { features: this.features };
            case 'subscribe':
                // Like the gateway: the subscription is registered only once the Bluetooth controller is found
                await new Promise(resolve => setTimeout(resolve, this.subscribeDelayMs));
                if (this.refuseScan) {
                    throw new Error('Bluetooth adapter not powered on');
                }
                this.subscriptions.add(message.subscriptionId);
                this.lastSubscribe = message;
                if (this.advertiseOnSubscribe) {
                    this.advertise();
                }
                return {};
            case 'unsubscribe':
                if (message.subscriptionId === undefined) {
                    this.subscriptions.clear();
                } else {
                    this.subscriptions.delete(message.subscriptionId);
                }
                return {};
            case 'gattConnect': {
                this.lastConnect = message;
                await this.peripheral.connectAsync();
                const characteristics = [c1, c2].map(({ uuid, properties }) => ({
                    serviceUuid: MATTER_SERVICE,
                    uuid,
                    properties,
                }));
                const { address, mtu } = this.peripheral;
                return { connectionId: `gatt${++this.#connection}`, address, characteristics, mtu, radio: 'tablet' };
            }
            case 'gattWrite':
                await c1.writeAsync(data, message.withoutResponse);
                return {};
            case 'gattSubscribe':
                await c2.subscribeAsync();
                return {};
            case 'gattUnsubscribe':
                await c2.unsubscribeAsync();
                return {};
            case 'gattWriteAndSubscribe':
                await c1.writeAsync(data, message.withoutResponse);
                await c2.subscribeAsync();
                return {};
            case 'gattDisconnect':
                await this.peripheral.disconnectAsync();
                return {};
            default:
                throw new Error(`unexpected command ${command}`);
        }
    }
}
