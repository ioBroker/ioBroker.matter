import type { Endpoint } from '@matter/main';
import { LevelControlClient, OnOffClient } from '@matter/main/behaviors';
import type { LevelScale } from '../ConversionUtils';

/** The OnOff and LevelControl clusters of a remote Matter device, as {@link OnOffLevelCommands} uses them. */
export interface OnOffLevelTarget {
    /** OnOff as last reported by the device. */
    isOn(): boolean;
    /** CurrentLevel as last reported by the device. */
    currentLevel(): number | null | undefined;
    on(): Promise<void>;
    off(): Promise<void>;
    /** Sends MoveToLevel, also when the device is off; `transitionTime` is in 1/10 s, null for the device default. */
    moveToLevel(level: number, transitionTime: number | null): Promise<void>;
    /** Whether the LevelControl cluster has the OnOff feature, so the "with on/off" commands switch OnOff. */
    hasOnOffCoupling(): boolean;
    /** Sends MoveToLevelWithOnOff, which turns the device on first for a level above MinLevel. */
    moveToLevelWithOnOff(level: number, transitionTime: number | null): Promise<void>;
}

/** Options of {@link OnOffLevelCommands}. */
export interface OnOffLevelOptions {
    /**
     * The current ioBroker level in percent. When given, a level 0 stays 0 while the device is off, instead of showing
     * the device level. For lights only: a power true then turns the device on at MaxLevel, which a speaker must not do.
     */
    ioBrokerLevel?: () => number | null | undefined;
}

/** MinLevel and MaxLevel of a device. */
export interface LevelRange {
    min: number;
    max: number;
}

/**
 * Turns the ioBroker power and level states of a controlled Matter device into OnOff and LevelControl commands.
 * One instance owns both states, so the two cannot disagree about what "off" means.
 *
 * In ioBroker level 0 means off. In Matter off is OnOff false and CurrentLevel keeps its value. By default the ioBroker
 * level always shows the device level and only the power state says whether the device is on:
 *
 * | ioBroker write | Device off                                       | Device on                              |
 * | -------------- | ------------------------------------------------ | -------------------------------------- |
 * | power true     | On                                               | On                                     |
 * | power false    | Off                                              | Off                                    |
 * | level 0        | Off, level state = device level                  | Off, level state = device level        |
 * | level > 0      | MoveToLevelWithOnOff, or On then MoveToLevel (*) | MoveToLevel (with the transition time) |
 *
 * With {@link OnOffLevelOptions.ioBrokerLevel} a level 0 write turns the device off and the level state stays 0, as
 * ioBroker users of a dimmer expect. {@link levelPercent} converts level reports to 0 while the level state is 0 and
 * the device is off, also after an adapter restart, and while the "Off pending" flag is set. The flag covers the time
 * from the level 0 write until the device reports its OnOff: an Off fades CurrentLevel to the minimum and back to the
 * stored level (Level Control § 1.6.4.1.1, Table 2), and OnOff can stay true during that fade.
 *
 * | Event                                  | "Off pending" flag |
 * | -------------------------------------- | ------------------ |
 * | level 0 write while the device is on   | set before Off     |
 * | the Off of that write fails            | cleared            |
 * | OnOff report                           | cleared            |
 * | power true                             | cleared once On    |
 * | level > 0                              | cleared once On    |
 * | power false                            | kept               |
 *
 * While level reports are held at 0, a power true turns the device on at MaxLevel and writes that level, because the
 * level the user chose was 0. A level > 0 that turns the device on, also while the flag is set, writes that level,
 * because the reports of the turn-on can arrive while they are still held at 0. Each power or level write that
 * changes the level state does so at its end, so with these writes in order the last of them wins; level reports are
 * not part of that order. A device turned on by something else writes its own level, see
 * {@link deviceOnOffChanged}. A power false keeps the level, so the next On restores it.
 *
 * (*) MoveToLevelWithOnOff is used for a level above MinLevel when the LevelControl cluster has the OnOff feature,
 * which couples the command to OnOff (Matter 1.6.1, Level Control cluster § 1.6.4.1.2). It turns the device on
 * before it moves (§ 1.6.7.6). In all other cases the device gets On first and MoveToLevel after it. Both orders keep
 * an On that restores a stored level, like the On of a pump (Device Library § 5.5.6.1, Table 4), from overwriting
 * the new level. A device that is off moves with its default transition time.
 *
 * A device counts as off from an Off this class sends until the device reports a change of OnOff or this class turns
 * it on, because its last report can still say on: the device reports OnOff after the command, and a light can keep
 * OnOff true during its Off fade. A level above 0 in that time turns the device on as in the "Device off" column. An
 * Off that fails keeps this state of an earlier Off.
 *
 * Power and level writes run one after another in the order they are called, so a write sees the state the previous
 * one left. A speaker passes "not muted" as power. The level is clamped to {@link levelRange}, which the converter sets
 * from the device's MinLevel and MaxLevel once they are known.
 */
