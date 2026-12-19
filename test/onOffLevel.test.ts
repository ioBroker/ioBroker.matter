import { expect } from 'chai';
import { LightingLevel, PumpLevel, type LevelScale } from '../src/matter/ConversionUtils';
import type { Endpoint } from '@matter/main';
import { LevelControlClient, OnOffClient } from '@matter/main/behaviors';
import {
    OnOffLevelCommands,
    onOffLevelTargetOf,
    type OnOffLevelOptions,
} from '../src/matter/to-iobroker/OnOffLevelCommands';
import {
    OnOffLevelMapping,
    type IoBrokerOnOffLevelStates,
    type MatterOnOffLevelState,
} from '../src/matter/to-matter/OnOffLevelMapping';
import { FakeOnOffLevelDevice as FakeDevice } from './helpers/fakeOnOffLevelDevice';

function commandsFor(
    device: FakeDevice,
    scale: LevelScale = LightingLevel,
    range = { min: 1, max: 254 },
): { commands: OnOffLevelCommands; updates: number[] } {
    const updates = new Array<number>();
    const commands = new OnOffLevelCommands(
        device,
        scale,
        async percent => {
            updates.push(percent);
        },
        range,
    );
    return { commands, updates };
}

describe('OnOffLevelCommands (controller: ioBroker states to Matter commands)', () => {
    it('sends On for power true and Off for power false, without a level command', async () => {
        const device = new FakeDevice(false, 127);
        const { commands, updates } = commandsFor(device);
        await commands.setPower(true);
        await commands.setPower(false);
        expect(device.commands).to.deep.equal(['on', 'off']);
        expect(updates).to.deep.equal([]);
    });

    it('turns the device off for level 0, keeps the device level and writes it back to the level state', async () => {
        const device = new FakeDevice(true, 127);
        const { commands, updates } = commandsFor(device);
        await commands.setLevel(0, 500);
        expect(device.commands).to.deep.equal(['off']);
        expect(device.level).to.equal(127);
        expect(updates).to.deep.equal([50]);
    });

    it('does not write the level state back for level 0 while the device level is unknown', async () => {
        const device = new FakeDevice(true, null);
        const { commands, updates } = commandsFor(device);
        await commands.setLevel(0);
        expect(device.commands).to.deep.equal(['off']);
        expect(updates).to.deep.equal([]);
    });

    it('moves to the level with the transition time while the device is on', async () => {
        const device = new FakeDevice(true, 127);
        const { commands, updates } = commandsFor(device);
        await commands.setLevel(100, 1500);
        expect(device.commands).to.deep.equal(['moveToLevel 254 15']);
        expect(updates).to.deep.equal([]);
    });

    it('sends MoveToLevelWithOnOff without a transition while the device is off', async () => {
        const device = new FakeDevice(false, 127);
        const { commands } = commandsFor(device);
        await commands.setLevel(100, 1500);
        expect(device.commands).to.deep.equal(['moveToLevelWithOnOff 254 null']);
    });

    it('sends On and MoveToLevel for the minimum level while the device is off, as WithOnOff would turn it off', async () => {
        const device = new FakeDevice(false, 127);
        const { commands } = commandsFor(device, LightingLevel, { min: 20, max: 254 });
        await commands.setLevel(1, 1500);
        expect(device.commands).to.deep.equal(['on', 'moveToLevel 20 null']);
    });

    it('sends On before MoveToLevel while the device is off and its LevelControl has no OnOff feature', async () => {
        const pump = new FakeDevice(false, 100, false);
        const { commands } = commandsFor(pump, PumpLevel, { min: 0, max: 200 });
        await commands.setLevel(75.5, 1500);
        expect(pump.commands).to.deep.equal(['on', 'moveToLevel 151 null']);
    });

    it('clamps the level to the range of the device', async () => {
        const device = new FakeDevice(true, 127);
        const { commands } = commandsFor(device, LightingLevel, { min: 20, max: 200 });
        await commands.setLevel(1);
        await commands.setLevel(100);
        expect(device.commands).to.deep.equal(['moveToLevel 20 null', 'moveToLevel 200 null']);
    });

    it('speaker: volume 0 mutes (Off) instead of sending level 0, volume > 0 while muted unmutes', async () => {
        const speaker = new FakeDevice(true, 127, false);
        const { commands } = commandsFor(speaker, LightingLevel, { min: 0, max: 254 });
        await commands.setLevel(0);
        expect(speaker.commands).to.deep.equal(['off']);
        expect(speaker.onOff).to.equal(false);
        await commands.setLevel(50);
        expect(speaker.commands).to.deep.equal(['off', 'on', 'moveToLevel 127 null']);
    });

    it('pump: level 0 stops the pump with Off and keeps its setpoint level', async () => {
        const pump = new FakeDevice(true, 100, false);
        const { commands, updates } = commandsFor(pump, PumpLevel, { min: 1, max: 200 });
        await commands.setLevel(0);
        expect(pump.commands).to.deep.equal(['off']);
        expect(updates).to.deep.equal([50]);
        await commands.setLevel(75.5);
        expect(pump.commands).to.deep.equal(['off', 'on', 'moveToLevel 151 null']);
        expect(updates, 'the reports of the device confirm the level').to.deep.equal([50]);
    });
});

