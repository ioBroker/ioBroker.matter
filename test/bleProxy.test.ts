import { Bytes, Environment, Seconds, type ServerNode } from '@matter/main';
import { Ble } from '@matter/main/protocol';
import { expect } from 'chai';
import { EventEmitter } from 'node:events';
import { connect } from 'node:net';
import { WebSocket } from 'ws';
import { controllerBleAvailable, createControllerServerNode } from '../src/matter/controllerServerNode';
import { bleSettingsChanged, bleSettingsOf } from '../src/matter/ble-proxy/bleSettings';
import { BleGatewayBackend } from '../src/matter/ble-proxy/BleGatewayBackend';
import { BleProxyHub } from '../src/matter/ble-proxy/BleProxyHub';
import type { BleProxyLink } from '../src/matter/ble-proxy/BleProxyLink';
import { BleProxyServer } from '../src/matter/ble-proxy/BleProxyServer';
import { BinaryFrameOpcode } from '../src/matter/ble-proxy/BleProxyProtocol';
import { ProxyBle } from '../src/matter/ble-proxy/ProxyBle';
import { ProxyBleClient } from '../src/matter/ble-proxy/ProxyBleClient';
import type { ProxyBleChannel } from '../src/matter/ble-proxy/ProxyBleChannel';
import { RemoteBle } from '../src/matter/ble-proxy/RemoteBle';
import { FakeBleGateway } from './helpers/fakeBleGateway';
import { createMatterTestEnvironment } from './helpers/matterTestEnvironment';
import { C1, C2, HANDSHAKE_ANSWER_MS, SimulatedMatterPeripheral } from './helpers/simulatedMatterPeripheral';

const ADDRESS = 'c0:d6:3c:58:19:ba';
const DISCRIMINATOR = 3840;
/** On the way to the radio, longer than the device waits: only a command in one piece is in time. */
const SLOW_MS = HANDSHAKE_ANSWER_MS;
const HANDSHAKE_REQUEST = '656c04000000f40006';

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string): Promise<void> {
    const end = Date.now() + 3_000;
    while (!condition()) {
        if (Date.now() > end) {
            throw new Error(`Timeout: ${what}`);
        }
        await sleep(5);
    }
}

async function failure(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
    } catch (error) {
        return (error as Error).message;
    }
    throw new Error('should have failed');
}

/** Finds the device through the scanner of matter.js and opens a BLE channel to it, as a commissioning does. */
async function openChannel(ble: Ble): Promise<{ channel: ProxyBleChannel; received: Uint8Array[] }> {
    const received = new Array<Uint8Array>();
    const { scanner, centralInterface } = ble as ProxyBle;
    centralInterface.onData((_channel, data) => received.push(Bytes.of(data)));
    const found = await scanner.findCommissionableDevices({ longDiscriminator: DISCRIMINATOR }, Seconds(5));
    expect(found).to.have.length(1);
    const channel = await centralInterface.openChannel({ type: 'ble', peripheralAddress: ADDRESS });
    return { channel, received };
}

/** A message of several BTP segments and a short one, there and back. */
async function exchangeMessages(ble: Ble, peripheral: SimulatedMatterPeripheral): Promise<ProxyBleChannel> {
    const { channel, received } = await openChannel(ble);
    const long = Uint8Array.from({ length: 1000 }, (_, i) => i & 0xff);
    const short = new Uint8Array([1, 2, 3]);
    await channel.send(long);
    await channel.send(short);
    await until(() => received.length === 2, 'the messages came back');
    expect(received.map(data => Bytes.toHex(data))).to.deep.equal([Bytes.toHex(long), Bytes.toHex(short)]);
    expect(peripheral.messages).to.deep.equal([1000, 3]);
    expect(peripheral.lostHandshakes).to.equal(0);
    return channel;
}

/** Runs the handshake of a connected link with the given commands and reports whether the device's answer arrived. */
async function handshakeArrives(link: BleProxyLink, split: boolean): Promise<boolean> {
    const { connection_handle: handle } = await link.sendCommand('connect', { address: ADDRESS });
    let arrived = false;
    link.binaryFrameReceived.on(({ opcode, payload }) => {
        arrived ||= opcode === BinaryFrameOpcode.Notification && payload[0] === 0x65;
    });
    const value = Buffer.from(HANDSHAKE_REQUEST, 'hex').toString('base64');
    if (split) {
        await link.sendCommand('write_characteristic', {
            connection_handle: handle,
            characteristic_uuid: C1,
            value,
            response: true,
        });
        await link.sendCommand('subscribe_characteristic', { connection_handle: handle, characteristic_uuid: C2 });
    } else {
        await link.sendCommand('write_and_subscribe', {
            connection_handle: handle,
            write_uuid: C1,
            write_value: value,
            write_response: true,
            subscribe_uuid: C2,
        });
    }
    await sleep(HANDSHAKE_ANSWER_MS + 4 * SLOW_MS);
    await link.sendCommand('disconnect', { connection_handle: handle });
    return arrived;
}

