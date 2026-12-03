import { Behavior, Observable } from '@matter/main';
import type { MovementType, MovementDirection } from '@matter/main/behaviors';

export class IoBrokerEvents extends Behavior {
    static override readonly id = 'ioBrokerEvents';
    static override readonly early = true;

    declare events: IoBrokerEvents.Events;
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace IoBrokerEvents {
    export class Events extends Behavior.Events {
        // OnOff cluster events
        onOffControlled = new Observable<[boolean]>();

        // LevelControl cluster events
        /** `offAtMinLevel`: the command turns the device off once its level reaches MinLevel (Level Control 1.6.7.6). */
        dimmerLevelControlled = new Observable<
            [level: number, transitionTime: number | null | undefined, offAtMinLevel: boolean]
        >();

        // ColorControl cluster events
        colorTemperatureControlled = new Observable<
            [colorTemperatureMireds: number, transitionTime: number | null | undefined]
        >();
        colorMovementStopped = new Observable<[]>(); // TODO
        colorXyControlled = new Observable<[x: number, y: number, transitionTime: number | null | undefined]>();
        colorHueControlled = new Observable<
            [hue: number, transitionTime: number | null | undefined, isEnhancedHue: boolean]
        >();
        colorSaturationControlled = new Observable<[saturation: number, transitionTime: number | null | undefined]>();
        colorHueSaturationControlled = new Observable<
            [hue: number, saturation: number, transitionTime: number | null | undefined]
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