export class OnOffLevelCommands {
    readonly #target: OnOffLevelTarget;
    readonly #scale: LevelScale;
    readonly #updateIoBrokerLevel: (percent: number) => Promise<void>;
    readonly #ioBrokerLevel?: () => number | null | undefined;
    /** See the "Off pending" table of the class. */
    #levelZeroOffPending = false;
    /** Whether the device counts as off after an Off this class sent, as the class describes. */
    #offSent = false;
    #writes: Promise<void> = Promise.resolve();
    levelRange: LevelRange;

    /**
     * @param target the Matter device
     * @param scale percent to CurrentLevel conversion of the device type
     * @param updateIoBrokerLevel writes the level state with ack, without sending a command
     * @param levelRange initial MinLevel/MaxLevel, until the device reports its own
     */
    constructor(
        target: OnOffLevelTarget,
        scale: LevelScale,
        updateIoBrokerLevel: (percent: number) => Promise<void>,
        levelRange: LevelRange,
        options: OnOffLevelOptions = {},
    ) {
        this.#target = target;
        this.#scale = scale;
        this.#updateIoBrokerLevel = updateIoBrokerLevel;
        this.levelRange = levelRange;
        this.#ioBrokerLevel = options.ioBrokerLevel;
    }

    /** Rejects with the error of its own commands only; it waits for the writes called before it. */
    setPower(on: boolean): Promise<void> {
        return this.#afterPreviousWrites(() => this.#setPower(on));
    }

    /**
     * Rejects with the error of its own commands only; it waits for the writes called before it.
     *
     * @param percent the ioBroker level
     * @param transitionTime ioBroker transition time in ms; not used when the write turns the device on
     */
    setLevel(percent: number, transitionTime?: number | null): Promise<void> {
        return this.#afterPreviousWrites(() => this.#setLevel(percent, transitionTime));
    }

    /** Converts a reported CurrentLevel to the ioBroker level, which is held at 0 as the class describes. */
    levelPercent(level: number): number {
        if (this.#holdsLevelZero()) {
            return 0;
        }
        return this.#scale.toPercent(level);
    }

    /**
     * Handles a reported OnOff change. A device that turns on while the level state is 0 gets its own level written,
     * because the device keeps CurrentLevel while off and may not report it again.
     */
    async deviceOnOffChanged(on: boolean): Promise<void> {
        this.#levelZeroOffPending = false;
        this.#offSent = false;
        if (!on || this.#ioBrokerLevel?.() !== 0) {
            return;
        }
        const currentLevel = this.#target.currentLevel();
        if (typeof currentLevel === 'number') {
            await this.#updateIoBrokerLevel(this.#scale.toPercent(currentLevel));
        }
    }

