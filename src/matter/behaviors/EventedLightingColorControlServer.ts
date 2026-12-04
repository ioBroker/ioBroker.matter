import { MaybePromise, type Behavior, type Duration, type Transitions } from '@matter/main';
import { ColorTemperatureLightRequirements, ExtendedColorLightRequirements } from '@matter/main/devices';
import { IoBrokerEvents } from './IoBrokerEvents';
import { ColorControl } from '@matter/main/clusters';
import { EventedTransitions } from './EventedTransitions';

/** Largest CurrentX/CurrentY value (Color Control 3.2.7.5/3.2.7.6). */
const MAX_CIE_XY_VALUE = 0xfeff;

export class EventedColorTemperatureColorControlServer extends ColorTemperatureLightRequirements.ColorControlServer {
    declare protected internal: EventedColorTemperatureColorControlServer.Internal;

    override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>): EventedTransitions<B> {
        const transitions = new EventedTransitions(this.endpoint, config);
        this.reactTo(transitions.colorTemperatureMireds$Changed, this.#setColorTemperatureMireds, { lock: true });
        return transitions;
    }

    #setColorTemperatureMireds(colorTemperatureMireds: number): void {
        const transitionTime = this.internal.currentTransitionTime;
        this.internal.currentTransitionTime = undefined;
        if (transitionTime == undefined || transitionTime === 0) {
            this.state.colorTemperatureMireds = colorTemperatureMireds;
        }
        this.endpoint.act(agent =>
            agent.get(IoBrokerEvents).events.colorTemperatureControlled.emit(colorTemperatureMireds, transitionTime),
        );
    }

    override moveToColorTemperatureLogic(targetMireds: number, transitionTime: Duration): MaybePromise {
        this.internal.currentTransitionTime = transitionTime;
        return super.moveToColorTemperatureLogic(targetMireds, transitionTime);
    }

    override moveColorTemperatureLogic(
        moveMode: ColorControl.MoveMode,
        rate: number,
        colorTemperatureMinimumMireds: number,
        colorTemperatureMaximumMireds: number,
    ): MaybePromise {
        this.internal.currentTransitionTime = undefined;
        return super.moveColorTemperatureLogic(
            moveMode,
            rate,
            colorTemperatureMinimumMireds,
            colorTemperatureMaximumMireds,
        );
    }

    override stepColorTemperatureLogic(
        stepMode: ColorControl.StepMode,
        stepSize: number,
        transitionTime: Duration,
        colorTemperatureMinimumMireds: number,
        colorTemperatureMaximumMireds: number,
    ): MaybePromise {
        this.internal.currentTransitionTime = transitionTime;
        return super.stepColorTemperatureLogic(
            stepMode,
            stepSize,
            transitionTime,
            colorTemperatureMinimumMireds,
            colorTemperatureMaximumMireds,
        );
    }

    override stopMoveStepLogic(): MaybePromise {
        this.internal.currentTransitionTime = undefined;
        const result = super.stopMoveStepLogic();
        return MaybePromise.then(result, () =>
            this.endpoint.act(agent => agent.get(IoBrokerEvents).events.colorMovementStopped.emit()),
        );
    }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace EventedColorTemperatureColorControlServer {
    export class Internal extends ColorTemperatureLightRequirements.ColorControlServer.Internal {
        currentTransitionTime?: Duration | null;
    }
}

export class EventedExtendedColorXyColorControlServer extends ExtendedColorLightRequirements.ColorControlServer {
    declare protected internal: EventedExtendedColorXyColorControlServer.Internal;

