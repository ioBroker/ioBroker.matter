import { ControllerBehavior, type Environment, ServerNode } from '@matter/main';

/**
 * Creates the ServerNode that runs the controller.
 *
 * `ble` enables BLE commissioning as a central. When the BLE central can not be initialized (no Bluetooth adapter),
 * matter.js logs the error at node start and turns BLE commissioning off; {@link controllerBleAvailable} then
 * returns false.
 */
export function createControllerServerNode(
    environment: Environment,
    { fabricLabel, ble }: { fabricLabel: string; ble: boolean },
): Promise<ServerNode> {
    return ServerNode.create(ServerNode.RootEndpoint.with(ControllerBehavior), {
        environment,
        id: 'controller',
        // A controller is never commissionable itself, and subscription persistence is a device feature.
        commissioning: { enabled: false },
        subscriptions: { persistenceEnabled: false },
        // network.ble is the BLE peripheral a commissionable device advertises on. It defaults to on as soon as BLE
        // is installed in the environment, and its Bluetooth socket opens at node start and throws without an adapter.
        network: { ble: false, tcp: true, transportPreference: 'tcp' },
        controller: { adminFabricLabel: fabricLabel, ble },
    });
}

/**
 * Whether BLE commissioning is active on a started node from {@link createControllerServerNode}. The controller
 * behavior initializes on first use, and that is where matter.js turns BLE off, so this loads it first.
 */
export async function controllerBleAvailable(serverNode: ServerNode): Promise<boolean> {
    return serverNode.act(async agent => (await agent.load(ControllerBehavior)).state.ble === true);
}