describe('OnOffLevelCommands after its own Off, while the last OnOff report still says on', () => {
    /** A device whose OnOff report of the Off has not arrived yet. */
    function deviceAfterOff(): FakeDevice {
        const device = new FakeDevice(true, 127);
        device.offFades = true;
        return device;
    }

    it('pump: turns the pump on for a level above 0 after level 0', async () => {
        const pump = new FakeDevice(true, 100);
        pump.offFades = true;
        const { commands } = commandsFor(pump, PumpLevel, { min: 1, max: 200 });
        await commands.setLevel(0);
        await commands.setLevel(30, 1000);
        expect(pump.commands).to.deep.equal(['off', `moveToLevelWithOnOff ${PumpLevel.fromPercent(30)} null`]);
    });

    it('speaker: unmutes for a volume above 0 after volume 0', async () => {
        const speaker = deviceAfterOff();
        const { commands } = commandsFor(speaker, LightingLevel, { min: 0, max: 254 });
        await commands.setLevel(0);
        await commands.setLevel(30, 1000);
        expect(speaker.commands).to.deep.equal(['off', 'moveToLevelWithOnOff 76 null']);
    });

    it('turns the device on for a level above 0 after power false', async () => {
        const device = deviceAfterOff();
        const { commands } = commandsFor(device);
        await commands.setPower(false);
        await commands.setLevel(30, 1000);
        expect(device.commands).to.deep.equal(['off', 'moveToLevelWithOnOff 76 null']);
    });

    it('moves with the transition time once the device reports OnOff again', async () => {
        const device = deviceAfterOff();
        const { commands } = commandsFor(device);
        await commands.setPower(false);
        device.onOff = false;
        await commands.deviceOnOffChanged(false);
        device.onOff = true;
        await commands.deviceOnOffChanged(true);
        await commands.setLevel(30, 1000);
        expect(device.commands).to.deep.equal(['off', 'moveToLevel 76 10']);
    });

    it('moves with the transition time after power true has turned the device on again', async () => {
        const device = deviceAfterOff();
        const { commands } = commandsFor(device);
        await commands.setPower(false);
        await commands.setPower(true);
        await commands.setLevel(30, 1000);
        expect(device.commands).to.deep.equal(['off', 'on', 'moveToLevel 76 10']);
    });

    it('moves with the transition time after a level write has turned the device on again', async () => {
        const device = deviceAfterOff();
        const { commands } = commandsFor(device);
        await commands.setPower(false);
        await commands.setLevel(30);
        await commands.setLevel(40, 1000);
        expect(device.commands).to.deep.equal([
            'off',
            'moveToLevelWithOnOff 76 null',
            `moveToLevel ${LightingLevel.fromPercent(40)} 10`,
        ]);
    });

    it('turns the device on for a level after a failed Off that followed a successful one', async () => {
        const device = deviceAfterOff();
        const { commands } = commandsFor(device);
        await commands.setPower(false);
        device.failing.add('off');
        await commands.setPower(false).catch(() => undefined);
        await commands.setLevel(30, 1000);
        expect(device.commands).to.deep.equal(['off', 'off', 'moveToLevelWithOnOff 76 null']);
    });

    it('light: turns the light on for a level after level 0 and a failed power false', async () => {
        const device = deviceAfterOff();
        const ioBroker = { level: 50 };
        const commands = new OnOffLevelCommands(
            device,
            LightingLevel,
            async () => undefined,
            { min: 1, max: 254 },
            {
                ioBrokerLevel: () => ioBroker.level,
            },
        );
        ioBroker.level = 0;
        await commands.setLevel(0);
        device.failing.add('off');
        await commands.setPower(false).catch(() => undefined);
        ioBroker.level = 30;
        await commands.setLevel(30, 1000);
        expect(device.commands).to.deep.equal(['off', 'off', 'moveToLevelWithOnOff 76 null']);
    });

    it('moves with the transition time after an Off that failed', async () => {
        const device = new FakeDevice(true, 127);
        device.failing.add('off');
        const { commands } = commandsFor(device);
        let error: unknown;
        await commands.setPower(false).catch(e => (error = e));
        expect(error).to.be.an('error');
        await commands.setLevel(30, 1000);
        expect(device.commands).to.deep.equal(['off', 'moveToLevel 76 10']);
    });
});

