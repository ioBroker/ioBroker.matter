#!/usr/bin/env node
/**
 * BLE proxy with noble: the side that has the Bluetooth hardware.
 *
 *   matter adapter (controller, WebSocket server /ble) <── WebSocket ──> this program ── noble ──> Matter device
 *
 * It connects to the adapter, which then tells it what to do: scan, connect, read, write, subscribe. The protocol is
 * the one of matterjs-server, so this program works with that as well:
 * https://github.com/matter-js/matterjs-server/blob/main/docs/ble-proxy-protocol.md
 *
 *   node noble-ble-proxy.mjs --server ws://192.168.1.10:5580/ble --hci-id 0
 *
 * The part that matters most is `write_and_subscribe` below.
 */
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { WebSocket } from 'ws';

const PROTOCOL_VERSION = 1;

/** A binary frame is [opcode, handle high byte, handle low byte, payload...]. */
const FRAME_WRITE = 0x01; // adapter -> proxy: write to the characteristic written last
const FRAME_NOTIFICATION = 0x02; // proxy -> adapter: value of a subscribed characteristic

/** The adapter gives a command up after 60 s, so connecting has to be decided well before. */
const CONNECT_TIMEOUT_MS = 30_000;
const OPERATION_TIMEOUT_MS = 10_000;
const RECONNECT_DELAY_MS = 5_000;
/** The adapter sends a ping every 15 s. */
const SERVER_SILENCE_MS = 45_000;

/** An error with one of the codes of the protocol. */
class ProxyError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

