/**
 * @license
 * Copyright 2025-2026 Open Home Foundation
 * SPDX-License-Identifier: Apache-2.0
 */

// Ported from matterjs-server, packages/ble-proxy (commit 8e5c5ea).

import { ImplementationError } from "@matter/main";
import { Ble, type BlePeripheralInterface } from "@matter/main/protocol";
import type { BleProxyHub } from "./BleProxyHub";
import { ProxyBleCentralInterface } from "./ProxyBleChannel";
import { ProxyBleClient } from "./ProxyBleClient";
import { ProxyBleScanner } from "./ProxyBleScanner";

/**
 * BLE implementation that hands all operations to the proxies of a `BleProxyHub`.
 * Replaces NodeJsBle where the BLE hardware is not the controller's own: the
 * ble-gateway adapter with its remote radios, or a proxy on the `/ble` WebSocket.
 *
 * Only central (client) mode is supported. Peripheral mode throws.
 */
export class ProxyBle extends Ble {
    readonly #handler: BleProxyHub;
    #proxyBleClient?: ProxyBleClient;
    #bleScanner?: ProxyBleScanner;
    #bleCentralInterface?: ProxyBleCentralInterface;
    #closed = false;

    constructor(handler: BleProxyHub) {
        super();
        this.#handler = handler;
    }

    get peripheralInterface(): BlePeripheralInterface {
        throw new ImplementationError("BLE Proxy only supports central mode, not peripheral");
    }

    get centralInterface(): ProxyBleCentralInterface {
        if (!this.#bleCentralInterface) {
            this.#bleCentralInterface = new ProxyBleCentralInterface(this.scanner, this.#handler);
        }
        return this.#bleCentralInterface;
    }

    get scanner(): ProxyBleScanner {
        if (!this.#bleScanner) {
            if (!this.#proxyBleClient) {
                this.#proxyBleClient = new ProxyBleClient(this.#handler);
            }
            this.#bleScanner = new ProxyBleScanner(this.#proxyBleClient);
        }
        return this.#bleScanner;
    }

    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        await this.#bleCentralInterface?.close();
        // scanner.close() also closes the underlying ProxyBleClient.
        await this.#bleScanner?.close();
    }
}
