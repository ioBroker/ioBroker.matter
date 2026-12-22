import type { Environment } from '@matter/main';
import { Ble, BleError } from '@matter/main/protocol';
import { type BleGatewayAdapter, BleGatewayBackend } from './BleGatewayBackend';
import { BleProxyHub } from './BleProxyHub';
import { BleProxyServer } from './BleProxyServer';
import type { BleSettings } from './bleSettings';
import { ProxyBle } from './ProxyBle';

/**
 * BLE for the controller through a radio that is not its own. Takes the place of the BLE support of
 * `@matter/nodejs-ble` in the environment from {@link start} to {@link close}.
 */
export class RemoteBle {
    readonly #adapter: BleGatewayAdapter;
    readonly #environment: Environment;
    readonly #settings: Exclude<BleSettings, { source: 'local' }>;
    readonly #hub = new BleProxyHub();
    readonly #ble = new ProxyBle(this.#hub);
    #gateway?: BleGatewayBackend;
    #server?: BleProxyServer;

    constructor(
        adapter: BleGatewayAdapter,
        environment: Environment,
        settings: Exclude<BleSettings, { source: 'local' }>,
    ) {
        this.#adapter = adapter;
        this.#environment = environment;
        this.#settings = settings;
    }

    /** @throws {BleError} when the WebSocket for BLE proxies can not be opened, the message names address and cause */
    async start(): Promise<void> {
        const settings = this.#settings;
        if (settings.source === 'gateway') {
            this.#gateway = new BleGatewayBackend(this.#adapter, settings.gateway, this.#hub);
            // Not awaited: a gateway that does not answer must not hold up the start of the controller
            this.#gateway
                .start()
                .catch(error => this.#adapter.log.warn(`${settings.gateway} can not be used: ${error.message}`));
        } else {
            this.#server = new BleProxyServer(this.#hub);
            let port: number;
            try {
                port = await this.#server.listen(settings.port, settings.host);
            } catch (error) {
                throw new BleError(
                    `The WebSocket for BLE proxies can not be opened on ${settings.host}:${settings.port}: ${error instanceof Error ? error.message : String(error)}`,
                    { cause: error },
                );
            }
            this.#adapter.log.info(`Waiting for BLE proxies on ws://${settings.host}:${port}/ble`);
        }
        this.#environment.set(Ble, this.#ble);
    }

    /** @returns whether the message was one of the ble-gateway adapter */
    handleMessage(obj: ioBroker.Message): boolean {
        return this.#gateway?.handleMessage(obj) ?? false;
    }

    handleStateChange(id: string, state: ioBroker.State | null | undefined): void {
        this.#gateway?.handleStateChange(id, state);
    }

    /** After the controller node is closed, which uses BLE until then. */
    async close(): Promise<void> {
        if (this.#environment.maybeGet(Ble) === this.#ble) {
            this.#environment.delete(Ble, this.#ble);
        }
        await this.#ble.close();
        this.#hub.close();
        await this.#server?.close();
        await this.#gateway?.close();
    }
}
