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
    if (!from.ble && !to.ble) {
        return false;
    }
    return !!from.ble !== !!to.ble || JSON.stringify(bleSettingsOf(from)) !== JSON.stringify(bleSettingsOf(to));
}

/** The warning about a configured port for BLE proxies that is not used, if there is one. */
export function bleProxyPortWarning(config: Partial<MatterControllerConfig>): string | undefined {
    const settings = bleSettingsOf(config);
    const { bleProxyPort } = config;
    if (settings.source !== 'proxy' || !bleProxyPort || settings.port === Number(bleProxyPort)) {
        return undefined;
    }
    return `The port ${bleProxyPort} for BLE proxies is not a number from 1 to 65535. Port ${settings.port} is used.`;
}

/** Where the controller reaches its Bluetooth radio, for the log. */
export function bleSourceText(settings: BleSettings): string {
    switch (settings.source) {
        case 'gateway':
            return `the ble-gateway adapter instance ${settings.gateway}`;
        case 'proxy':
            return `BLE proxies on ws://${settings.host}:${settings.port}/ble`;
        default:
            return 'the Bluetooth adapter of this host';
    }
}

/**
 * Whether a controller with the `next` configuration needs another Bluetooth setup than the one installed for the
 * controller created `last`. The Bluetooth adapter of this host stays open in the environment after its controller
 * stopped, and its HCI id can not change, so only a restart of the adapter helps then.
 *
 * @param last configuration of the controller created last, if there was one
 * @param localBleInstalled whether the environment has the Bluetooth adapter of this host (`ble.enable`)
 * @param next configuration of the controller to create
 */
export function localBleOutdated(
    last: Partial<MatterControllerConfig> | undefined,
    localBleInstalled: boolean,
    next: Partial<MatterControllerConfig>,
): boolean {
    return last !== undefined && localBleInstalled && bleSettingsChanged(last, next);
}
