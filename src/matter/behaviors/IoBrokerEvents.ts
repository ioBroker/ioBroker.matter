import { Behavior, type Duration, Observable } from '@matter/main';
import type { MovementType, MovementDirection } from '@matter/main/behaviors';

export class IoBrokerEvents extends Behavior {
    static override readonly id = 'ioBrokerEvents';
    static override readonly early = true;

    declare events: IoBrokerEvents.Events;
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace IoBrokerEvents {
    /**
     * `transitionTime` is a `Duration` in ms, the unit in which matter.js passes it to the LevelControl and
     * ColorControl `*Logic` methods. It is null when a level command gives no transition time, and undefined for a
     * command without a target, such as Move.
     */
    export class Events extends Behavior.Events {
        // OnOff cluster events
        onOffControlled = new Observable<[boolean]>();

        // LevelControl cluster events
        /** `offAtMinLevel`: the command turns the device off once its level reaches MinLevel (Level Control 1.6.7.6). */
        dimmerLevelControlled = new Observable<
            [level: number, transitionTime: Duration | null | undefined, offAtMinLevel: boolean]
        >();

        // ColorControl cluster events
        colorTemperatureControlled = new Observable<
            [colorTemperatureMireds: number, transitionTime: Duration | null | undefined]
        >();
        colorMovementStopped = new Observable<[]>(); // TODO
        colorXyControlled = new Observable<[x: number, y: number, transitionTime: Duration | null | undefined]>();
        colorHueControlled = new Observable<
            [hue: number, transitionTime: Duration | null | undefined, isEnhancedHue: boolean]
        >();
        colorSaturationControlled = new Observable<[saturation: number, transitionTime: Duration | null | undefined]>();
        colorHueSaturationControlled = new Observable<
            [hue: number, saturation: number, transitionTime: Duration | null | undefined]
        >();
        colorHueAndSaturationMovementStopped = new Observable<[]>(); // TODO

        // WindowCovering cluster events
        windowCoveringTriggerMovement = new Observable<
            [
                type: MovementType,
                reversed: boolean,
                direction: MovementDirection,
                targetPercent100ths: number | undefined,
            ]
        >();
        windowCoveringStopMovement = new Observable<[]>();
    }
}
