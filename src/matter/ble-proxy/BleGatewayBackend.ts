import { BleGatewayClient, BleGatewayTimeoutError } from '../../lib/ble-gateway-client';
import { BleGatewayLink } from './BleGatewayLink';
import type { BleProxyHub } from './BleProxyHub';

/** What the backend needs of the adapter: its log and timers, and what the client helper uses. */
export type BleGatewayAdapter = ConstructorParameters<typeof BleGatewayClient>[0];

/** The gateway command without which no Matter device can be connected. */
const REQUIRED_FEATURE = 'gattWriteAndSubscribe';
const STATUS_TIMEOUT_MS = 5_000;
/** After the gateway started, so it can finish its start first; also between two attempts. */
const START_DELAY_MS = 2_000;
const RETRY_DELAY_MS = 10_000;

/** Keeps a {@link BleGatewayLink} in the hub while the configured ble-gateway instance runs. */
export class BleGatewayBackend {
    readonly #adapter: BleGatewayAdapter;
    readonly #gateway: string;
    readonly #hub: BleProxyHub;
    readonly #client: BleGatewayClient;
    #link?: BleGatewayLink;
    #alive = false;
    #closed = false;
    /** Changes with every start and stop of the gateway, so an attempt of before does nothing any more. */
    #epoch = 0;
    #timer?: ioBroker.Timeout;

    constructor(adapter: BleGatewayAdapter, gateway: string, hub: BleProxyHub) {
        this.#adapter = adapter;
        this.#gateway = gateway;
        this.#hub = hub;
        this.#client = new BleGatewayClient(adapter, gateway);
    }

    async start(): Promise<void> {
        this.#alive = await this.#client.watch();
        if (this.#closed) {
            return;
        }
        if (this.#alive) {
            await this.#attach(this.#epoch);
        } else {
            this.#adapter.log.warn(`${this.#gateway} is not running. BLE commissioning works as soon as it does.`);
        }
    }

    /** @returns whether the message was for the gateway client */
    handleMessage(obj: ioBroker.Message): boolean {
        return obj.from === `system.adapter.${this.#gateway}` && this.#client.handleMessage(obj);
    }

    handleStateChange(id: string, state: ioBroker.State | null | undefined): void {
        this.#client.handleStateChange(id, state);
        const alive = this.#client.isGatewayAlive();
        if (this.#closed || alive === this.#alive) {
            return;
        }
        this.#alive = alive;
        this.#epoch++;
        this.#clearTimer();
        if (alive) {
            this.#attachAfter(START_DELAY_MS);
        } else {
            this.#detach();
        }
    }

    async close(): Promise<void> {
        this.#closed = true;
        this.#epoch++;
        this.#clearTimer();
        this.#detach();
        await this.#client.destroy();
    }

    #detach(): void {
        const link = this.#link;
        this.#link = undefined;
        link?.close();
    }

    #clearTimer(): void {
        if (this.#timer !== undefined) {
            this.#adapter.clearTimeout(this.#timer);
            this.#timer = undefined;
        }
    }

    #attachAfter(delayMs: number): void {
        const epoch = this.#epoch;
        this.#timer = this.#adapter.setTimeout(() => {
            this.#timer = undefined;
            void this.#attach(epoch);
        }, delayMs);
    }

    /** Asks the gateway what it can do and adds it to the hub. A gateway that does not answer yet is asked again. */
    async #attach(epoch: number): Promise<void> {
        let features: unknown;
        try {
            ({ features } = await this.#client.request<{ features?: unknown }>('getStatus', null, STATUS_TIMEOUT_MS));
        } catch (error) {
            if (epoch !== this.#epoch) {
                return;
            }
            this.#adapter.log.warn(
                `${this.#gateway} can not be used for BLE commissioning: ${(error as Error).message}`,
            );
            if (error instanceof BleGatewayTimeoutError) {
                this.#attachAfter(RETRY_DELAY_MS);
            }
            return;
        }
        if (epoch !== this.#epoch) {
            return;
        }
        if (!Array.isArray(features) || !features.includes(REQUIRED_FEATURE)) {
            this.#adapter.log.error(
                `${this.#gateway} is too old for BLE commissioning: it can not write and subscribe in one step, which the handshake of Matter devices needs. Please update the ble-gateway adapter.`,
            );
            return;
        }
        this.#adapter.log.info(`BLE commissioning uses ${this.#gateway}`);
        this.#link = new BleGatewayLink(this.#client, this.#gateway);
        this.#hub.add(this.#link);
    }
}