describe('BLE settings', () => {
    it('fills in the defaults', () => {
        expect(bleSettingsOf({})).to.deep.equal({ source: 'local', hciId: '' });
        expect(bleSettingsOf({ bleSource: 'gateway' })).to.deep.equal({ source: 'gateway', gateway: 'ble-gateway.0' });
        for (const bleProxyPort of [0, 70000]) {
            expect(bleSettingsOf({ bleSource: 'proxy', bleProxyPort })).to.deep.equal({
                source: 'proxy',
                port: 5580,
                host: '127.0.0.1',
            });
        }
    });

    it('sees only changes that matter for the chosen source', () => {
        expect(bleSettingsChanged({ ble: true }, { ble: true, bleSource: 'local', hciId: '' })).to.equal(false);
        expect(bleSettingsChanged({ ble: true }, { ble: true, bleGateway: 'ble-gateway.1' })).to.equal(false);
        expect(bleSettingsChanged({}, { ble: true })).to.equal(true);
        expect(bleSettingsChanged({ ble: true, hciId: '0' }, { ble: true, hciId: '1' })).to.equal(true);
        expect(bleSettingsChanged({ ble: true }, { ble: true, bleSource: 'gateway' })).to.equal(true);
    });
});

describe('BLE through the ble-gateway adapter', function () {
    this.timeout(15_000);

    let peripheral: SimulatedMatterPeripheral;
    let gateway: FakeBleGateway;
    let hub: BleProxyHub;
    let ble: ProxyBle;
    let backend: BleGatewayBackend;

    beforeEach(() => {
        peripheral = new SimulatedMatterPeripheral(ADDRESS, DISCRIMINATOR);
        gateway = new FakeBleGateway(peripheral);
        hub = new BleProxyHub();
        ble = new ProxyBle(hub);
        backend = new BleGatewayBackend(gateway.adapter, 'ble-gateway.0', hub);
        gateway.onMessage = obj => backend.handleMessage(obj);
        gateway.onStateChange = (id, state) => backend.handleStateChange(id, state);
    });

    afterEach(async () => {
        await ble.close();
        hub.close();
        await backend.close();
    });

    it('carries Matter messages both ways, also over a slow message bus', async () => {
        gateway.latencyMs = SLOW_MS;
        await backend.start();
        const channel = await exchangeMessages(ble, peripheral);
        expect(gateway.lastSubscribe?.filter).to.deep.equal({ serviceUuids: ['fff6'] });
        expect(gateway.lastConnect).to.include({ address: ADDRESS, mtu: 247, writeAndSubscribe: true });
        expect(peripheral.operations.slice(0, 3)).to.deep.equal(['connect', 'handshake', 'subscribe']);
        expect(gateway.commands).to.include('gattWriteAndSubscribe').and.not.include('gattSubscribe');

        await channel.close();
        await until(() => peripheral.state === 'disconnected', 'the device is disconnected');
        expect(channel.connected).to.equal(false);
    });

    it('needs the write and the subscription in one command', async () => {
        gateway.latencyMs = SLOW_MS;
        let link: BleProxyLink | undefined;
        hub.add = added => (link = added);
        await backend.start();
        expect(await handshakeArrives(link!, true)).to.equal(false);
        expect(peripheral.lostHandshakes).to.equal(1);
        expect(await handshakeArrives(link!, false)).to.equal(true);
        expect(peripheral.lostHandshakes).to.equal(1);
    });

    it('does not use a gateway without gattWriteAndSubscribe', async () => {
        gateway.features = undefined;
        await backend.start();
        expect(hub.connected).to.equal(false);
        expect(gateway.logs.error).to.have.length(1);
        expect(gateway.logs.error[0]).to.contain('too old');
    });

    it('ends the channel when the device or the gateway is lost', async () => {
        await backend.start();
        const { channel } = await openChannel(ble);
        peripheral.drop();
        await until(() => !channel.connected, 'the channel is closed');

        const second = await ble.centralInterface.openChannel({ type: 'ble', peripheralAddress: ADDRESS });
        gateway.setAlive(false);
        expect(second.connected).to.equal(false);
        expect(hub.connected).to.equal(false);
        expect(await failure(second.send(new Uint8Array(1)))).to.contain('not connected');
    });

    it('ends the channel when a part of a message could not be written', async () => {
        await backend.start();
        const { channel } = await openChannel(ble);
        peripheral.failWrites = true;
        await channel.send(new Uint8Array(10));
        await until(() => !channel.connected && peripheral.state === 'disconnected', 'the channel is closed');
    });

    it('comes back when the gateway starts', async () => {
        gateway.alive = false;
        await backend.start();
        expect(hub.connected).to.equal(false);
        expect(gateway.logs.warn[0]).to.contain('is not running');
        gateway.setAlive(true);
        await until(() => hub.connected, 'the gateway is used');
        await exchangeMessages(ble, peripheral);
    });

    // matter.js gives up on a start that takes too long and stops the scan, while that start still runs
    it('scans again after a start that failed too late', async () => {
        await backend.start();
        const client = new ProxyBleClient(hub);
        const scans = (): number => gateway.commands.filter(command => command === 'subscribe').length;
        gateway.refuseScan = true;
        gateway.latencyMs = SLOW_MS;
        const late = client.startScanning();
        await until(() => scans() === 1, 'the gateway is asked to scan');
        await Promise.all([client.stopScanning(), late]);
        gateway.refuseScan = false;
        await client.startScanning();
        expect(scans()).to.equal(2);
        client.close();
    });

    it('does not start a scan that was stopped while no gateway was there', async () => {
        const client = new ProxyBleClient(hub);
        const waiting = client.startScanning();
        await client.stopScanning();
        await backend.start();
        await waiting;
        expect(gateway.commands).to.deep.equal(['getStatus']);
        client.close();
    });

    it('signs off without timers when the adapter stops', async () => {
        await backend.start();
        gateway.stopping = true;
        await ble.close();
        hub.close();
        await backend.close();
        expect(gateway.commands).to.deep.equal(['getStatus', 'unsubscribe']);
        expect(gateway.logs.warn).to.deep.equal([]);
    });

    it('takes messages only from the configured instance', async () => {
        await backend.start();
        const message = { subscriptionId: 'matter-commissioning' };
        const packet = (from: string): ioBroker.Message =>
            ({ command: 'blePacket', message, from }) as ioBroker.Message;
        expect(backend.handleMessage(packet('system.adapter.javascript.0'))).to.equal(false);
        expect(backend.handleMessage(packet('system.adapter.ble-gateway.0'))).to.equal(true);
    });
});

