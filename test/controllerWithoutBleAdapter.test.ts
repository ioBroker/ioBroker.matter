import { expect } from 'chai';
import { ChannelType, type Channel, type Bytes, type Environment, type ServerNode, type Transport } from '@matter/main';
import { Ble, type BlePeripheralInterface, type CommissionableDevice, type Scanner } from '@matter/main/protocol';
import { controllerBleAvailable, createControllerServerNode } from '../src/matter/controllerServerNode';
import { createMatterTestEnvironment } from './helpers/matterTestEnvironment';

class IdleBleScanner implements Scanner {
    type = ChannelType.BLE;

    findCommissionableDevicesContinuously(): Promise<CommissionableDevice[]> {
        return Promise.resolve(new Array<CommissionableDevice>());
    }

    getDiscoveredCommissionableDevices(): CommissionableDevice[] {
        return new Array<CommissionableDevice>();
    }

    cancelCommissionableDeviceDiscovery(): void {}

    close(): Promise<void> {
        return Promise.resolve();
    }
}

class IdleBleCentral implements Transport {
    onData(): Transport.Listener {
        return { close: () => Promise.resolve() };
    }

    close(): Promise<void> {
        return Promise.resolve();
    }

    supports(type: ChannelType): boolean {
        return type === ChannelType.BLE;
    }

    openChannel(): Promise<Channel<Bytes>> {
        return Promise.reject(new Error('not connected'));
    }
}

/**
 * BLE support installed in the environment. Without a Bluetooth adapter, bleno and noble throw when their socket
 * opens; with one, only the central side is used by a controller.
 */
class FakeBle extends Ble {
    peripheralReads = 0;

    constructor(readonly hasAdapter: boolean) {
        super();
    }

    get peripheralInterface(): BlePeripheralInterface {
        this.peripheralReads++;
        throw new Error('No such device');
    }

    get centralInterface(): Transport {
        if (!this.hasAdapter) {
            throw new Error('No such device');
        }
        return new IdleBleCentral();
    }

    get scanner(): Scanner {
        if (!this.hasAdapter) {
            throw new Error('No such device');
        }
        return new IdleBleScanner();
    }
}

describe('controller node with BLE commissioning enabled', function () {
    this.timeout(30_000);

    let environment: Environment;
    let node: ServerNode | undefined;

    async function startController(ble: FakeBle): Promise<ServerNode> {
        environment = await createMatterTestEnvironment('controller-ble');
        environment.set(Ble, ble);
        node = await createControllerServerNode(environment, { fabricLabel: 'test-fabric', ble: true });
        await node.start();
        return node;
    }

    afterEach(async () => {
        await node?.close();
        node = undefined;
    });

    it('starts on a host without a Bluetooth adapter and reports BLE as not available', async () => {
        const ble = new FakeBle(false);
        const controller = await startController(ble);

        expect(controller.lifecycle.isOnline).to.equal(true);
        expect(await controllerBleAvailable(controller)).to.equal(false);
        expect(ble.peripheralReads).to.equal(0);
    });

    it('reports BLE as available on a host with a Bluetooth adapter and never opens the peripheral side', async () => {
        const ble = new FakeBle(true);
        const controller = await startController(ble);

        expect(await controllerBleAvailable(controller)).to.equal(true);
        expect(ble.peripheralReads).to.equal(0);
    });
});