function withTimeout(promise, ms, what) {
    let timer;
    const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new ProxyError('timeout', `${what} took longer than ${ms} ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** noble has UUIDs in lower case without dashes; "0000fff6-0000-1000-8000-00805f9b34fb" is "fff6" there. */
function nobleUuid(uuid) {
    const plain = uuid.toLowerCase().replaceAll('-', '');
    return /^0000[0-9a-f]{4}00001000800000805f9b34fb$/.test(plain) ? plain.slice(4, 8) : plain;
}

export class NobleBleProxy {
    #url;
    #noble;
    #log;
    #ws;
    #stopped = false;
    #reconnectTimer;

    /** What the adapter asked for: `{ serviceUuids, allowDuplicates }`, or undefined for no scan. */
    #scan;
    #scanning = false;
    #scanPauses = 0;
    #scanChain = Promise.resolve();
    /** address -> noble peripheral */
    #peripherals = new Map();
    /** address -> what was reported last, to leave out repetitions */
    #reported = new Map();

    /** handle -> { peripheral, services, characteristics, listeners, writeCharacteristic, chain } */
    #connections = new Map();
    #nextHandle = 1;
    /** Changes when the connection to the adapter ends: what was asked before belongs to nobody any more. */
    #session = 0;
    #jsonNotifications;

    /**
     * @param options what the proxy works with
     * @param options.url the WebSocket of the adapter
     * @param options.noble the noble instance
     * @param options.log takes the log lines, default is the console
     * @param options.jsonNotifications sends notifications as `characteristic_notification` events, not binary frames
     */
    constructor({
        url,
        noble,
        log = message => console.log(`${new Date().toISOString()} ${message}`),
        jsonNotifications = false,
    }) {
        this.#url = url;
        this.#noble = noble;
        this.#log = log;
        this.#jsonNotifications = jsonNotifications;
        noble.on('discover', peripheral => this.#onDiscover(peripheral));
        noble.on('stateChange', state => {
            this.#log(`Bluetooth adapter: ${state}`);
            // A scan does not survive the adapter being switched off
            this.#scanning = false;
            if (state === 'poweredOn') {
                this.#updateScan().catch(error => this.#log(`Scan: ${error.message}`));
            }
        });
    }

    /** Connects to the adapter, and again whenever the connection is lost. Resolves after the first handshake. */
    start() {
        return new Promise(resolve => this.#connectToServer(resolve));
    }

    async stop() {
        this.#stopped = true;
        this.#session++;
        clearTimeout(this.#reconnectTimer);
        this.#ws?.close();
        await this.#releaseAll();
    }

    // --- WebSocket ---------------------------------------------------------------------------------------------------

    #connectToServer(onReady) {
        const ws = new WebSocket(this.#url);
        this.#ws = ws;
        let ready = false;
        let silence;
        const alive = () => {
            clearTimeout(silence);
            silence = setTimeout(() => ws.terminate(), SERVER_SILENCE_MS);
        };

        ws.on('open', () => {
            alive();
            ws.send(JSON.stringify({ type: 'hello', version: PROTOCOL_VERSION }));
        });
        ws.on('ping', alive);
        ws.on('message', (data, isBinary) => {
            alive();
            if (isBinary) {
                this.#onFrame(data);
                return;
            }
            const message = JSON.parse(data.toString());
            if (ready) {
                void this.#onCommand(message);
            } else if (message.type === 'hello_response') {
                if (message.error) {
                    this.#log(`${this.#url} refused the proxy: ${message.message ?? message.error}`);
                    ws.close();
                    return;
                }
                ready = true;
                this.#log(`Connected to ${this.#url}`);
                onReady?.();
            }
        });
        ws.on('error', error => this.#log(`${this.#url}: ${error.message}`));
        ws.on('close', () => {
            clearTimeout(silence);
            if (this.#stopped) {
                return;
            }
            this.#session++;
            this.#log(`Not connected to ${this.#url}, next attempt in ${RECONNECT_DELAY_MS / 1000} s`);
            // The adapter forgot this proxy with everything it had
            void this.#releaseAll();
            this.#reconnectTimer = setTimeout(
                () => this.#connectToServer(ready ? undefined : onReady),
                RECONNECT_DELAY_MS,
            );
        });
    }

    #send(message) {
        if (this.#ws?.readyState === WebSocket.OPEN) {
            this.#ws.send(typeof message === 'object' && !Buffer.isBuffer(message) ? JSON.stringify(message) : message);
        }
    }

    async #onCommand({ id, command, args = {} }) {
        const session = this.#session;
        let response;
        try {
            const run = Object.hasOwn(this.#commands, command) ? this.#commands[command] : undefined;
            if (run === undefined) {
                throw new ProxyError('internal_error', `Unknown command ${command}`);
            }
            response = { id, success: true, result: await run(args, session) };
        } catch (error) {
            this.#log(`${command}: ${error.message}`);
            response = { id, success: false, error: error.code ?? 'internal_error', message: error.message };
        }
        // The ids of a new connection start again, so an answer must not reach it
        if (session === this.#session) {
            this.#send(response);
        }
    }

    /** Data for the device. Matter writes all its data to C1 this way after the handshake. */
    #onFrame(frame) {
        const handle = frame.readUInt16BE(1);
        const connection = this.#connections.get(handle);
        const characteristic = connection?.writeCharacteristic;
        if (frame[0] !== FRAME_WRITE || characteristic === undefined) {
            return;
        }
        // In turn: the parts of a message must reach the device in their order
        this.#inTurn(connection, () =>
            withTimeout(characteristic.writeAsync(frame.subarray(3), false), OPERATION_TIMEOUT_MS, 'Write'),
        ).catch(error => {
            // The device misses a part of the session now, so end it. "disconnect" reports it to the adapter.
            this.#log(`Write on connection ${handle}: ${error.message}`);
            connection.peripheral.disconnectAsync().catch(() => {});
        });
    }

    // --- Commands of the adapter --------------------------------------------------------------------------------------

    #commands = {
        start_scan: async ({ service_uuids: serviceUuids = [], allow_duplicates: allowDuplicates = true }) => {
            this.#reported.clear();
            this.#scan = { serviceUuids: serviceUuids.map(nobleUuid), allowDuplicates };
            await this.#updateScan();
        },

        stop_scan: async () => {
            this.#scan = undefined;
            await this.#updateScan();
        },

        connect: async ({ address, timeout = CONNECT_TIMEOUT_MS }, session) => {
            const peripheral = this.#peripherals.get(address);
            if (peripheral === undefined) {
                throw new ProxyError('device_not_found', `${address} was not found by the scan`);
            }
            const connection = { peripheral, listeners: new Map(), chain: Promise.resolve() };
            const handle = this.#nextHandle;
            this.#nextHandle = (handle % 0xffff) + 1;

            // Many controllers cannot scan and connect at the same time
            this.#scanPauses++;
            await this.#updateScan().catch(error => this.#log(`Scan: ${error.message}`));
            const connecting = (async () => {
                await peripheral.connectAsync();
                peripheral.once('disconnect', () => {
                    if (this.#connections.delete(handle)) {
                        this.#log(`${address} disconnected`);
                        this.#send({ event: 'disconnected', data: { connection_handle: handle } });
                    }
                });
                Object.assign(
                    connection,
                    await peripheral.discoverSomeServicesAndCharacteristicsAsync(
                        this.#scan?.serviceUuids ?? ['fff6'],
                        [],
                    ),
                );
            })();
            try {
                await withTimeout(connecting, timeout, `Connecting to ${address}`);
            } catch (error) {
                // Also a connection that comes up later: the adapter does not know it and cannot end it
                const release = () => peripheral.disconnectAsync().catch(() => {});
                void release();
                connecting.then(release, () => {});
                throw new ProxyError('connection_failed', error.message);
            } finally {
                this.#scanPauses--;
                this.#updateScan().catch(error => this.#log(`Scan: ${error.message}`));
            }
            if (peripheral.state !== 'connected') {
                throw new ProxyError('connection_failed', `${address} disconnected`);
            }
            if (session !== this.#session) {
                void peripheral.disconnectAsync().catch(() => {});
                throw new ProxyError('connection_failed', 'The adapter went away while connecting');
            }
            this.#connections.set(handle, connection);
            // 23 is what every link has. Never report more than it can carry.
            const mtu = peripheral.mtu ?? 23;
            this.#log(`Connected to ${address}, MTU ${mtu}`);
            return { connection_handle: handle, mtu };
        },

        disconnect: async ({ connection_handle: handle }) => {
            const { peripheral } = this.#connection(handle);
            this.#connections.delete(handle); // before, so it is not reported as lost
            await peripheral.disconnectAsync();
        },

        discover_services: async ({ connection_handle: handle }) => ({
            services: this.#connection(handle).services.map(({ uuid }) => ({ uuid })),
        }),

        discover_characteristics: async ({ connection_handle: handle, service_uuid: serviceUuid }) => {
            const service = this.#connection(handle).services.find(({ uuid }) => uuid === nobleUuid(serviceUuid));
            if (service === undefined) {
                throw new ProxyError('service_not_found', `No service ${serviceUuid}`);
            }
            return { characteristics: service.characteristics.map(({ uuid, properties }) => ({ uuid, properties })) };
        },

        read_characteristic: async ({ connection_handle: handle, characteristic_uuid: uuid }) => {
            const connection = this.#connection(handle);
            const characteristic = this.#characteristic(connection, uuid);
            const value = await this.#inTurn(connection, () =>
                withTimeout(characteristic.readAsync(), OPERATION_TIMEOUT_MS, 'Read'),
            );
            return { value: value.toString('base64') };
        },

        write_characteristic: async ({ connection_handle: handle, characteristic_uuid: uuid, value, response }) => {
            const connection = this.#connection(handle);
            const characteristic = this.#characteristic(connection, uuid);
            await this.#inTurn(connection, () =>
                withTimeout(
                    characteristic.writeAsync(Buffer.from(value, 'base64'), !response),
                    OPERATION_TIMEOUT_MS,
                    'Write',
                ),
            );
            connection.writeCharacteristic = characteristic;
        },

        subscribe_characteristic: async ({ connection_handle: handle, characteristic_uuid: uuid }) => {
            const connection = this.#connection(handle);
            const characteristic = this.#characteristic(connection, uuid);
            this.#listen(connection, handle, characteristic);
            await this.#inTurn(connection, () =>
                withTimeout(characteristic.subscribeAsync(), OPERATION_TIMEOUT_MS, 'Subscribe'),
            );
        },

        /**
         * The handshake of Matter over BLE (BTP): the handshake request is written to C1, and the device answers with
         * an indication on C2, which has to be enabled after the write and right away.
         *
         * As `write_characteristic` and `subscribe_characteristic` this would be: write, answer over the network,
         * next command over the network, subscribe. The device does not wait for that, and the handshake fails.
         * So it is one command, and nothing happens between the two steps:
         */
        write_and_subscribe: async ({
            connection_handle: handle,
            write_uuid: writeUuid,
            write_value: value,
            write_response: response, // true for Matter: C1 takes only writes with response
            subscribe_uuid: subscribeUuid,
        }) => {
            const connection = this.#connection(handle);
            const target = this.#characteristic(connection, writeUuid);
            const source = this.#characteristic(connection, subscribeUuid);
            connection.writeCharacteristic = target; // the data frames go there from now on

            // 1. Listen before anything is sent. noble drops a value that nobody listens to, and the indication can
            //    arrive before subscribeAsync() resolves.
            this.#listen(connection, handle, source);

            // One turn for both steps, so no other operation of this connection gets in between
            await this.#inTurn(connection, async () => {
                // 2. Resolves when the device has confirmed the write (ATT Write Response)
                await withTimeout(
                    target.writeAsync(Buffer.from(value, 'base64'), !response),
                    OPERATION_TIMEOUT_MS,
                    'Write',
                );
                // 3. Immediately enable the indications (CCCD). noble chooses between notify and indicate.
                await withTimeout(source.subscribeAsync(), OPERATION_TIMEOUT_MS, 'Subscribe');
            });
            // 4. Only now the answer goes to the adapter. The indication may be there before it.
        },

        unsubscribe_characteristic: async ({ connection_handle: handle, characteristic_uuid: uuid }) => {
            const connection = this.#connection(handle);
            const characteristic = this.#characteristic(connection, uuid);
            this.#unlisten(connection, characteristic);
            await this.#inTurn(connection, () =>
                withTimeout(characteristic.unsubscribeAsync(), OPERATION_TIMEOUT_MS, 'Unsubscribe'),
            );
        },

        // noble negotiates the MTU when it connects
        request_mtu: async ({ connection_handle: handle }) => ({ mtu: this.#connection(handle).peripheral.mtu ?? 23 }),
    };

    // --- noble -------------------------------------------------------------------------------------------------------

    #connection(handle) {
        const connection = this.#connections.get(handle);
        if (connection === undefined) {
            throw new ProxyError('not_connected', `No connection ${handle}`);
        }
        return connection;
    }

    #characteristic(connection, uuid) {
        const characteristic = connection.characteristics.find(c => c.uuid === nobleUuid(uuid));
        if (characteristic === undefined) {
            throw new ProxyError('characteristic_not_found', `No characteristic ${uuid}`);
        }
        return characteristic;
    }

    /** Runs an operation after the ones before it on the same connection, whether those worked or not. */
    #inTurn(connection, operation) {
        const result = connection.chain.then(operation);
        connection.chain = result.catch(() => {});
        return result;
    }

    #listen(connection, handle, characteristic) {
        if (connection.listeners.has(characteristic)) {
            return;
        }
        const header = Buffer.from([FRAME_NOTIFICATION, handle >> 8, handle & 0xff]);
        const listener = this.#jsonNotifications
            ? data =>
                  this.#send({
                      event: 'characteristic_notification',
                      data: {
                          connection_handle: handle,
                          characteristic_uuid: characteristic.uuid,
                          value: data.toString('base64'),
                      },
                  })
            : data => this.#send(Buffer.concat([header, data]));
        connection.listeners.set(characteristic, listener);
        characteristic.on('data', listener);
    }

    #unlisten(connection, characteristic) {
        const listener = connection.listeners.get(characteristic);
        if (listener !== undefined) {
            connection.listeners.delete(characteristic);
            characteristic.removeListener('data', listener);
        }
    }

    /** Starts or stops the scan of noble, whatever is wanted at that moment. One call at a time. */
    #updateScan() {
        const update = this.#scanChain.then(async () => {
            const wanted = this.#scan !== undefined && this.#scanPauses === 0;
            if (wanted === this.#scanning) {
                return;
            }
            await withTimeout(
                // Always with duplicates: a device changes its advertisement, #onDiscover leaves out repetitions
                wanted
                    ? this.#noble.startScanningAsync(this.#scan.serviceUuids, true)
                    : this.#noble.stopScanningAsync(),
                OPERATION_TIMEOUT_MS,
                wanted ? 'Start of the scan' : 'Stop of the scan',
            );
            this.#scanning = wanted;
        });
        this.#scanChain = update.catch(() => {});
        return update;
    }

    #onDiscover(peripheral) {
        const address = peripheral.address || peripheral.id; // macOS does not tell the address
        this.#peripherals.set(address, peripheral);
        if (this.#scan === undefined) {
            return;
        }
        const { localName, serviceUuids = [], serviceData = [] } = peripheral.advertisement;
        const data = {
            address,
            name: localName,
            connectable: peripheral.connectable !== false,
            // Here is what makes a device a Matter device: fff6 with discriminator, vendor and product id
            service_data: Object.fromEntries(serviceData.map(({ uuid, data }) => [uuid, data.toString('base64')])),
            service_uuids: serviceUuids,
        };
        const content = JSON.stringify(data);
        if (!this.#scan.allowDuplicates && this.#reported.get(address) === content) {
            return;
        }
        this.#reported.set(address, content);
        this.#send({ event: 'device_discovered', data: { ...data, rssi: peripheral.rssi } });
    }

    async #releaseAll() {
        const connections = [...this.#connections.values()];
        this.#connections.clear();
        this.#scan = undefined;
        await Promise.allSettled([
            this.#updateScan(),
            ...connections.map(connection => {
                for (const characteristic of [...connection.listeners.keys()]) {
                    this.#unlisten(connection, characteristic);
                }
                return connection.peripheral.disconnectAsync();
            }),
        ]);
    }
}

async function main() {
    const { values } = parseArgs({
        options: {
            server: { type: 'string', default: 'ws://localhost:5580/ble' },
            'hci-id': { type: 'string' },
        },
    });
    if (values['hci-id'] !== undefined) {
        process.env.NOBLE_HCI_DEVICE_ID = values['hci-id']; // read by noble when it is loaded
    }
    const { default: noble } = await import('@stoprocent/noble');
    noble.on('warning', message => console.warn(`noble: ${message}`));
    await noble.waitForPoweredOnAsync();

    const proxy = new NobleBleProxy({ url: values.server, noble });
    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.once(signal, () => {
            const exit = () => process.exit(0);
            setTimeout(exit, 3_000);
            void proxy.stop().then(exit);
        });
    }
    await proxy.start();
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await main();
}