    #afterPreviousWrites(write: () => Promise<void>): Promise<void> {
        const result = this.#writes.then(write);
        this.#writes = result.catch(() => undefined);
        return result;
    }

    #isOn(): boolean {
        return this.#target.isOn() && !this.#offSent;
    }

    #holdsLevelZero(): boolean {
        return this.#levelZeroOffPending || (this.#ioBrokerLevel?.() === 0 && !this.#target.isOn());
    }

    async #setPower(on: boolean): Promise<void> {
        if (!on) {
            await this.#off();
            return;
        }
        if (this.#holdsLevelZero()) {
            await this.#turnOnAt(this.levelRange.max);
            await this.#updateIoBrokerLevel(this.#scale.toPercent(this.levelRange.max));
            return;
        }
        await this.#target.on();
        this.#offSent = false;
    }

    async #setLevel(percent: number, transitionTime?: number | null): Promise<void> {
        if (percent === 0) {
            if (this.#ioBrokerLevel !== undefined) {
                await this.#offKeepingLevelZero();
                return;
            }
            await this.#off();
            // The device level does not change, so no attribute report would confirm the ioBroker write
            const currentLevel = this.#target.currentLevel();
            if (typeof currentLevel === 'number') {
                await this.#updateIoBrokerLevel(this.#scale.toPercent(currentLevel));
            }
            return;
        }

        const level = Math.min(Math.max(this.#scale.fromPercent(percent), this.levelRange.min), this.levelRange.max);
        if (this.#isOn()) {
            await this.#target.moveToLevel(
                level,
                typeof transitionTime === 'number' ? Math.round(transitionTime / 100) : null,
            );
        } else {
            await this.#turnOnAt(level);
            if (this.#ioBrokerLevel !== undefined) {
                await this.#updateIoBrokerLevel(this.#scale.toPercent(level));
            }
        }
    }

    async #offKeepingLevelZero(): Promise<void> {
        this.#levelZeroOffPending = this.#target.isOn();
        try {
            await this.#off();
        } catch (error) {
            this.#levelZeroOffPending = false;
            throw error;
        }
        await this.#updateIoBrokerLevel(0);
    }

    async #off(): Promise<void> {
        const offSentBefore = this.#offSent;
        this.#offSent = true;
        try {
            await this.#target.off();
        } catch (error) {
            this.#offSent = offSentBefore;
            throw error;
        }
    }

    /**
     * Turns the device on at `level` with the device's default transition time, also when its last report says it is
     * on.
     */
    async #turnOnAt(level: number): Promise<void> {
        if (level > this.levelRange.min && this.#target.hasOnOffCoupling()) {
            await this.#target.moveToLevelWithOnOff(level, null);
        } else {
            await this.#target.on();
            await this.#target.moveToLevel(level, null);
        }
        this.#offSent = false;
        this.#levelZeroOffPending = false;
    }
}

/**
 * The OnOff and LevelControl clusters of a remote endpoint as an {@link OnOffLevelTarget}.
 *
 * @param endpoint the client endpoint of the device
 * @param isOn OnOff as last reported by the device
 */
export function onOffLevelTargetOf(endpoint: Endpoint, isOn: () => boolean): OnOffLevelTarget {
    return {
        isOn,
        currentLevel: () => endpoint.maybeStateOf(LevelControlClient)?.currentLevel,
        on: async () => {
            await endpoint.commandsOf(OnOffClient)?.on();
        },
        off: async () => {
            await endpoint.commandsOf(OnOffClient)?.off();
        },
        moveToLevel: async (level, transitionTime) => {
            await endpoint.commandsOf(LevelControlClient)?.moveToLevel({
                level,
                transitionTime,
                optionsMask: { executeIfOff: true },
                optionsOverride: { executeIfOff: true },
            });
        },
        hasOnOffCoupling: () => endpoint.behaviors.typeFor(LevelControlClient)?.features.onOff ?? false,
        moveToLevelWithOnOff: async (level, transitionTime) => {
            await endpoint.commandsOf(LevelControlClient)?.moveToLevelWithOnOff({
                level,
                transitionTime,
                optionsMask: {},
                optionsOverride: {},
            });
        },
    };
}
