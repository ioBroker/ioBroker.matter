import { Bytes } from '@matter/main';
import { BtpSessionHandler } from '@matter/main/protocol';
import { EventEmitter } from 'node:events';

export const C1 = '18ee2ef5263d4559959f4f9c429f9d11';
export const C2 = '18ee2ef5263d4559959f4f9c429f9d12';
export const MATTER_SERVICE = 'fff6';

/** Time after the write response at which the device answers the BTP handshake request. */
export const HANDSHAKE_ANSWER_MS = 30;
/** One exchange with the device over the radio. */
const RADIO_MS = 2;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

class SimulatedCharacteristic extends EventEmitter {
    readonly _serviceUuid = MATTER_SERVICE;
    descriptors = [];
    writeAsync: (data: Buffer, withoutResponse: boolean) => Promise<void> = () => Promise.reject(new Error('no write'));
    readAsync: () => Promise<Buffer> = () => Promise.reject(new Error('no read'));
    subscribeAsync: () => Promise<void> = () => Promise.reject(new Error('no subscribe'));
    unsubscribeAsync: () => Promise<void> = () => Promise.reject(new Error('no unsubscribe'));

    constructor(
        readonly uuid: string,
        readonly properties: string[],
    ) {
        super();
    }
}

/**
 * A commissionable Matter device as noble shows it, with the BTP session of matter.js behind it. It sends every
 * Matter message back.
 *
 * It is strict about the handshake, as real devices are: the answer is indicated {@link HANDSHAKE_ANSWER_MS} after the
 * write of the request was confirmed, and when C2 is not enabled by then, it is lost.
 */
export class SimulatedMatterPeripheral extends EventEmitter {
    readonly id: string;
    readonly addressType = 'random';
    readonly connectable = true;
    readonly rssi = -55;
    readonly mtu = 247;
    readonly advertisement: { serviceData: { uuid: string; data: Buffer }[]; serviceUuids: string[] };
    readonly c1 = new SimulatedCharacteristic(C1, ['write']);
    readonly c2 = new SimulatedCharacteristic(C2, ['indicate']);
    readonly services = [{ uuid: MATTER_SERVICE, characteristics: [this.c1, this.c2] }];
    /** What reached the device, in order. */
    readonly operations = new Array<string>();
    /** Length of each Matter message received. */
    readonly messages = new Array<number>();
    state = 'disconnected';
    lostHandshakes = 0;
    failWrites = false;
    #subscribed = false;
    #session?: BtpSessionHandler;

    constructor(
        readonly address: string,
        readonly discriminator: number,
    ) {
        super();
        this.id = address.replaceAll(':', '');
        const data = Buffer.from([0, discriminator & 0xff, discriminator >> 8, 0xf1, 0xff, 0x01, 0x80, 0]);
        // Only service data and no list of services, as the Matter specification has it
        this.advertisement = { serviceData: [{ uuid: MATTER_SERVICE, data }], serviceUuids: [] };

        this.c1.writeAsync = (data, withoutResponse) => this.#write(data, withoutResponse);
        this.c2.subscribeAsync = async () => {
            this.#checkConnected();
            this.operations.push('subscribe');
            await sleep(RADIO_MS);
            this.#subscribed = true;
        };
        this.c2.unsubscribeAsync = async () => {
            this.#checkConnected();
            this.operations.push('unsubscribe');
            await sleep(RADIO_MS);
            this.#subscribed = false;
            this.#endSession();
        };
    }

    async connectAsync(): Promise<void> {
        await sleep(RADIO_MS);
        this.state = 'connected';
        this.operations.push('connect');
    }

    async disconnectAsync(): Promise<void> {
        await sleep(RADIO_MS);
        this.drop();
    }

    /** The link is gone, by either side. */
    drop(): void {
        if (this.state === 'connected') {
            this.state = 'disconnected';
            this.operations.push('disconnect');
            this.#subscribed = false;
            this.#endSession();
            this.emit('disconnect');
        }
    }

    discoverSomeServicesAndCharacteristicsAsync(): Promise<object> {
        return Promise.resolve({ services: this.services, characteristics: [this.c1, this.c2] });
    }

    discoverAllServicesAndCharacteristicsAsync(): Promise<object> {
        return this.discoverSomeServicesAndCharacteristicsAsync();
    }

    #checkConnected(): void {
        if (this.state !== 'connected') {
            throw new Error('not connected');
        }
    }

    #endSession(): void {
        this.#session?.suspend();
        this.#session = undefined;
    }

    async #write(data: Buffer, withoutResponse: boolean): Promise<void> {
        this.#checkConnected();
        if (withoutResponse || this.failWrites) {
            throw new Error('write not permitted');
        }
        const isHandshake = data[0] === 0x65 && data[1] === 0x6c;
        this.operations.push(isHandshake ? 'handshake' : 'data');
        await sleep(RADIO_MS);
        if (isHandshake) {
            setTimeout(() => void this.#answerHandshake(data), HANDSHAKE_ANSWER_MS);
        } else {
            await this.#session?.handleIncomingBleData(new Uint8Array(data));
        }
    }

    async #answerHandshake(request: Buffer): Promise<void> {
        if (!this.#subscribed) {
            this.lostHandshakes++;
            return;
        }
        this.#session = await BtpSessionHandler.createFromHandshakeRequest(
            this.mtu - 3,
            new Uint8Array(request),
            async data => {
                await sleep(RADIO_MS);
                if (this.#subscribed) {
                    this.c2.emit('data', Buffer.from(Bytes.of(data)), true);
                }
            },
            () => this.disconnectAsync(),
            async message => {
                this.messages.push(message.byteLength);
                await this.#session?.sendMatterMessage(message);
            },
        );
    }
}
