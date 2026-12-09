import ChannelDetector from '@iobroker/type-detector';
import { Switch } from '@matter/main/clusters';
import { SwitchClient } from '@matter/main/behaviors';
import type { Endpoint, ClientNode } from '@matter/main';
import { PropertyType } from '../../lib/devices/DeviceStateObject';
import type { DetectedDevice, DeviceOptions } from '../../lib/devices/GenericDevice';
import { ButtonSensor } from '../../lib/devices/ButtonSensor';
import { Socket } from '../../lib/devices/Socket';
import type { DecodedEventData } from '@matter/main/protocol';
import { GenericDeviceToIoBroker } from './GenericDeviceToIoBroker';
import type { MatterAdapter } from '../../main';

export class GenericSwitchToIoBroker extends GenericDeviceToIoBroker {
    readonly #ioBrokerDevice: ButtonSensor | Socket;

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

        const features = this.appEndpoint.behaviors.typeFor(SwitchClient)?.features;

        if (features?.momentarySwitch) {
            // Momentary switch is mapped to a ButtonSensor
            this.#ioBrokerDevice = new ButtonSensor(
                { ...ChannelDetector.getPatterns().buttonSensor, isIoBrokerDevice: false } as DetectedDevice,
                adapter,
                this.enableMomentarySwitchDeviceTypeStates(),
            );
        } else {
            // A Latching Switch (only other option) is mapped to a Socket
            this.#ioBrokerDevice = new Socket(
                { ...ChannelDetector.getPatterns().socket, isIoBrokerDevice: false } as DetectedDevice,
                adapter,
                this.enableLatchingSwitchDeviceTypeStates(),
            );
        }
    }

    protected enableMomentarySwitchDeviceTypeStates(): DeviceOptions {
        /*this.enableDeviceTypeStateForAttribute(PropertyType.Press, {
            endpointId: this.appEndpoint.number,
            clusterId: Switch.id,
            attributeName: 'currentPosition',
            convertValue: value => value !== 0,
        });*/
        const features = this.appEndpoint.behaviors.typeFor(SwitchClient)?.features;
        // Move to event for now
        this.enableDeviceTypeStateForEvent(PropertyType.Press, {
            endpointId: this.appEndpoint.number,
            clusterId: Switch.id,
            ...shortPressEvent(features),
        });

        if (features?.momentarySwitchLongPress) {
            this.enableDeviceTypeStateForEvent(PropertyType.PressLong, {
                endpointId: this.appEndpoint.number,
                clusterId: Switch.id,
                eventName: 'longPress',
                convertValue: () => true,
            });
            this.enableDeviceTypeStateForEvent(PropertyType.PressLong, {
                endpointId: this.appEndpoint.number,
                clusterId: Switch.id,
                eventName: 'longRelease',
                convertValue: () => false,
            });
        }
        return this.enableDeviceTypeStates();
    }

    protected enableLatchingSwitchDeviceTypeStates(): DeviceOptions {
        this.enableDeviceTypeStateForAttribute(PropertyType.PowerActual, {
            endpointId: this.appEndpoint.number,
            clusterId: Switch.id,
            attributeName: 'currentPosition',
            convertValue: value => value !== 0,
        });

        return this.enableDeviceTypeStates();
    }

    get ioBrokerDevice(): ButtonSensor | Socket {
        return this.#ioBrokerDevice;
    }
}

/**
 * The event that ends a short press, which is what PRESS reports. Without long-press detection every press is short,
 * so InitialPress reports it at once. With it, InitialPress also starts every long press (Matter 1.6 spec 1.13.7.1),
 * so PRESS waits for ShortRelease. An ActionSwitch sends no ShortRelease (spec 1.13.8.2); its MultiPressComplete
 * follows short presses only, and a count of 0 is an aborted press.
 */
function shortPressEvent(
    features: { momentarySwitchLongPress?: boolean; momentarySwitchRelease?: boolean; actionSwitch?: boolean } = {},
): { eventName: string; convertValue: (property: PropertyType, event: DecodedEventData<any>) => true | undefined } {
    if (features.momentarySwitchLongPress && features.actionSwitch) {
        return {
            eventName: 'multiPressComplete',
            convertValue: (_property, event) => (event.data?.totalNumberOfPressesCounted > 0 ? true : undefined),
        };
    }
    if (features.momentarySwitchLongPress && features.momentarySwitchRelease) {
        return { eventName: 'shortRelease', convertValue: () => true };
    }
    return { eventName: 'initialPress', convertValue: () => true };
}
