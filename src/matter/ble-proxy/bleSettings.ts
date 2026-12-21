import type { BleSource, MatterControllerConfig } from '../../ioBrokerTypes';

/** The port of the `/ble` WebSocket. The clients of matterjs-server use it by default too. */
export const DEFAULT_BLE_PROXY_PORT = 5580;
/** The protocol has no login, so other hosts only get in when the user opens the port for them. */
export const DEFAULT_BLE_PROXY_HOST = '127.0.0.1';
export const DEFAULT_BLE_GATEWAY = 'ble-gateway.0';

/** Where the Bluetooth radio of the controller is, with the defaults filled in. */
export type BleSettings =
    | { source: 'local'; hciId: string }
    | { source: 'gateway'; gateway: string }
    | { source: 'proxy'; port: number; host: string };

export function bleSettingsOf(config: Partial<MatterControllerConfig>): BleSettings {
    const source: BleSource = config.bleSource ?? 'local';
    switch (source) {
        case 'gateway':
            return { source, gateway: config.bleGateway?.trim() || DEFAULT_BLE_GATEWAY };
        case 'proxy': {
            const port = Number(config.bleProxyPort);
            return {
                source,
                port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_BLE_PROXY_PORT,
                host: config.bleProxyHost?.trim() || DEFAULT_BLE_PROXY_HOST,
            };
        }
        default:
            return { source: 'local', hciId: config.hciId ?? '' };
    }
}

/** Whether the change from one configuration to the other needs a new start with other Bluetooth settings. */
export function bleSettingsChanged(
    from: Partial<MatterControllerConfig>,
    to: Partial<MatterControllerConfig>,
): boolean {
    return !!from.ble !== !!to.ble || JSON.stringify(bleSettingsOf(from)) !== JSON.stringify(bleSettingsOf(to));
}