describe('OnOffLevelCommands with the ioBroker level (controller: lights)', () => {
    /** A light whose ioBroker level state takes the user writes and the level updates of the commands. */
    function lightFor(
        device: FakeDevice,
        ioBrokerLevel: number | undefined = 50,
        range = { min: 1, max: 254 },
    ): {
        commands: OnOffLevelCommands;
        updates: number[];
        ioBroker: { level: number | undefined };
        userSetsLevel: (percent: number) => Promise<void>;
    } {
        const ioBroker = { level: ioBrokerLevel };
        const updates = new Array<number>();
        const commands = new OnOffLevelCommands(
            device,
            LightingLevel,
            async percent => {
                updates.push(percent);
                ioBroker.level = percent;
            },
            range,
            { ioBrokerLevel: () => ioBroker.level },
        );
        const userSetsLevel = async (percent: number): Promise<void> => {
            ioBroker.level = percent;
            await commands.setLevel(percent);
        };
        return { commands, updates, ioBroker, userSetsLevel };
    }

    it('turns the device off for level 0 and keeps the level state at 0', async () => {
        const device = new FakeDevice(true, 127);
        const { updates, userSetsLevel } = lightFor(device);
        await userSetsLevel(0);
        expect(device.commands).to.deep.equal(['off']);
        expect(device.level).to.equal(127);
        expect(updates).to.deep.equal([0]);
    });

    it('converts level reports to 0 while the level state is 0 and the device is off', async () => {
        const device = new FakeDevice(true, 127);
        const { commands, userSetsLevel } = lightFor(device);
        expect(commands.levelPercent(127)).to.equal(50);
        await userSetsLevel(0);
        expect(commands.levelPercent(127)).to.equal(0);
    });

    it('keeps a stored level state of 0 for reports of a device that is off, as after an adapter restart', async () => {
        const device = new FakeDevice(false, 127);
        const { commands } = lightFor(device, 0);
        expect(commands.levelPercent(127)).to.equal(0);
        await commands.setPower(true);
        expect(device.commands).to.deep.equal(['moveToLevelWithOnOff 254 null']);
    });

    it('converts level reports normally while the level state has no value', async () => {
        const device = new FakeDevice(false, 127);
        const { commands } = lightFor(device, undefined);
        expect(commands.levelPercent(127)).to.equal(50);
        await commands.setPower(true);
        expect(device.commands).to.deep.equal(['on']);
    });

    it('moves the device to 100 % for power true after level 0', async () => {
        const device = new FakeDevice(true, 127);
        const { commands, userSetsLevel } = lightFor(device);
        await userSetsLevel(0);
        await commands.setPower(true);
        expect(device.commands).to.deep.equal(['off', 'moveToLevelWithOnOff 254 null']);
        expect(commands.levelPercent(254)).to.equal(100);
    });

    it('sends only On for power true after power false, so the device restores its level', async () => {
        const device = new FakeDevice(true, 127);
        const { commands, updates } = lightFor(device);
        await commands.setPower(false);
        expect(commands.levelPercent(127)).to.equal(50);
        await commands.setPower(true);
        expect(device.commands).to.deep.equal(['off', 'on']);
        expect(updates).to.deep.equal([]);
    });

    it('turns on at the new level for a level above 0 after level 0', async () => {
        const device = new FakeDevice(true, 127);
        const { commands, userSetsLevel } = lightFor(device);
        await userSetsLevel(0);
        await userSetsLevel(30);
        expect(device.commands).to.deep.equal(['off', 'moveToLevelWithOnOff 76 null']);
        expect(commands.levelPercent(76)).to.equal(30);

        await commands.setPower(false);
        await commands.setPower(true);
        expect(device.commands.slice(2)).to.deep.equal(['off', 'on']);
    });

    it('keeps level reports at 0 while the Off fades and OnOff is still reported on', async () => {
        const device = new FakeDevice(true, 127);
        device.offFades = true;
        const { commands, updates, userSetsLevel } = lightFor(device);
        await userSetsLevel(0);
        expect(commands.levelPercent(25)).to.equal(0);

        await commands.setPower(true);
        expect(device.commands).to.deep.equal(['off', 'moveToLevelWithOnOff 254 null']);
        expect(updates).to.deep.equal([0, 100]);
        expect(commands.levelPercent(254)).to.equal(100);
        await commands.deviceOnOffChanged(true);
        expect(updates).to.deep.equal([0, 100]);
    });

    it('turns the device on at a level above 0 written while the Off fades', async () => {
        const device = new FakeDevice(true, 127);
        device.offFades = true;
        const { commands, userSetsLevel } = lightFor(device);
        await userSetsLevel(0);
        await userSetsLevel(30);
        expect(device.commands).to.deep.equal(['off', 'moveToLevelWithOnOff 76 null']);
        expect(commands.levelPercent(76)).to.equal(30);
    });

    it('ends the hold after the Off fade with the OnOff report, so a device on again shows its level', async () => {
        const device = new FakeDevice(true, 127);
        const { commands, userSetsLevel } = lightFor(device);
        await userSetsLevel(0);
        await commands.deviceOnOffChanged(false);
        expect(commands.levelPercent(127)).to.equal(0);
        device.onOff = true;
        expect(commands.levelPercent(127)).to.equal(50);
    });

    it('does not hold level reports of a device that was already off at the level 0 write once it is on', async () => {
        const device = new FakeDevice(false, 127);
        const { commands, userSetsLevel } = lightFor(device);
        await userSetsLevel(0);
        device.onOff = true;
        expect(commands.levelPercent(127)).to.equal(50);
    });

    it('runs a power true after the level 0 write whose Off still runs, and turns the device on at MaxLevel', async () => {
        const device = new FakeDevice(true, 127);
        const { commands, updates, userSetsLevel } = lightFor(device);
        let finishOff: () => void = () => undefined;
        const off = device.off.bind(device);
        device.off = async () => {
            await off();
            await new Promise<void>(resolve => (finishOff = resolve));
        };
        const levelZero = userSetsLevel(0);
        const powerTrue = commands.setPower(true);
        await new Promise(resolve => setImmediate(resolve));
        expect(device.commands).to.deep.equal(['off']);
        finishOff();
        await Promise.all([levelZero, powerTrue]);
        expect(device.commands).to.deep.equal(['off', 'moveToLevelWithOnOff 254 null']);
        expect(updates).to.deep.equal([0, 100]);
    });

    it('keeps the hold for a power false while the Off of a level 0 write fades', async () => {
        const device = new FakeDevice(true, 127);
        device.offFades = true;
        const { commands, updates, userSetsLevel } = lightFor(device);
        await Promise.all([userSetsLevel(0), commands.setPower(false)]);
        expect(device.commands).to.deep.equal(['off', 'off']);
        expect(updates).to.deep.equal([0]);
        expect(commands.levelPercent(25)).to.equal(0);

        device.onOff = false;
        await commands.deviceOnOffChanged(false);
        expect(commands.levelPercent(127)).to.equal(0);
    });

    it('ends the hold when the Off of a level 0 write fails, and runs the next write', async () => {
        const device = new FakeDevice(true, 127);
        device.failing.add('off');
        const { commands, updates, userSetsLevel } = lightFor(device);
        let error: unknown;
        await userSetsLevel(0).catch(e => (error = e));
        expect(error).to.be.an('error');
        expect(updates).to.deep.equal([]);
        expect(commands.levelPercent(127)).to.equal(50);

        await userSetsLevel(30);
        expect(device.commands).to.deep.equal(['off', 'moveToLevel 76 null']);
    });

    it('keeps the hold while the Off fades when the turn-on of a power true or level write fails', async () => {
        const device = new FakeDevice(true, 127);
        device.offFades = true;
        const { commands, updates, userSetsLevel } = lightFor(device);
        await userSetsLevel(0);
        device.failing.add('moveToLevelWithOnOff');
        let errors = 0;
        await commands.setPower(true).catch(() => errors++);
        await userSetsLevel(30).catch(() => errors++);
        expect(errors).to.equal(2);
        expect(updates).to.deep.equal([0]);
        expect(commands.levelPercent(127)).to.equal(0);
    });

    it('ends at a level written right after level 0, so a following power true sends only On', async () => {
        const device = new FakeDevice(true, 127);
        device.offFades = true;
        const { commands, updates, ioBroker, userSetsLevel } = lightFor(device);
        await Promise.all([userSetsLevel(0), userSetsLevel(30)]);
        expect(updates).to.deep.equal([0, 30]);
        expect(ioBroker.level).to.equal(30);

        await commands.setPower(true);
        expect(device.commands).to.deep.equal(['off', 'moveToLevelWithOnOff 76 null', 'on']);
    });

    it('writes a level above 0 that turns the device on while its level reports are still held at 0', async () => {
        const device = new FakeDevice(true, 127);
        device.offFades = true;
        const { commands, updates, userSetsLevel } = lightFor(device);
        await userSetsLevel(0);
        let finishTurnOn: () => void = () => undefined;
        const moveToLevelWithOnOff = device.moveToLevelWithOnOff.bind(device);
        device.moveToLevelWithOnOff = async (level, transitionTime) => {
            await moveToLevelWithOnOff(level, transitionTime);
            await new Promise<void>(resolve => (finishTurnOn = resolve));
        };
        const levelWrite = userSetsLevel(30);
        await new Promise(resolve => setImmediate(resolve));
        expect(commands.levelPercent(76)).to.equal(0);
        finishTurnOn();
        await levelWrite;
        expect(updates).to.deep.equal([0, 30]);
        expect(commands.levelPercent(76)).to.equal(30);
    });

    it('writes the percent of MaxLevel for power true after level 0', async () => {
        const device = new FakeDevice(true, 127);
        const { commands, updates, userSetsLevel } = lightFor(device, 50, { min: 1, max: 200 });
        await userSetsLevel(0);
        await commands.setPower(true);
        expect(device.commands).to.deep.equal(['off', 'moveToLevelWithOnOff 200 null']);
        expect(updates).to.deep.equal([0, LightingLevel.toPercent(200)]);
    });

    it('writes the device level when something else turns the device on at level 0', async () => {
        const device = new FakeDevice(true, 127);
        const { commands, updates, userSetsLevel } = lightFor(device);
        await userSetsLevel(0);
        device.onOff = true;
        await commands.deviceOnOffChanged(true);
        expect(updates).to.deep.equal([0, 50]);
        device.onOff = false;
        expect(commands.levelPercent(127)).to.equal(50);
    });

    it('ignores OnOff reports while the level state is above 0, or the device stays off', async () => {
        const device = new FakeDevice(true, 127);
        const { commands, updates, userSetsLevel } = lightFor(device);
        await commands.deviceOnOffChanged(true);
        await userSetsLevel(0);
        await commands.deviceOnOffChanged(false);
        expect(updates).to.deep.equal([0]);
        expect(commands.levelPercent(127)).to.equal(0);
    });
});

