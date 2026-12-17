import type { OnOffLevelTarget } from '../../src/matter/to-iobroker/OnOffLevelCommands';

/** A remote Matter device that records the commands it receives and applies them to its reported state. */
export class FakeOnOffLevelDevice implements OnOffLevelTarget {
    readonly commands = new Array<string>();
    onOff: boolean;
    level: number | null;
    readonly onOffCoupling: boolean;
    /** Off leaves OnOff true, like a device that reports OnOff false only at the end of its Off fade. */
    offFades = false;
    /** Commands that reject without changing the state, like a device that does not answer. */
    readonly failing = new Set<'off' | 'moveToLevelWithOnOff'>();

    constructor(onOff: boolean, level: number | null, onOffCoupling = true) {
        this.onOff = onOff;
        this.level = level;
        this.onOffCoupling = onOffCoupling;
    }

    hasOnOffCoupling(): boolean {
        return this.onOffCoupling;
    }

    isOn(): boolean {
        return this.onOff;
    }
    currentLevel(): number | null {
        return this.level;
    }
    async on(): Promise<void> {
        this.commands.push('on');
        this.onOff = true;
    }
    async off(): Promise<void> {
        this.commands.push('off');
        if (this.failing.has('off')) {
            throw new Error('Off failed');
        }
        if (!this.offFades) {
            this.onOff = false;
        }
    }
    async moveToLevel(level: number, transitionTime: number | null): Promise<void> {
        this.commands.push(`moveToLevel ${level} ${transitionTime}`);
        this.level = level;
    }
    async moveToLevelWithOnOff(level: number, transitionTime: number | null): Promise<void> {
        this.commands.push(`moveToLevelWithOnOff ${level} ${transitionTime}`);
        if (this.failing.has('moveToLevelWithOnOff')) {
            throw new Error('MoveToLevelWithOnOff failed');
        }
        this.level = level;
        this.onOff = true;
    }
}