/** The part of noble the example uses, with one device in reach. */
class FakeNoble extends EventEmitter {
    scans = 0;

    constructor(readonly peripheral: SimulatedMatterPeripheral) {
        super();
    }

    startScanningAsync(): Promise<void> {
        this.scans++;
        setTimeout(() => this.emit('discover', this.peripheral), 2);
        return Promise.resolve();
    }

    stopScanningAsync(): Promise<void> {
        return Promise.resolve();
    }
}

interface NobleBleProxy {
    start(): Promise<void>;
    stop(): Promise<void>;
}

describe('BLE through the WebSocket /ble and the noble example', function () {
    this.timeout(15_000);

    let peripheral: SimulatedMatterPeripheral;
    let noble: FakeNoble;
    let hub: BleProxyHub;
    let ble: ProxyBle;
    let server: BleProxyServer;
    let port: number;
    let proxy: NobleBleProxy;

    beforeEach(async () => {
        peripheral = new SimulatedMatterPeripheral(ADDRESS, DISCRIMINATOR);
        noble = new FakeNoble(peripheral);
        hub = new BleProxyHub();
        ble = new ProxyBle(hub);
        server = new BleProxyServer(hub);
        port = await server.listen(0, '127.0.0.1');
        const example = '../examples/noble-ble-proxy/noble-ble-proxy.mjs';
        const { NobleBleProxy } = await import(example);
        proxy = new NobleBleProxy({ url: `ws://127.0.0.1:${port}/ble`, noble, log: () => {} });
    });

    afterEach(async () => {
        await proxy.stop();
        await ble.close();
        hub.close();
        await server.close();
    });

    it('carries Matter messages both ways', async () => {
        await proxy.start();
        const channel = await exchangeMessages(ble, peripheral);
        expect(peripheral.operations.slice(0, 3)).to.deep.equal(['connect', 'handshake', 'subscribe']);
        await channel.close();
        await until(() => peripheral.state === 'disconnected', 'the device is disconnected');
    });

    it('lets nothing between the write and the subscription', async () => {
        let link: BleProxyLink | undefined;
        hub.add = added => (link = added);
        await proxy.start();
        await link!.sendCommand('start_scan', { service_uuids: ['fff6'], allow_duplicates: false });
        await sleep(20);
        const { connection_handle: handle } = await link!.sendCommand('connect', { address: ADDRESS });
        const value = Buffer.from(HANDSHAKE_REQUEST, 'hex').toString('base64');
        const c1 = { connection_handle: handle, characteristic_uuid: C1, value, response: true };
        await Promise.all([
            link!.sendCommand('write_and_subscribe', {
                connection_handle: handle,
                write_uuid: C1,
                write_value: value,
                write_response: true,
                subscribe_uuid: C2,
            }),
            link!.sendCommand('write_characteristic', c1),
        ]);
        expect(peripheral.operations).to.deep.equal(['connect', 'handshake', 'subscribe', 'handshake']);
    });

    it('reports errors with the codes of the protocol', async () => {
        let link: BleProxyLink | undefined;
        hub.add = added => (link = added);
        await proxy.start();
        expect(await failure(link!.sendCommand('connect', { address: 'none' }))).to.contain('device_not_found');
        expect(await failure(link!.sendCommand('disconnect', { connection_handle: 9 }))).to.contain('not_connected');
    });

    it('ends the channel when the device or the proxy is lost', async () => {
        await proxy.start();
        const { channel } = await openChannel(ble);
        peripheral.drop();
        await until(() => !channel.connected, 'the channel is closed');

        const second = await ble.centralInterface.openChannel({ type: 'ble', peripheralAddress: ADDRESS });
        await proxy.stop();
        await until(() => !second.connected && !hub.connected, 'the channel is closed');
        expect(peripheral.state).to.equal('disconnected');
    });

    it('releases the devices when the adapter goes', async () => {
        await proxy.start();
        await openChannel(ble);
        await server.close();
        await until(() => peripheral.state === 'disconnected', 'the device is disconnected');
    });

    it('refuses web pages and other paths', async () => {
        const status = (path: string, origin?: string): Promise<string> =>
            failure(
                new Promise((resolve, reject) => {
                    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { origin });
                    ws.on('open', resolve).on('error', reject);
                }),
            );
        expect(await status('/ble', 'http://example.com')).to.contain('403');
        expect(await status('/ws')).to.contain('404');
    });
});

