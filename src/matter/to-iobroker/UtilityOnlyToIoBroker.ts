import ChannelDetector from '@iobroker/type-detector';
import type { Endpoint, ClientNode } from '@matter/main';
import { PowerSourceClient } from '@matter/main/behaviors';
import type { ElectricityDataDevice } from '../../lib/devices/ElectricityDataDevice';
import type { DetectedDevice } from '../../lib/devices/GenericDevice';
import { Light } from '../../lib/devices/Light';
import { GenericElectricityDataDeviceToIoBroker } from './GenericElectricityDataDeviceToIoBroker';
import { type StructuredJsonFormData, TranslatableText } from '../../lib/JsonConfigUtils';
import type { MatterAdapter } from '../../main';

export class UtilityOnlyToIoBroker extends GenericElectricityDataDeviceToIoBroker {
    readonly #ioBrokerDevice: ElectricityDataDevice;
    readonly #deviceTypeSupported;

    constructor(
        node: ClientNode,
        endpoint: Endpoint,
        rootEndpoint: Endpoint,
        adapter: MatterAdapter,
        endpointDeviceBaseId: string,
        deviceTypeName: string,
        defaultConnectionStateId: string,
        defaultName: string,
        deviceTypeSupported: boolean,
    ) {
        super(
            adapter,
            node,
            endpoint,
            rootEndpoint,
            endpointDeviceBaseId,
            deviceTypeName,
            defaultConnectionStateId,
            defaultName,
        );

        this.#deviceTypeSupported = deviceTypeSupported;
        this.#ioBrokerDevice = new Light(
            // TODO: Change to something generic like ElectricityDataDevice that we need to define first
            { ...ChannelDetector.getPatterns().light, isIoBrokerDevice: false } as DetectedDevice,
            adapter,
            this.enableDeviceTypeStates(),
        );
    }

    override get deviceTypeSupported(): boolean {
        return this.#deviceTypeSupported;
    }

    override get ioBrokerDeviceType(): string | undefined {
        return 'ElectricityDataDevice';
    }

    override get iconDeviceType(): string | undefined {
        switch (this.deviceType) {
            case 'ElectricalSensor':
                // Electrical sensor icon
                return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+DQogICAgPHBhdGggZmlsbD0iY3VycmVudENvbG9yIiBkPSJtMjIgMjAuNTktNC42OS00LjY5QzE4LjM3IDE0LjU1IDE5IDEyLjg1IDE5IDExYzAtNC40Mi0zLjU4LTgtOC04LTQuMDggMC03LjQ0IDMuMDUtNy45MyA3aDIuMDJDNS41NyA3LjE3IDguMDMgNSAxMSA1YzMuMzEgMCA2IDIuNjkgNiA2cy0yLjY5IDYtNiA2Yy0yLjQyIDAtNC41LTEuNDQtNS40NS0zLjVIMy40QzQuNDUgMTYuNjkgNy40NiAxOSAxMSAxOWMxLjg1IDAgMy41NS0uNjMgNC45LTEuNjlMMjAuNTkgMjJ6IiAvPg0KICAgIDxwYXRoIGZpbGw9ImN1cnJlbnRDb2xvciIgZD0iTTguNDMgOS42OSA5LjY1IDE1aDEuNjRsMS4yNi0zLjc4Ljk1IDIuMjhoMlYxMmgtMWwtMS4yNS0zaC0xLjU0bC0xLjEyIDMuMzdMOS4zNSA3SDcuN2wtMS4yNSA0SDF2MS41aDYuNTV6IiAvPg0KPC9zdmc+';
            case 'BridgedNode':
            case 'PowerSource': {
                const powerSource = this.appEndpoint.maybeStateOf(PowerSourceClient);
                if (powerSource) {
                    const features = this.appEndpoint.behaviors.typeFor(PowerSourceClient)?.features;
                    if ((features?.battery && !features?.wired) || powerSource.batChargeLevel !== undefined) {
                        // Battery icon
                        return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+DQogICAgPHBhdGggZmlsbD0iY3VycmVudENvbG9yIiBkPSJNMTUuNjcgNEgxNFYyaC00djJIOC4zM0M3LjYgNCA3IDQuNiA3IDUuMzN2MTUuMzNDNyAyMS40IDcuNiAyMiA4LjMzIDIyaDcuMzNjLjc0IDAgMS4zNC0uNiAxLjM0LTEuMzNWNS4zM0MxNyA0LjYgMTYuNCA0IDE1LjY3IDQiIC8+DQo8L3N2Zz4=';
                    } else if (
                        this.deviceType !== 'BridgedNode' &&
                        (features?.wired || powerSource.wiredCurrentType !== undefined)
                    ) {
                        // Wired icon
                        return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+DQogICAgPHBhdGggZmlsbD0iY3VycmVudENvbG9yIiBkPSJNMTYuMDEgNyAxNiAzaC0ydjRoLTRWM0g4djRoLS4wMUM3IDYuOTkgNiA3Ljk5IDYgOC45OXY1LjQ5TDkuNSAxOHYzaDV2LTNsMy41LTMuNTF2LTUuNWMwLTEtMS0yLTEuOTktMS45OSIgLz4NCjwvc3ZnPg==';
                    }
                }
                if (this.deviceType === 'BridgedNode') {
                    return 'node';
                }
            }
            // eslint-disable-next-line no-fallthrough
            default:
                if (this.#deviceTypeSupported) {
                    const icon = super.iconDeviceType;
                    if (icon) {
                        return icon;
                    }
                }
                // Questionmark icon
                return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgPg0KICAgIDxwYXRoIGZpbGw9ImN1cnJlbnRDb2xvciIgZD0iTTExLjA3IDEyLjg1Yy43Ny0xLjM5IDIuMjUtMi4yMSAzLjExLTMuNDQuOTEtMS4yOS40LTMuNy0yLjE4LTMuNy0xLjY5IDAtMi41MiAxLjI4LTIuODcgMi4zNEw2LjU0IDYuOTZDNy4yNSA0LjgzIDkuMTggMyAxMS45OSAzYzIuMzUgMCAzLjk2IDEuMDcgNC43OCAyLjQxLjcgMS4xNSAxLjExIDMuMy4wMyA0LjktMS4yIDEuNzctMi4zNSAyLjMxLTIuOTcgMy40NS0uMjUuNDYtLjM1Ljc2LS4zNSAyLjI0aC0yLjg5Yy0uMDEtLjc4LS4xMy0yLjA1LjQ4LTMuMTVNMTQgMjBjMCAxLjEtLjkgMi0yIDJzLTItLjktMi0yIC45LTIgMi0yIDIgLjkgMiAyIj48L3BhdGg+DQo8L3N2Zz4=';
        }
    }

    get ioBrokerDevice(): ElectricityDataDevice {
        return this.#ioBrokerDevice;
    }

    override getDeviceDetails(nodeConnected: boolean): StructuredJsonFormData {
        const details = super.getDeviceDetails(nodeConnected);

        const unsupportedInfo = {
            __header__UnsupportedNotice: 'This Device type is not automatically mapped to ioBroker!',
            __text__UnsupportedNotice1: new TranslatableText(
                'For this device type (%s) no mapping is defined yet to ioBroker device structures. Please report this as an Issue with the Debug details from the Node tile and Endpoint information.',
                this.deviceType,
            ),
            __text__UnsupportedNotice2:
                'The Matter Application cluster details have been exposed in the ioBroker objects. You can see all attributes and information and also invoke commands on the device. For commands you might need to consult the Matter Application Cluster specification.',
        };

        if (!this.#deviceTypeSupported) {
            if (details.states) {
                details.states = {
                    ...unsupportedInfo,
                    ...details.states,
                };
            }
            details.details = {
                ...unsupportedInfo,
                ...details.details,
            };
        }

        return details;
    }
}