    override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>): EventedTransitions<B> {
        const transitions = new EventedTransitions(this.endpoint, config);
        this.reactTo(transitions.colorTemperatureMireds$Changed, this.#setColorTemperatureMireds, { lock: true });
        return transitions;
    }

    #setColorTemperatureMireds(colorTemperatureMireds: number): void {
        const transitionTime = this.internal.currentTransitionTime;
        this.internal.currentTransitionTime = undefined;
        if (transitionTime == undefined || transitionTime === 0) {
            this.state.colorTemperatureMireds = colorTemperatureMireds;
        }
        this.endpoint.act(agent =>
            agent.get(IoBrokerEvents).events.colorTemperatureControlled.emit(colorTemperatureMireds, transitionTime),
        );
    }

    override moveToColorTemperatureLogic(targetMireds: number, transitionTime: Duration): MaybePromise {
        this.internal.currentTransitionTime = transitionTime;
        return super.moveToColorTemperatureLogic(targetMireds, transitionTime);
    }

    override moveColorTemperatureLogic(
        moveMode: ColorControl.MoveMode,
        rate: number,
        colorTemperatureMinimumMireds: number,
        colorTemperatureMaximumMireds: number,
    ): MaybePromise {
        this.internal.currentTransitionTime = undefined;
        return super.moveColorTemperatureLogic(
            moveMode,
            rate,
            colorTemperatureMinimumMireds,
            colorTemperatureMaximumMireds,
        );
    }

    override stepColorTemperatureLogic(
        stepMode: ColorControl.StepMode,
        stepSize: number,
        transitionTime: Duration,
        colorTemperatureMinimumMireds: number,
        colorTemperatureMaximumMireds: number,
    ): MaybePromise {
        this.internal.currentTransitionTime = transitionTime;
        return super.stepColorTemperatureLogic(
            stepMode,
            stepSize,
            transitionTime,
            colorTemperatureMinimumMireds,
            colorTemperatureMaximumMireds,
        );
    }

    override stopMoveStepLogic(): MaybePromise {
        this.internal.currentTransitionTime = undefined;
        const result = super.stopMoveStepLogic();
        return MaybePromise.then(result, () =>
            this.endpoint.act(agent => agent.get(IoBrokerEvents).events.colorMovementStopped.emit()),
        );
    }

    /** The ioBroker device runs the transition, so it gets the target x and y together in one event. */
    override moveToColorLogic(targetX: number, targetY: number, transitionTime: Duration): MaybePromise {
        return this.#controlXy(targetX, targetY, transitionTime);
    }

    override stepColorLogic(stepX: number, stepY: number, transitionTime: Duration): MaybePromise {
        return this.#controlXy(this.state.currentX + stepX, this.state.currentY + stepY, transitionTime);
    }

    #controlXy(targetX: number, targetY: number, transitionTime: Duration): MaybePromise {
        const x = Math.min(Math.max(targetX, 0), MAX_CIE_XY_VALUE);
        const y = Math.min(Math.max(targetY, 0), MAX_CIE_XY_VALUE);
        if (transitionTime === 0) {
            this.state.currentX = x;
            this.state.currentY = y;
        }
        return this.endpoint.act(agent =>
            agent.get(IoBrokerEvents).events.colorXyControlled.emit(x, y, transitionTime),
        );
    }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace EventedExtendedColorXyColorControlServer {
    export class Internal extends ExtendedColorLightRequirements.ColorControlServer.Internal {
        currentTransitionTime?: Duration | null;
    }
}

const BaseHueSaturationColorControlServer = EventedExtendedColorXyColorControlServer.with(
    ColorControl.Feature.ColorTemperature,
    ColorControl.Feature.Xy,
    ColorControl.Feature.HueSaturation,
);

export class EventedExtendedColorHueSaturationColorControlServer extends BaseHueSaturationColorControlServer {
    declare protected internal: EventedExtendedColorHueSaturationColorControlServer.Internal;

