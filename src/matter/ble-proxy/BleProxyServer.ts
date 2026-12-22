import { Logger } from '@matter/main';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { BleProxyConnection } from './BleProxyConnection';
import type { BleProxyHub } from './BleProxyHub';

const logger = Logger.get('BleProxyServer');

const BLE_PATH = '/ble';
/** Far above any message of the protocol, whose values are at most 512 bytes. */
const MAX_MESSAGE_BYTES = 256 * 1024;

/**
 * The `/ble` WebSocket for BLE proxies that run on their own, such as `examples/noble-ble-proxy` or a client made for
 * matterjs-server. The protocol has no login, so whoever reaches the port can act as a proxy.
 */
export class BleProxyServer {
    readonly #hub: BleProxyHub;
    readonly #http: Server;
    readonly #wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
    /** All open connections, also those that did not say hello yet. */
    readonly #connections = new Set<BleProxyConnection>();

    constructor(hub: BleProxyHub) {
        this.#hub = hub;
        this.#http = createServer((_request, response) => {
            response.writeHead(426, { 'Content-Type': 'text/plain' }).end('BLE proxies connect to the WebSocket /ble');
        });
        this.#http.on('upgrade', (request, socket, head) => this.#handleUpgrade(request, socket, head));
    }

    /**
     * @returns the port, which differs from the given one only for 0
     * @throws {Error} when the port can not be opened
     */
    async listen(port: number, host: string): Promise<number> {
        await new Promise<void>((resolve, reject) => {
            this.#http.once('error', reject);
            this.#http.listen(port, host, () => {
                this.#http.off('error', reject);
                this.#http.on('error', error => logger.warn('BLE proxy server error:', error));
                resolve();
            });
        });
        // Only the type allows a string or null here: a server listening on a TCP port has an AddressInfo
        const address = this.#http.address();
        return typeof address === 'object' && address !== null ? address.port : port;
    }

    async close(): Promise<void> {
        for (const connection of [...this.#connections]) {
            connection.close();
        }
        this.#wss.close();
        if (this.#http.listening) {
            await new Promise<void>(resolve => {
                this.#http.close(() => resolve());
                this.#http.closeAllConnections();
            });
        }
    }

    #handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
        socket.on('error', error => logger.debug('BLE proxy socket error:', error));
        const path = (request.url ?? '').split('?', 1)[0];
        // Only browsers send an origin. Without this check any web page could connect to the port on the user's host.
        const refusal = path !== BLE_PATH ? '404 Not Found' : request.headers.origin ? '403 Forbidden' : undefined;
        if (refusal !== undefined) {
            socket.end(`HTTP/1.1 ${refusal}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
            return;
        }
        this.#wss.handleUpgrade(request, socket, head, ws => {
            const connection = new BleProxyConnection(ws);
            logger.info(`[${connection.id}] is ${request.socket.remoteAddress}`);
            this.#connections.add(connection);
            connection.closed.once(() => {
                this.#connections.delete(connection);
            });
            connection.handshakeCompleted.once(() => this.#hub.add(connection));
        });
    }
}