describe('onOffLevelTargetOf (controller: commands to the remote endpoint)', () => {
    function fakeEndpoint(onOffFeature: boolean | undefined): { endpoint: Endpoint; calls: unknown[] } {
        const calls = new Array<unknown>();
        const commands = (name: string) => (request?: unknown) => {
            calls.push(request === undefined ? name : [name, request]);
            return Promise.resolve();
        };
        const fake = {
            maybeStateOf: (type: unknown) => (type === LevelControlClient ? { currentLevel: 42 } : undefined),
            commandsOf: (type: unknown) =>
                type === OnOffClient
                    ? { on: commands('on'), off: commands('off') }
                    : {
                          moveToLevel: commands('moveToLevel'),
                          moveToLevelWithOnOff: commands('moveToLevelWithOnOff'),
                      },
            behaviors: {
                typeFor: () => (onOffFeature === undefined ? undefined : { features: { onOff: onOffFeature } }),
            },
        };
        return { endpoint: fake as unknown as Endpoint, calls };
    }

    it('sends On, Off and both level commands with the options the device needs', async () => {
        const { endpoint, calls } = fakeEndpoint(true);
        const target = onOffLevelTargetOf(endpoint, () => true);
        expect(target.isOn()).to.equal(true);
        expect(target.currentLevel()).to.equal(42);
        await target.on();
        await target.off();
        await target.moveToLevel(100, 5);
        await target.moveToLevelWithOnOff(120, null);
        expect(calls).to.deep.equal([
            'on',
            'off',
            [
                'moveToLevel',
                {
                    level: 100,
                    transitionTime: 5,
                    optionsMask: { executeIfOff: true },
                    optionsOverride: { executeIfOff: true },
                },
            ],
            ['moveToLevelWithOnOff', { level: 120, transitionTime: null, optionsMask: {}, optionsOverride: {} }],
        ]);
    });

    it('reports the OnOff coupling from the LevelControl OnOff feature', () => {
        expect(onOffLevelTargetOf(fakeEndpoint(true).endpoint, () => false).hasOnOffCoupling()).to.equal(true);
        expect(onOffLevelTargetOf(fakeEndpoint(false).endpoint, () => false).hasOnOffCoupling()).to.equal(false);
        expect(onOffLevelTargetOf(fakeEndpoint(undefined).endpoint, () => false).hasOnOffCoupling()).to.equal(false);
    });
});

