import ChannelDetector from '@iobroker/type-detector';
import { FanControl as MatterFanControl, OnOff as MatterOnOff } from '@matter/main/clusters';
import { FanControlClient, OnOffClient } from '@matter/main/behaviors';
import type { Endpoint, ClientNode } from '@matter/main';
import { PropertyType } from '../../lib/devices/DeviceStateObject';
import type { DetectedDevice, DeviceOptions } from '../../lib/devices/GenericDevice';
import { Fan } from '../../lib/devices/Fan';
import { enableFanControlStates } from './FanControlStates';
import { GenericElectricityDataDeviceToIoBroker } from './GenericElectricityDataDeviceToIoBroker';
import type { MatterAdapter } from '../../main';

export class FanToIoBroker extends GenericElectricityDataDeviceToIoBroker {
    readonly #ioBrokerDevice: Fan;

    constructor(
        node: ClientNode,
        endpoint: Endpoint,
        rootEndpoint: Endpoint,
        adapter: MatterAdapter,
        endpointDeviceBaseId: string,
        deviceTypeName: string,
        defaultConnectionStateId: string,
        defaultName: string,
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

        this.#ioBrokerDevice = this.createIoBrokerDevice(adapter, this.enableDeviceTypeStates());
    }

    /**
     * Device types that embed a fan build their own ioBroker device on top of the shared FanControl mapping.
     * Called from this constructor, so an override must not touch its own class fields yet.
     */
    protected createIoBrokerDevice(adapter: MatterAdapter, options: DeviceOptions): Fan {
        return new Fan(
            { ...ChannelDetector.getPatterns().fan, isIoBrokerDevice: false } as DetectedDevice,
            adapter,
            options,
        );
    }

    protected enableDeviceTypeStates(): DeviceOptions {
        const endpointId = this.appEndpoint.number;

        enableFanControlStates(
            this.appEndpoint,
            (type, source) => this.enableDeviceTypeStateForAttribute(type, source),
            message => this.#ioBrokerDevice.adapter.log.debug(`${this.baseId}: ${message}`),
        );

        this.enableDeviceTypeStateForAttribute(PropertyType.Power, {
            endpointId,
            clusterId: MatterOnOff.id,
            attributeName: 'onOff',
            changeHandler: async value => {
                if (value) {
                    await this.appEndpoint.commandsOf(OnOffClient)?.on();
                } else {
                    await this.appEndpoint.commandsOf(OnOffClient)?.off();
                }
            },
        });
        // OnOff is optional on a Fan; where it is missing this is a no-op, since the call above already owns POWER.
        // fanMode is the authority for off, not percentCurrent: the Percent Rules already tie percentCurrent to
        // fanMode on Off, but a non-Off mode may equally report 0 while ramping up, which is not the fan being off.
        this.enableDeviceTypeStateForAttribute(PropertyType.Power, {
            endpointId,
            clusterId: MatterFanControl.id,
            attributeName: 'fanMode',
            convertValue: (value: MatterFanControl.FanMode) => value !== MatterFanControl.FanMode.Off,
            // High is the one non-off mode every fanModeSequence supports; FanMode.On would fit better semantically
            // but is deprecated and outside every sequence, so a server is free to reject it.
            changeHandler: async (value: boolean) => {
                await this.appEndpoint.setStateOf(FanControlClient, {
                    fanMode: value ? MatterFanControl.FanMode.High : MatterFanControl.FanMode.Off,
                });
            },
        });

        return super.enableDeviceTypeStates();
    }

    get ioBrokerDevice(): Fan {
        return this.#ioBrokerDevice;
    }
}