    override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>): EventedTransitions<B> {
        const transitions = super.createTransitions(config) as EventedTransitions<B>;
        this.reactTo(transitions.currentHue$Changed, this.#setHue, { lock: true });
        this.reactTo(transitions.currentSaturation$Changed, this.#setSaturation, { lock: true });
        return transitions;
    }

    #setHue(hue: number): void {
        const transitionTime = this.internal.currentTransitionTime;
        this.internal.currentTransitionTime = undefined;
        if (transitionTime == undefined || transitionTime === 0) {
            this.state.currentHue = hue;
        }
        if (this.internal.blockEvents.has('hue')) {
            this.internal.blockEvents.delete('hue');
            return;
        }
        this.endpoint.act(agent =>
            agent.get(IoBrokerEvents).events.colorHueControlled.emit(hue, transitionTime, false),
        );
    }

    #setSaturation(saturation: number): void {
        const transitionTime = this.internal.currentTransitionTime;
        this.internal.currentTransitionTime = undefined;
        if (transitionTime == undefined || transitionTime === 0) {
            this.state.currentSaturation = saturation;
        }
        if (this.internal.blockEvents.has('saturation')) {
            this.internal.blockEvents.delete('saturation');
            return;
        }
        this.endpoint.act(agent =>
            agent.get(IoBrokerEvents).events.colorSaturationControlled.emit(saturation, transitionTime),
        );
    }

    override moveToHueLogic(
        targetHue: number,
        direction: ColorControl.Direction,
        transitionTime: Duration,
        isEnhancedHue: boolean,
    ): MaybePromise {
        this.internal.currentTransitionTime = transitionTime;
        return super.moveToHueLogic(targetHue, direction, transitionTime, isEnhancedHue);
    }

    override moveHueLogic(moveMode: ColorControl.MoveMode, rate: number, isEnhancedHue: boolean): MaybePromise {
        this.internal.currentTransitionTime = undefined;
        return super.moveHueLogic(moveMode, rate, isEnhancedHue);
    }

    override stepHueLogic(
        stepMode: ColorControl.StepMode,
        stepSize: number,
        transitionTime: Duration,
        isEnhancedHue: boolean,
    ): MaybePromise {
        this.internal.currentTransitionTime = transitionTime;
        return super.stepHueLogic(stepMode, stepSize, transitionTime, isEnhancedHue);
    }

    override stopHueAndSaturationMovement(): MaybePromise {
        this.internal.currentTransitionTime = undefined;
        const result = super.stopHueAndSaturationMovement();
        return MaybePromise.then(result, () =>
            this.endpoint.act(agent => agent.get(IoBrokerEvents).events.colorHueAndSaturationMovementStopped.emit()),
        );
    }

    override moveToSaturationLogic(targetSaturation: number, transitionTime: Duration): MaybePromise {
        this.internal.currentTransitionTime = transitionTime;
        return super.moveToSaturationLogic(targetSaturation, transitionTime);
    }

    override moveSaturationLogic(moveMode: ColorControl.MoveMode, rate: number): MaybePromise {
        this.internal.currentTransitionTime = undefined;
        return super.moveSaturationLogic(moveMode, rate);
    }

    override stepSaturationLogic(
        stepMode: ColorControl.StepMode,
        stepSize: number,
        transitionTime: Duration,
    ): MaybePromise {
        this.internal.currentTransitionTime = transitionTime;
        return super.stepSaturationLogic(stepMode, stepSize, transitionTime);
    }

    override moveToHueAndSaturationLogic(
        targetHue: number,
        targetSaturation: number,
        transitionTime: Duration,
    ): MaybePromise {
        this.internal.blockEvents.set('hue', true);
        this.internal.blockEvents.set('saturation', true);
        const result = super.moveToHueAndSaturationLogic(targetHue, targetSaturation, transitionTime);
        return MaybePromise.then(result, () =>
            this.endpoint.act(agent =>
                agent
                    .get(IoBrokerEvents)
                    .events.colorHueSaturationControlled.emit(targetHue, targetSaturation, transitionTime),
            ),
        );
    }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace EventedExtendedColorHueSaturationColorControlServer {
    export class Internal extends BaseHueSaturationColorControlServer.Internal {
        /** Block Events for the "Hue and Saturation" case to not receive multiple events */
        blockEvents: Map<string, boolean> = new Map();

        /** Current transition instance for the color control */
        eventedTransitions?: EventedTransitions<Behavior>;
    }
}