/** The Matter endpoint state of a bridged device. */
class FakeEndpoint implements MatterOnOffLevelState {
    onOff?: boolean;
    level: number | null;

    constructor(level: number | null = null) {
        this.level = level;
    }

    async setOnOff(value: () => boolean): Promise<void> {
        this.onOff = value();
    }
    currentLevel(): number | null {
        return this.level;
    }
    async setCurrentLevel(level: number): Promise<void> {
        this.level = level;
    }
}

interface FakeIoBroker {
    power?: boolean;
    level?: number;
    /** Returned by the level getter instead of `level` when set, e.g. null as js-controller reports it. */
    levelOverride?: unknown;
    failNextWrite?: boolean;
    writes: string[];
}

function mappingFor(
    states: { power?: boolean; powerWritable?: boolean; level?: number; hasLevel?: boolean },
    endpoint = new FakeEndpoint(),
    scale: LevelScale = LightingLevel,
): { mapping: OnOffLevelMapping; ioBroker: FakeIoBroker; endpoint: FakeEndpoint } {
    const ioBroker: FakeIoBroker = { power: states.power, level: states.level, writes: new Array<string>() };
    const ioBrokerStates: IoBrokerOnOffLevelStates = {
        power:
            states.power === undefined
                ? undefined
                : {
                      get: () => !!ioBroker.power,
                      set:
                          states.powerWritable === false
                              ? undefined
                              : async on => {
                                    ioBroker.writes.push(`power ${on}`);
                                    ioBroker.power = on;
                                },
                  },
        level:
            states.hasLevel === false
                ? undefined
                : {
                      get: () => ('levelOverride' in ioBroker ? ioBroker.levelOverride : ioBroker.level),
                      set: async percent => {
                          if (ioBroker.failNextWrite) {
                              ioBroker.failNextWrite = false;
                              throw new Error('write failed');
                          }
                          ioBroker.writes.push(`level ${percent}`);
                          ioBroker.level = percent;
                      },
                  },
    };
    return { mapping: new OnOffLevelMapping(ioBrokerStates, endpoint, scale), ioBroker, endpoint };
}