describe('RemoteBle in the controller', function () {
    this.timeout(30_000);

    let environment: Environment;
    let node: ServerNode | undefined;
    let remoteBle: RemoteBle;

    const start = async (settings: ConstructorParameters<typeof RemoteBle>[2]): Promise<void> => {
        const gateway = new FakeBleGateway(new SimulatedMatterPeripheral(ADDRESS, DISCRIMINATOR));
        environment = await createMatterTestEnvironment(`remote-ble-${settings.source}`);
        remoteBle = new RemoteBle(gateway.adapter, environment, settings);
        await remoteBle.start();
    };

    afterEach(async () => {
        await node?.close();
        node = undefined;
        await remoteBle.close();
    });

    for (const settings of [
        { source: 'gateway', gateway: 'ble-gateway.0' },
        { source: 'proxy', port: 0, host: '127.0.0.1' },
    ] as const) {
        it(`is the BLE transport of the controller node with source "${settings.source}"`, async () => {
            await start(settings);
            node = await createControllerServerNode(environment, { fabricLabel: 'Test', ble: true });
            await node.start();
            expect(await controllerBleAvailable(node)).to.equal(true);
            await node.close();
            node = undefined;
            await remoteBle.close();
            expect(environment.has(Ble)).to.equal(false);
        });
    }

    it('reports a port that is in use and leaves no BLE behind', async () => {
        const other = new BleProxyServer(new BleProxyHub());
        const port = await other.listen(0, '127.0.0.1');
        expect(await failure(start({ source: 'proxy', port, host: '127.0.0.1' }))).to.contain('EADDRINUSE');
        expect(environment.has(Ble)).to.equal(false);
        await other.close();
        await new Promise<void>(resolve => connect(port, '127.0.0.1').on('error', () => resolve()));
    });
});
