import { type Behavior, type Duration, type MaybePromise, type Transitions } from '@matter/main';
import { SpeakerRequirements } from '@matter/main/devices';
import type { LevelControl } from '@matter/main/clusters';
import { IoBrokerEvents } from './IoBrokerEvents';
import { EventedTransitions } from './EventedTransitions';

export class EventedSpeakerLevelControlServer extends SpeakerRequirements.LevelControlServer {
    declare protected internal: EventedSpeakerLevelControlServer.Internal;

    override createTransitions<B extends Behavior>(config: Transitions.Configuration<B>): EventedTransitions<B> {
        const transitions = new EventedTransitions(this.endpoint, config);
        this.reactTo(transitions.currentLevel$Changed, this.#setLevel, { lock: true });
        return transitions;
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
        const transitionTime = this.internal.currentTransitionTime;
        this.internal.currentTransitionTime = undefined;
        if (transitionTime == undefined || transitionTime === 0) {
            this.state.currentLevel = level;
        }
        this.endpoint.act(agent =>
            agent.get(IoBrokerEvents).events.dimmerLevelControlled.emit(level, transitionTime, false),
        );
    }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace EventedSpeakerLevelControlServer {
    export class Internal extends SpeakerRequirements.LevelControlServer.Internal {
        currentTransitionTime?: Duration | null;
    }
}