describe('OnOffLevelMapping (bridge: ioBroker states to Matter OnOff and CurrentLevel)', () => {
    describe('ioBroker changes', () => {
        it('derives OnOff from power and level at start', async () => {
            const cases: Array<[power: boolean | undefined, level: number | undefined, onOff: boolean]> = [
                [true, 50, true],
                [false, 50, false],
                [true, 0, false],
                [undefined, 50, true],
                [undefined, 0, false],
            ];
            for (const [power, level, onOff] of cases) {
                const { mapping, endpoint } = mappingFor({ power, level });
                await mapping.initialize();
                expect(endpoint.onOff, `power ${power}, level ${level}`).to.equal(onOff);
            }
        });

        it('turns OnOff off for level 0 although power is true, and on again for level > 0', async () => {
            const { mapping, endpoint } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.ioBrokerLevelChanged(0);
            expect(endpoint.onOff).to.equal(false);
            expect(endpoint.level).to.equal(127);
            await mapping.ioBrokerLevelChanged(100);
            expect(endpoint.onOff).to.equal(true);
            expect(endpoint.level).to.equal(254);
        });

        it('keeps OnOff off for power false although the level is above 0', async () => {
            const { mapping, endpoint } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.ioBrokerPowerChanged(false);
            expect(endpoint.onOff).to.equal(false);
            await mapping.ioBrokerLevelChanged(80);
            expect(endpoint.onOff).to.equal(false);
            await mapping.ioBrokerPowerChanged(true);
            expect(endpoint.onOff).to.equal(true);
        });

        it('device without level: OnOff follows power only and CurrentLevel is never written', async () => {
            const endpoint = new FakeEndpoint(42);
            const { mapping } = mappingFor({ power: false, hasLevel: false }, endpoint);
            await mapping.initialize();
            expect(endpoint.onOff).to.equal(false);
            await mapping.ioBrokerPowerChanged(true);
            expect(endpoint.onOff).to.equal(true);
            expect(endpoint.level).to.equal(42);
        });

        it('keeps a stored CurrentLevel at start with level 0 and uses 100 % when there is none', async () => {
            const stored = new FakeEndpoint(80);
            await mappingFor({ level: 0 }, stored).mapping.initialize();
            expect(stored.level).to.equal(80);

            const empty = new FakeEndpoint(null);
            await mappingFor({ level: 0 }, empty).mapping.initialize();
            expect(empty.level).to.equal(LightingLevel.MAX);
        });

        it('counts a level change to null or a non-number as no value: OnOff follows power, CurrentLevel unchanged', async () => {
            const endpoint = new FakeEndpoint(80);
            const { mapping } = mappingFor({ power: true, level: 0 }, endpoint);
            await mapping.initialize();
            expect(endpoint.onOff).to.equal(false);
            for (const value of [null, undefined, 'abc', Number.NaN]) {
                await mapping.ioBrokerLevelChanged(value);
                expect(endpoint.onOff, String(value)).to.equal(true);
                expect(endpoint.level, String(value)).to.equal(80);
                await mapping.ioBrokerLevelChanged(0);
            }
        });

        it('a device without level state keeps a missing CurrentLevel at start', async () => {
            const endpoint = new FakeEndpoint(null);
            await mappingFor({ power: true, hasLevel: false }, endpoint).mapping.initialize();
            expect(endpoint.level).to.equal(null);
        });

        it('a level state with null at start is treated as no value', async () => {
            const endpoint = new FakeEndpoint(80);
            const { mapping, ioBroker } = mappingFor({ power: true, level: 50 }, endpoint);
            ioBroker.levelOverride = null;
            await mapping.initialize();
            expect(endpoint.onOff).to.equal(true);
            expect(endpoint.level).to.equal(80);
        });

        it('a level state without a value neither turns the device off nor sets CurrentLevel', async () => {
            const endpoint = new FakeEndpoint(80);
            const { mapping } = mappingFor({ power: true, level: undefined }, endpoint);
            await mapping.initialize();
            expect(endpoint.onOff).to.equal(true);
            expect(endpoint.level).to.equal(80);
        });
    });

    describe('Matter commands', () => {
        it('On sets power and restores level 0 from CurrentLevel', async () => {
            const { mapping, ioBroker } = mappingFor({ power: false, level: 50 });
            await mapping.initialize();
            await mapping.ioBrokerLevelChanged(0);
            await mapping.matterOnOffChanged(true);
            expect(ioBroker.writes).to.deep.equal(['power true', 'level 50']);
        });

        it('On keeps level 0 of a light or speaker whose CurrentLevel is 0 and restores 100 % when it is unknown', async () => {
            const zero = mappingFor({ level: 0 }, new FakeEndpoint(0));
            await zero.mapping.initialize();
            await zero.mapping.matterOnOffChanged(true);
            expect(zero.ioBroker.writes).to.deep.equal([]);

            const unknown = mappingFor({ level: 0 }, new FakeEndpoint(null));
            await unknown.mapping.initialize();
            unknown.endpoint.level = null;
            await unknown.mapping.matterOnOffChanged(true);
            expect(unknown.ioBroker.writes).to.deep.equal(['level 100']);
        });

        it('On at level 0 with power already true writes only the level', async () => {
            const { mapping, ioBroker } = mappingFor({ power: true, level: 0 }, new FakeEndpoint(127));
            await mapping.initialize();
            await mapping.matterOnOffChanged(true);
            expect(ioBroker.writes).to.deep.equal(['level 50']);
        });

        it('writes the same level again after a failed write of it', async () => {
            const { mapping, ioBroker } = mappingFor({ level: 50 });
            await mapping.initialize();
            ioBroker.failNextWrite = true;
            await mapping.matterLevelControlled(200).catch(() => undefined);
            await mapping.matterLevelControlled(200);
            expect(ioBroker.writes).to.deep.equal(['level 79']);
        });

        it('a rejected ioBroker write fails its own change only; the next write still runs', async () => {
            const { mapping, ioBroker } = mappingFor({ level: 50 });
            await mapping.initialize();
            ioBroker.failNextWrite = true;
            let error: unknown;
            await mapping.matterLevelControlled(100).catch(e => (error = e));
            expect(error).to.be.instanceOf(Error);
            await mapping.matterLevelControlled(200);
            expect(ioBroker.writes).to.deep.equal(['level 79']);
        });

        it('pump: On restores 100 % when CurrentLevel is the stopped level 0 (Device Library Table 4)', async () => {
            const endpoint = new FakeEndpoint(0);
            const { mapping, ioBroker } = mappingFor({ power: false, level: 0 }, endpoint, PumpLevel);
            await mapping.initialize();
            await mapping.matterOnOffChanged(true);
            expect(ioBroker.writes).to.deep.equal(['power true', 'level 100']);
        });

        it('On with a level above 0 sets only power', async () => {
            const { mapping, ioBroker } = mappingFor({ power: false, level: 50 });
            await mapping.initialize();
            await mapping.matterOnOffChanged(true);
            expect(ioBroker.writes).to.deep.equal(['power true']);
        });

        it('Off sets power and keeps the level', async () => {
            const { mapping, ioBroker } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.matterOnOffChanged(false);
            expect(ioBroker.writes).to.deep.equal(['power false']);
        });

        it('device without power: Off sets level 0 and On restores it', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ level: 50 });
            await mapping.initialize();
            await mapping.matterOnOffChanged(false);
            expect(ioBroker.writes).to.deep.equal(['level 0']);
            expect(endpoint.level).to.equal(127);
            await mapping.matterOnOffChanged(true);
            expect(ioBroker.writes).to.deep.equal(['level 0', 'level 50']);
        });

        it('read-only power: Off sets level 0 because power cannot be written', async () => {
            const { mapping, ioBroker } = mappingFor({ power: true, powerWritable: false, level: 50 });
            await mapping.initialize();
            await mapping.matterOnOffChanged(false);
            expect(ioBroker.writes).to.deep.equal(['level 0']);
        });

        it('speaker: the caller passes "not muted" as power, so On unmutes and Off mutes', async () => {
            const { mapping, ioBroker } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.matterOnOffChanged(false);
            await mapping.matterOnOffChanged(true);
            expect(ioBroker.writes).to.deep.equal(['power false', 'power true']);
        });

        it('a level command writes the level and leaves OnOff alone while the derived value does not change', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: false, level: 50 });
            await mapping.initialize();
            endpoint.onOff = undefined;
            await mapping.matterLevelControlled(254);
            expect(ioBroker.writes).to.deep.equal(['level 100']);
            expect(endpoint.onOff).to.equal(undefined);
        });

        it('a level command to 0 turns OnOff off and a level above 0 turns it on again', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 50 }, undefined, PumpLevel);
            await mapping.initialize();
            await mapping.matterLevelControlled(0);
            expect(ioBroker.writes).to.deep.equal(['level 0']);
            expect(endpoint.onOff).to.equal(false);
            await mapping.matterLevelControlled(101);
            expect(endpoint.onOff).to.equal(true);
        });

        it('writes power once for the level and On of a WithOnOff command, in either order', async () => {
            for (const levelFirst of [true, false]) {
                const { mapping, ioBroker } = mappingFor({ power: false, level: 50 });
                await mapping.initialize();
                const level = (): Promise<void> => mapping.matterLevelControlled(200);
                const on = (): Promise<void> => mapping.matterOnOffChanged(true);
                await Promise.all(levelFirst ? [level(), on()] : [on(), level()]);
                expect(ioBroker.writes, `level first: ${levelFirst}`).to.deep.equal(
                    levelFirst ? ['level 79', 'power true'] : ['power true', 'level 79'],
                );
            }
        });

        it('writes ioBroker in the order the changes arrive, also when a level write waits for the transition time', async () => {
            const { mapping, ioBroker } = mappingFor({ level: 50 });
            await mapping.initialize();
            const transitionWritten = (): Promise<void> =>
                new Promise(resolve =>
                    setTimeout(() => {
                        ioBroker.writes.push('transition');
                        resolve();
                    }, 5),
                );
            // A level event whose write waits for the transition time, then a Matter Off
            await Promise.all([
                mapping.matterLevelControlled(LightingLevel.MIN, transitionWritten),
                mapping.matterOnOffChanged(false),
            ]);
            expect(ioBroker.writes).to.deep.equal(['transition', 'level 1', 'level 0']);
        });

        it('ignores an OnOff change to the value it derives', async () => {
            const { mapping, ioBroker } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.matterOnOffChanged(true);
            await mapping.ioBrokerLevelChanged(0);
            await mapping.matterOnOffChanged(false);
            expect(ioBroker.writes).to.deep.equal([]);
        });

        it('turns the device off once ioBroker reports the minimum after a level command that turns it off there', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['level 1']);
            await mapping.ioBrokerLevelChanged(30);
            expect(endpoint.onOff).to.equal(true);
            await mapping.ioBrokerLevelChanged(1);
            expect(ioBroker.writes).to.deep.equal(['level 1', 'power false']);
            expect(endpoint.onOff).to.equal(false);
        });

        it('turns the device off once ioBroker reports a level that reads as the minimum in Matter', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            await mapping.ioBrokerLevelChanged(1.18);
            expect(ioBroker.writes).to.deep.equal(['level 1', 'power false']);
            expect(endpoint.onOff).to.equal(false);
        });

        it('turns the device off at once when ioBroker reported a level that reads as the minimum in Matter', async () => {
            const { mapping, ioBroker } = mappingFor({ power: true, level: 1.18 });
            await mapping.initialize();
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['power false']);
        });

        it('device without power: the minimum report of such a level command sets level 0', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ level: 50 });
            await mapping.initialize();
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            await mapping.ioBrokerLevelChanged(1);
            expect(ioBroker.writes).to.deep.equal(['level 1', 'level 0']);
            expect(endpoint.onOff).to.equal(false);
        });

        it('keeps the device on at the minimum after a level command that does not turn it off', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.matterLevelControlled(LightingLevel.MIN);
            await mapping.ioBrokerLevelChanged(1);
            expect(ioBroker.writes).to.deep.equal(['level 1']);
            expect(endpoint.onOff).to.equal(true);
        });

        it('drops the pending off for a Matter OnOff change, an ioBroker power change or another level command', async () => {
            const drops: Array<[name: string, drop: (mapping: OnOffLevelMapping) => Promise<void>]> = [
                ['Matter On', mapping => mapping.matterOnOffChanged(true)],
                [
                    'ioBroker power change',
                    async mapping => {
                        await mapping.ioBrokerPowerChanged(false);
                        await mapping.ioBrokerPowerChanged(true);
                    },
                ],
                ['level command', mapping => mapping.matterLevelControlled(LightingLevel.MIN)],
            ];
            for (const [name, drop] of drops) {
                const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 50 });
                await mapping.initialize();
                await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
                await drop(mapping);
                await mapping.ioBrokerLevelChanged(1);
                expect(ioBroker.writes, name).to.not.include('power false');
                expect(endpoint.onOff, name).to.equal(true);
            }
        });

        it('keeps the pending off for an ioBroker power report that repeats the value', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            await mapping.ioBrokerPowerChanged(true);
            await mapping.ioBrokerLevelChanged(1);
            expect(ioBroker.writes).to.deep.equal(['level 1', 'power false']);
            expect(endpoint.onOff).to.equal(false);
        });

        it('keeps the pending off while the device still rises from an earlier level command', async () => {
            const { mapping, endpoint } = mappingFor({ power: true, level: 5 });
            await mapping.initialize();
            await mapping.matterLevelControlled(200);
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            await mapping.ioBrokerLevelChanged(10);
            await mapping.ioBrokerLevelChanged(1);
            expect(endpoint.onOff).to.equal(false);
        });

        it('turns the device off at once when ioBroker is already at the minimum the command turns it off at', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 1 });
            await mapping.initialize();
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['power false']);
            expect(endpoint.onOff).to.equal(false);
        });

        it('turns the device off at once when ioBroker reported the minimum before the command', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.ioBrokerLevelChanged(1);
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['power false']);
            expect(endpoint.onOff).to.equal(false);
        });

        it('a repeated level command that turns off at the minimum waits for the ioBroker report', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['level 1', 'level 1']);
            expect(endpoint.onOff).to.equal(true);
            await mapping.ioBrokerLevelChanged(1);
            expect(endpoint.onOff).to.equal(false);
        });

        it('a level command that turns off at the minimum waits while a higher level write is not confirmed', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 1 });
            await mapping.initialize();
            await mapping.matterLevelControlled(200);
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['level 79', 'level 1']);
            expect(endpoint.onOff).to.equal(true);
            await mapping.ioBrokerLevelChanged(1);
            expect(endpoint.onOff).to.equal(false);
        });

        it('repeated level commands that turn off at the minimum wait while a higher level write is not confirmed', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 1 });
            await mapping.initialize();
            await mapping.matterLevelControlled(200);
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['level 79', 'level 1', 'level 1']);
            expect(endpoint.onOff).to.equal(true);
            await mapping.ioBrokerLevelChanged(1);
            expect(endpoint.onOff).to.equal(false);
        });

        it('a level command that turns off at the minimum turns off at once after ioBroker confirmed the earlier level', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.matterLevelControlled(LightingLevel.MIN);
            await mapping.ioBrokerLevelChanged(1);
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['level 1', 'power false']);
            expect(endpoint.onOff).to.equal(false);
        });

        it('a level command that turns off at the minimum waits while the level of an On is not confirmed', async () => {
            const { mapping, ioBroker } = mappingFor({ level: 1 });
            await mapping.initialize();
            await mapping.ioBrokerLevelChanged(0);
            await mapping.matterOnOffChanged(true);
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['level 1', 'level 1']);
            await mapping.ioBrokerLevelChanged(1);
            expect(ioBroker.writes).to.deep.equal(['level 1', 'level 1', 'level 0']);
        });

        it('a level command that turns off at the minimum turns off at once after a write of the level ioBroker reported', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, level: 50 });
            await mapping.initialize();
            await mapping.ioBrokerLevelChanged(1);
            await mapping.matterLevelControlled(LightingLevel.MIN);
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['level 1', 'power false']);
            expect(endpoint.onOff).to.equal(false);
        });

        it('a level command that turns off at the minimum after an Off that followed an unconfirmed level writes nothing', async () => {
            const { mapping, ioBroker } = mappingFor({ level: 50 });
            await mapping.initialize();
            await mapping.matterLevelControlled(200);
            await mapping.matterOnOffChanged(false);
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['level 79', 'level 0']);
        });

        it('a level command that turns off at the minimum after an Off that wrote level 0 writes nothing', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ level: 50 });
            await mapping.initialize();
            await mapping.matterOnOffChanged(false);
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['level 0']);
            expect(endpoint.onOff).to.equal(false);
        });

        it('a level command after one that turns off at the minimum at once is written after the off', async () => {
            const { mapping, ioBroker } = mappingFor({ power: true, level: 1 });
            await mapping.initialize();
            const transitionWritten = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5));
            await Promise.all([
                mapping.matterLevelControlled(LightingLevel.MIN, transitionWritten, true),
                mapping.matterLevelControlled(200),
            ]);
            expect(ioBroker.writes).to.deep.equal(['power false', 'level 79']);
        });

        it('device without level: a level command that turns off at the minimum turns it off at once', async () => {
            const { mapping, ioBroker, endpoint } = mappingFor({ power: true, hasLevel: false });
            await mapping.initialize();
            await mapping.matterLevelControlled(LightingLevel.MIN, undefined, true);
            expect(ioBroker.writes).to.deep.equal(['power false']);
            expect(endpoint.onOff).to.equal(false);
        });

        it('device without level ignores level commands', async () => {
            const { mapping, ioBroker } = mappingFor({ power: true, hasLevel: false });
            await mapping.initialize();
            await mapping.matterLevelControlled(100);
            expect(ioBroker.writes).to.deep.equal([]);
        });
    });
});
