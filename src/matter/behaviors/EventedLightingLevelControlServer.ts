import { type Behavior, type Duration, type MaybePromise, type Transitions } from '@matter/main';
import { DimmableLightRequirements } from '@matter/main/devices';
import type { LevelControl } from '@matter/main/clusters';
import { IoBrokerEvents } from './IoBrokerEvents';
import { EventedTransitions } from './EventedTransitions';

export class EventedLightingLevelControlServer extends DimmableLightRequirements.LevelControlServer {
    declare protected internal: EventedLightingLevelControlServer.Internal;

    override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>): EventedTransitions<B> {
        const transitions = new EventedTransitions(this.endpoint, config);
        this.reactTo(transitions.currentLevel$Changed, this.#setLevel, { lock: true });
        return transitions;
    }

    /**
     * matter.js turns OnOff off at the commit of a "with on/off" command that ends at MinLevel (Level Control 1.6.7.6),
     * but the level reaches the ioBroker device only after that commit. The command is marked instead, and
     * `OnOffLevelMapping` turns the device off once it reports MinLevel.
     */
    override transition(
        targetLevel?: number,
        changePerS?: number | null | ((currentLevel: number) => number),
        withOnOff = false,
        options: LevelControl.Options = {},
    ): MaybePromise {
        this.internal.offAtMinLevel = withOnOff && targetLevel !== undefined && targetLevel <= this.minLevel;
        return super.transition(targetLevel, changePerS, withOnOff, options);
    }

    override moveToLevelLogic(
        level: number,
        transitionTime: Duration | null,
        withOnOff: boolean,
        options?: LevelControl.Options,
    ): MaybePromise {
        this.internal.currentTransitionTime = transitionTime;
        return super.moveToLevelLogic(level, transitionTime, withOnOff, options);
    }

    override moveLogic(
        moveMode: LevelControl.MoveMode,
        rate: number | null,
        withOnOff: boolean,
        options?: LevelControl.Options,
    ): MaybePromise {
        this.internal.currentTransitionTime = undefined;
        return super.moveLogic(moveMode, rate, withOnOff, options);
    }

    override stepLogic(
        stepMode: LevelControl.StepMode,
        stepSize: number,
        transitionTime: Duration | null,
        withOnOff: boolean,
        options?: LevelControl.Options,
    ): MaybePromise {
        this.internal.currentTransitionTime = transitionTime;
        return super.stepLogic(stepMode, stepSize, transitionTime, withOnOff, options);
    }

    override stopLogic(options?: LevelControl.Options): MaybePromise {
        this.internal.currentTransitionTime = undefined;
        return super.stopLogic(options);
    }

    #setLevel(level: number): void {
        const { currentTransitionTime: transitionTime, offAtMinLevel } = this.internal;
        this.internal.currentTransitionTime = undefined;
        if (transitionTime == undefined || transitionTime === 0) {
            this.state.currentLevel = level;
        }
        this.endpoint.act(agent =>
            agent.get(IoBrokerEvents).events.dimmerLevelControlled.emit(level, transitionTime, offAtMinLevel),
        );
    }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace EventedLightingLevelControlServer {
    export class Internal extends DimmableLightRequirements.LevelControlServer.Internal {
        currentTransitionTime?: Duration | null;
        offAtMinLevel = false;
    }
}
