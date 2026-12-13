import { expect } from 'chai';
import {
    DeviceTypeId,
    type Duration,
    type Endpoint,
    type Environment,
    FabricIndex,
    LogLevel,
    Logger,
    Seconds,
    ServerNode,
    VendorId,
} from '@matter/main';
import { ColorControl } from '@matter/main/clusters';
import { hsvToMireds, xyToMireds } from '@matter/main/behaviors';
import { StateType, Types } from '@iobroker/type-detector';
import DeviceFactory from '../src/lib/DeviceFactory';
import { Ct } from '../src/lib/devices/Ct';
import type { DetectedDevice, DeviceOptions } from '../src/lib/devices/GenericDevice';
import { SubscribeManager } from '../src/lib/SubscribeManager';
import { IoBrokerEvents } from '../src/matter/behaviors/IoBrokerEvents';
import type { GenericDeviceToMatter } from '../src/matter/to-matter/GenericDeviceToMatter';
import matterDeviceFabric from '../src/matter/to-matter/matterFactory';
import { ColorTemperatureMapping } from '../src/matter/to-matter/ColorTemperatureMapping';
import { createMatterTestEnvironment } from './helpers/matterTestEnvironment';
import { LightingLevel } from '../src/matter/ConversionUtils';

// A Matter controller drives colour commands on an ioBroker light we expose; the tests check what the
// converter writes to the ioBroker states.

interface StateSpec {
    type: 'number' | 'boolean' | 'string';
    val?: ioBroker.StateValue;
    min?: number;
    max?: number;
}

type StateSet = Record<string, StateSpec>;

const STATE_TYPES: Record<StateSpec['type'], StateType> = {
    number: StateType.Number,
    boolean: StateType.Boolean,
    string: StateType.String,
};

const NO_OPTIONS = { optionsMask: {}, optionsOverride: {} };

let instanceCounter = 0;

class MockAdapter {
    readonly namespace = 'matter.0';
    /** Messages logged at info level, in log order. */
    readonly infos = new Array<string>();
    readonly log = {
        silly: (): void => {},
        debug: (): void => {},
        info: (message: string): void => {
            this.infos.push(message);
        },
        warn: (): void => {},
        error: (): void => {},
    };
    readonly #specs: StateSet;
    readonly #prefix: string;
    readonly #values = new Map<string, ioBroker.State>();
    /** Values written by the converter, by state name, in write order. */
    readonly written = new Map<string, ioBroker.StateValue[]>();
    /** Every write, as `NAME=value`, in write order across all states. */
    readonly writeLog = new Array<string>();
    /** State names whose writes fail. */
    readonly failingStates = new Set<string>();

    constructor(specs: StateSet, prefix: string) {
        this.#specs = specs;
        this.#prefix = prefix;
    }

    #nameOf(id: string): string {
        return id.substring(this.#prefix.length + 1);
    }

    async getForeignObjectAsync(id: string): Promise<ioBroker.Object | null> {
        const spec = this.#specs[this.#nameOf(id)];
        if (!spec) {
            return null;
        }
        return {
            _id: id,
            type: 'state',
            common: {
                name: id,
                type: spec.type,
                role: 'state',
                read: true,
                write: true,
                min: spec.min,
                max: spec.max,
            },
            native: {},
        } as ioBroker.Object;
    }

    async getForeignStateAsync(id: string): Promise<ioBroker.State | null> {
        const existing = this.#values.get(id);
        if (existing) {
            return existing;
        }
        const spec = this.#specs[this.#nameOf(id)];
        if (!spec) {
            return null;
        }
        const state = { val: spec.val ?? null, ack: true, ts: Date.now() } as ioBroker.State;
        this.#values.set(id, state);
        return state;
    }

    async setForeignStateAsync(id: string, value: ioBroker.StateValue | { val?: ioBroker.StateValue }): Promise<void> {
        if (this.failingStates.has(this.#nameOf(id))) {
            throw new Error(`write to ${this.#nameOf(id)} failed`);
        }
        const val = typeof value === 'object' && value !== null ? (value.val ?? null) : value;
        this.#values.set(id, { val, ack: true, ts: Date.now() } as ioBroker.State);
        const name = this.#nameOf(id);
        const list = this.written.get(name) ?? new Array<ioBroker.StateValue>();
        list.push(val);
        this.written.set(name, list);
        this.writeLog.push(`${name}=${val}`);
    }

    /** Simulates an acked value arriving from the real device, awaiting the full handler chain. */
    async pushValue(name: string, val: ioBroker.StateValue): Promise<void> {
        const id = `${this.#prefix}.${name}`;
        const state = { val, ack: true, ts: Date.now() } as ioBroker.State;
        this.#values.set(id, state);
        await SubscribeManager.observer(id, state);
    }

    async subscribeForeignStatesAsync(): Promise<void> {}
    async unsubscribeForeignStatesAsync(): Promise<void> {}
    subscribeStates(): void {}
    unsubscribeStates(): void {}
    async extendObjectAsync(): Promise<void> {}
    extendObject(): void {}
    setTimeout(callback: () => void, ms: number): NodeJS.Timeout {
        return setTimeout(callback, ms);
    }
    clearTimeout(timer: NodeJS.Timeout): void {
        clearTimeout(timer);
    }
}

let environment: Environment;
const cleanups = new Array<() => Promise<void>>();

interface Mounted {
    adapter: MockAdapter;
    endpoint: Endpoint;
}

interface CreatedDevice {
    adapter: MockAdapter;
    device: Awaited<ReturnType<typeof DeviceFactory>>;
    index: number;
}

async function createDevice(type: Types, specs: StateSet): Promise<CreatedDevice> {
    const index = ++instanceCounter;
    const prefix = `0_userdata.0.color${index}`;
    const adapter = new MockAdapter(specs, prefix);
    SubscribeManager.setAdapter(adapter as unknown as ioBroker.Adapter);

    const detectedDevice: DetectedDevice = {
        type,
        isIoBrokerDevice: true,
        states: Object.entries(specs).map(([name, spec]) => ({
            name,
            id: `${prefix}.${name}`,
            type: STATE_TYPES[spec.type],
            read: true,
            write: true,
        })),
    };
    const options: DeviceOptions = {
        uuid: `uuid-color-${index}`,
        enabled: true,
        name: `Color ${index}`,
        oid: prefix,
        type,
        auto: false,
        noComposed: false,
    };
    const device = await DeviceFactory(detectedDevice, adapter as unknown as ioBroker.Adapter, options, false);
    return { adapter, device, index };
}

async function mount(type: Types, specs: StateSet): Promise<Mounted> {
    const { adapter, device, index } = await createDevice(type, specs);
    const converter: GenericDeviceToMatter | null = await matterDeviceFabric(
        device,
        `Color ${index}`,
        `uuid-color-${index}`,
    );
    expect(converter, `no converter for ${type}`).to.not.equal(null);

    const node = await ServerNode.create(ServerNode.RootEndpoint, {
        environment,
        id: `color-${index}`,
        network: { port: 0 },
        productDescription: { name: 'Test', deviceType: DeviceTypeId(0x0016) },
        basicInformation: {
            vendorName: 'ioBroker',
            vendorId: VendorId(0xfff1),
            productName: 'Test',
            productId: 0x8000,
        },
    });
    for (const endpoint of converter!.matterEndpoints) {
        await node.add(endpoint);
    }
    await converter!.init();

    cleanups.push(async () => {
        await node.close();
        await converter!.destroy();
    });

    return { adapter, endpoint: converter!.matterEndpoints[0] };
}

/** The converter handlers run from matter.js reactors after the command returns, so poll for the write. */
async function waitForWrite(adapter: MockAdapter, name: string): Promise<ioBroker.StateValue> {
    for (let i = 0; i < 100; i++) {
        const list = adapter.written.get(name);
        if (list?.length) {
            return list[list.length - 1];
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`no write to ${name}`);
}

async function settle(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 100));
}

async function invoke(endpoint: Endpoint, command: string, request: Record<string, unknown>): Promise<void> {
    await endpoint.act((agent: any) => agent.colorControl[command]({ ...NO_OPTIONS, ...request }));
}

/** Stores the current colour as the global scene of fabric 1, recalled over `transitionTime`. */
async function storeGlobalScene(endpoint: Endpoint, transitionTime: Duration): Promise<void> {
    await endpoint.act((agent: any) => {
        const scenes = agent.scenesManagement;
        scenes.storeGlobalScene(FabricIndex(1));
        scenes.state.sceneTable = scenes.state.sceneTable.map((scene: { sceneId: number }) =>
            scene.sceneId === 0 ? { ...scene, sceneTransitionTime: transitionTime } : scene,
        );
    });
}

/** Emits the event the colour control server sends for an xy command, with x and y in Matter units. */
async function emitXyCommand(endpoint: Endpoint, x: number, y: number): Promise<void> {
    await endpoint.eventsOf(IoBrokerEvents).colorXyControlled.emit(x, y, 0);
}

function colorControlState(endpoint: Endpoint): {
    currentHue: number;
    currentSaturation: number;
    currentX: number;
    currentY: number;
    colorTemperatureMireds: number;
    colorTempPhysicalMinMireds: number;
    colorTempPhysicalMaxMireds: number;
    colorMode: ColorControl.ColorMode;
    enhancedColorMode: ColorControl.EnhancedColorMode;
} {
    return (endpoint.state as any).colorControl;
}

/** ColorTemperatureMireds that matter.js converts the current colour to when the light switches into that mode. */
function convertedMireds(endpoint: Endpoint): number {
    const state = colorControlState(endpoint);
    const mireds =
        state.colorMode === ColorControl.ColorMode.CurrentXAndCurrentY
            ? xyToMireds(state.currentX / 65536, state.currentY / 65536)
            : hsvToMireds((state.currentHue * 360) / 254, state.currentSaturation / 254);
    return Math.min(Math.max(mireds, state.colorTempPhysicalMinMireds), state.colorTempPhysicalMaxMireds);
}

// kelvinToMireds(2001) and kelvinToMireds(6493) round to 500 and 154 mireds, which convert back to 2000 K and
// 6494 K, one kelvin outside the range of the TEMPERATURE state.
const LOW_KELVIN = 2001;
const HIGH_KELVIN = 6493;

/** A CIE light that shows red, with a TRANSITION_TIME state. */
const RED_LIGHT: StateSet = {
    CIE: { type: 'string', val: '[0.6,0.38]' },
    ON: { type: 'boolean', val: true },
    TEMPERATURE: { type: 'number', val: 2700, min: LOW_KELVIN, max: HIGH_KELVIN },
    TRANSITION_TIME: { type: 'number', val: 3000 },
};

describe('colour commands from a Matter controller to an ioBroker light', function () {
    this.timeout(30000);

    let previousLogLevel: LogLevel;

    before(async () => {
        previousLogLevel = Logger.defaultLogLevel;
        Logger.defaultLogLevel = LogLevel.FATAL;
        environment = await createMatterTestEnvironment('color-commands-test');
    });

    afterEach(async () => {
        while (cleanups.length) {
            await cleanups.pop()!();
        }
        SubscribeManager.subscribes.clear();
    });

    after(() => {
        Logger.defaultLogLevel = previousLogLevel;
    });

    describe('ColorTemperatureMapping', () => {
        async function createCt(specs: StateSet): Promise<{ adapter: MockAdapter; device: Ct }> {
            const { adapter, device } = await createDevice(Types.ct, specs);
            if (!(device instanceof Ct)) {
                throw new Error('expected a Ct device');
            }
            return { adapter, device };
        }

        it('writeTemperature throws when the device has no TEMPERATURE state', async () => {
            const { device } = await createCt({ ON: { type: 'boolean', val: true } });
            const mapping = new ColorTemperatureMapping(device);

            let error: unknown;
            try {
                await mapping.writeTemperature(250, 0);
            } catch (e) {
                error = e;
            }

            expect(error).to.be.instanceOf(Error).with.property('message', 'Temperature state not found');
        });

        it('logs once at info level that a device without TEMPERATURE state ignores colour temperature commands', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 0 });
            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 300, transitionTime: 0 });
            await settle();

            expect(
                adapter.infos.filter(message => message.includes('does not support color temperature')),
            ).to.have.length(1);
        });
    });

    describe('CieToMatter', () => {
        it('writes a MoveToColorTemperature command to the TEMPERATURE state in kelvin', async () => {
            const { adapter, endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: 2000, max: 6500 },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 0 });

            expect(await waitForWrite(adapter, 'TEMPERATURE')).to.equal(4000);
        });

        it('writes an xy colour command to the CIE state in the 0..1 range', async () => {
            const { adapter, endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToColor', { colorX: 32768, colorY: 16384, transitionTime: 10 });
            await settle();

            expect(await waitForWrite(adapter, 'CIE')).to.equal('[0.5,0.25]');
        });

        it('writes the transition time of an xy colour command in milliseconds', async () => {
            const { adapter, endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
                TRANSITION_TIME: { type: 'number', val: 0 },
            });

            await invoke(endpoint, 'moveToColor', { colorX: 32768, colorY: 16384, transitionTime: 10 });

            expect(await waitForWrite(adapter, 'TRANSITION_TIME')).to.equal(1000);
        });

        it('sends one x/y pair per xy command, with the commanded x and y and the transition time in ms', async () => {
            const { endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
            });
            const sent = new Array<string>();
            endpoint.eventsOf(IoBrokerEvents).colorXyControlled.on((x, y, transitionTime) => {
                sent.push(`${x},${y},${transitionTime}`);
            });

            await invoke(endpoint, 'moveToColor', { colorX: 32768, colorY: 16384, transitionTime: 10 });
            await invoke(endpoint, 'moveToColor', { colorX: 20000, colorY: 30000, transitionTime: 0 });
            await invoke(endpoint, 'stepColor', { stepX: 1000, stepY: -1000, transitionTime: 5 });
            await settle();

            expect(sent).to.deep.equal(['32768,16384,1000', '20000,30000,0', '21000,29000,500']);
        });

        it('sets CurrentX and CurrentY at once only for an xy command without transition time', async () => {
            const { endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToColor', { colorX: 32768, colorY: 16384, transitionTime: 10 });
            await settle();
            expect(colorControlState(endpoint)).to.include({ currentX: 19661, currentY: 19661 });
            await invoke(endpoint, 'moveToColor', { colorX: 20000, colorY: 30000, transitionTime: 0 });
            await settle();
            expect(colorControlState(endpoint)).to.include({ currentX: 20000, currentY: 30000 });
        });

        it('limits a StepColor to the CurrentX and CurrentY range', async () => {
            const { endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.6,0.3]' },
                ON: { type: 'boolean', val: true },
            });
            const sent = new Array<string>();
            endpoint.eventsOf(IoBrokerEvents).colorXyControlled.on((x, y) => {
                sent.push(`${x},${y}`);
            });

            await invoke(endpoint, 'stepColor', { stepX: 26000, stepY: -30000, transitionTime: 0 });
            await invoke(endpoint, 'stepColor', { stepX: -32768, stepY: 32767, transitionTime: 0 });
            await invoke(endpoint, 'stepColor', { stepX: -32768, stepY: 32767, transitionTime: 0 });
            await settle();

            expect(sent).to.deep.equal(['65279,0', '32511,32767', '0,65279']);
        });

        it('sends nothing for a MoveColor, as the ioBroker device has no rate-based colour move', async () => {
            const { endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
            });
            let sent = 0;
            endpoint.eventsOf(IoBrokerEvents).colorXyControlled.on(() => {
                sent++;
            });

            await invoke(endpoint, 'moveColor', { rateX: 1000, rateY: -1000 });
            await settle();

            expect(sent).to.equal(0);
            expect(colorControlState(endpoint)).to.include({ currentX: 19661, currentY: 19661 });
        });

        it('ignores a colour temperature command when the device has no TEMPERATURE state', async () => {
            const { adapter, endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 0 });
            await settle();

            expect(adapter.written.has('TEMPERATURE')).to.equal(false);
            // The handler resets the attribute to the 1000 K default minimum, telling the controller the change did not apply
            expect(colorControlState(endpoint).colorTemperatureMireds).to.equal(1000);
            expect(colorControlState(endpoint).colorMode).to.equal(ColorControl.ColorMode.CurrentXAndCurrentY);
            expect(colorControlState(endpoint).enhancedColorMode).to.equal(
                ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
            );
        });

        it('writes the transition time of a colour temperature command in milliseconds', async () => {
            const { adapter, endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: 2000, max: 6500 },
                TRANSITION_TIME: { type: 'number', val: 0 },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 5 });

            expect(await waitForWrite(adapter, 'TRANSITION_TIME')).to.equal(500);
        });

        it('writes the transition time of a recalled colour temperature scene in milliseconds', async () => {
            const { adapter, endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: 2000, max: 6500 },
                TRANSITION_TIME: { type: 'number', val: 0 },
            });
            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 0 });
            await settle();
            expect(colorControlState(endpoint).enhancedColorMode).to.equal(
                ColorControl.EnhancedColorMode.ColorTemperatureMireds,
            );
            await storeGlobalScene(endpoint, Seconds(2));
            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 400, transitionTime: 0 });
            await settle();
            adapter.written.clear();

            await endpoint.act((agent: any) => agent.scenesManagement.recallGlobalScene(FabricIndex(1)));

            expect(await waitForWrite(adapter, 'TRANSITION_TIME')).to.equal(2000);
            expect(await waitForWrite(adapter, 'TEMPERATURE')).to.equal(4000);
        });

        it('limits the commanded colour temperature to the TEMPERATURE range at the low end', async () => {
            const { adapter, endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: LOW_KELVIN, max: HIGH_KELVIN },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 600, transitionTime: 0 });

            expect(await waitForWrite(adapter, 'TEMPERATURE')).to.equal(LOW_KELVIN);
        });

        // [0.6,0.38] converts to the warmest white the light has, 500 mireds, so each command below targets the value
        // the switch from xy converts to, and starts no transition.
        for (const [command, request, expectedWrites] of [
            [
                'moveToColorTemperature',
                { colorTemperatureMireds: 600, transitionTime: 0 },
                ['TRANSITION_TIME=0', `TEMPERATURE=${LOW_KELVIN}`],
            ],
            [
                'stepColorTemperature',
                {
                    stepMode: ColorControl.StepMode.Up,
                    stepSize: 50,
                    transitionTime: 0,
                    colorTemperatureMinimumMireds: 0,
                    colorTemperatureMaximumMireds: 0,
                },
                ['TRANSITION_TIME=0', `TEMPERATURE=${LOW_KELVIN}`],
            ],
            [
                'moveColorTemperature',
                {
                    moveMode: ColorControl.MoveMode.Up,
                    rate: 10,
                    colorTemperatureMinimumMireds: 0,
                    colorTemperatureMaximumMireds: 0,
                },
                [`TEMPERATURE=${LOW_KELVIN}`],
            ],
        ] as const) {
            it(`sends the converted colour temperature when ${command} switches from xy to that value`, async () => {
                const { adapter, endpoint } = await mount(Types.cie, RED_LIGHT);

                await invoke(endpoint, command, request);
                await settle();

                expect(adapter.writeLog).to.deep.equal(expectedWrites);
                expect(colorControlState(endpoint).colorMode).to.equal(ColorControl.ColorMode.ColorTemperatureMireds);
            });
        }

        it('sends only the target when a command switches from xy to another colour temperature', async () => {
            const { adapter, endpoint } = await mount(Types.cie, RED_LIGHT);

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 5 });
            await settle();

            expect(adapter.writeLog).to.deep.equal(['TRANSITION_TIME=500', 'TEMPERATURE=4000']);
        });

        it('sends nothing when the light already has the commanded colour temperature', async () => {
            const { adapter, endpoint } = await mount(Types.cie, RED_LIGHT);
            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 0 });
            await settle();
            adapter.writeLog.length = 0;

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 0 });
            await settle();

            expect(adapter.writeLog).to.deep.equal([]);
        });

        it('sends the colour temperature of a recalled scene that equals the one converted from xy', async () => {
            const { adapter, endpoint } = await mount(Types.cie, RED_LIGHT);
            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 600, transitionTime: 0 });
            await settle();
            await storeGlobalScene(endpoint, Seconds(0));
            await invoke(endpoint, 'moveToColor', { colorX: 39321, colorY: 24903, transitionTime: 0 });
            await settle();
            adapter.writeLog.length = 0;

            await endpoint.act((agent: any) => agent.scenesManagement.recallGlobalScene(FabricIndex(1)));
            await settle();

            expect(adapter.writeLog.filter(write => write.startsWith('TEMPERATURE'))).to.deep.equal([
                `TEMPERATURE=${LOW_KELVIN}`,
            ]);
        });

        it('sends nothing for a recalled scene at the colour temperature a mode switch sent', async () => {
            const { adapter, endpoint } = await mount(Types.cie, RED_LIGHT);
            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 600, transitionTime: 0 });
            await settle();
            await storeGlobalScene(endpoint, Seconds(0));
            adapter.writeLog.length = 0;

            await endpoint.act((agent: any) => agent.scenesManagement.recallGlobalScene(FabricIndex(1)));
            await settle();

            expect(adapter.writeLog).to.deep.equal([]);
        });

        it('returns to xy mode when a light without TEMPERATURE state switches to the converted value', async () => {
            const { endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.6,0.38]' },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToColorTemperature', {
                colorTemperatureMireds: convertedMireds(endpoint),
                transitionTime: 0,
            });
            await settle();

            expect(colorControlState(endpoint).colorMode).to.equal(ColorControl.ColorMode.CurrentXAndCurrentY);
        });

        it('logs a failing write of the colour temperature instead of leaving the rejection unhandled', async () => {
            const { adapter, endpoint } = await mount(Types.cie, RED_LIGHT);
            adapter.failingStates.add('TEMPERATURE');
            const unhandled = new Array<unknown>();
            const onUnhandled = (reason: unknown): void => {
                unhandled.push(reason);
            };
            const lines = new Array<string>();
            const destination = Logger.destinations.default;
            const { write, facilityLevels } = destination;
            destination.facilityLevels = { ...facilityLevels, IoBrokerEvents: LogLevel.WARN };
            destination.write = text => {
                lines.push(text);
            };
            process.prependListener('unhandledRejection', onUnhandled);
            try {
                await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 0 });
                await settle();
            } finally {
                process.off('unhandledRejection', onUnhandled);
                destination.write = write;
                destination.facilityLevels = facilityLevels;
            }

            expect(unhandled).to.deep.equal([]);
            expect(
                lines.filter(line => line.includes('could not apply a command to the ioBroker device')),
            ).to.have.length(1);
        });

        it('sends only the commanded colour temperature when the light is already in that mode', async () => {
            const { adapter, endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: 2000, max: 6500 },
            });
            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 0 });
            await settle();
            adapter.written.clear();

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 400, transitionTime: 0 });
            await settle();

            expect(adapter.written.get('TEMPERATURE')).to.deep.equal([2500]);
        });

        it('limits the commanded colour temperature to the TEMPERATURE range at the high end', async () => {
            const { adapter, endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: LOW_KELVIN, max: HIGH_KELVIN },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 100, transitionTime: 0 });

            expect(await waitForWrite(adapter, 'TEMPERATURE')).to.equal(HIGH_KELVIN);
        });

        it('converts an ioBroker colour temperature to mireds within the declared range', async () => {
            const { adapter, endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: 2000, max: 6500 },
            });

            await adapter.pushValue('TEMPERATURE', 4000);
            expect(colorControlState(endpoint).colorTemperatureMireds).to.equal(250);

            await adapter.pushValue('TEMPERATURE', 10000);
            expect(colorControlState(endpoint).colorTemperatureMireds).to.equal(154);
        });

        it('limits the declared colour temperature range to 1000..20000 K', async () => {
            const { endpoint } = await mount(Types.cie, {
                CIE: { type: 'string', val: '[0.3,0.3]' },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: 500, max: 30000 },
            });

            expect(colorControlState(endpoint).colorTempPhysicalMinMireds).to.equal(50);
            expect(colorControlState(endpoint).colorTempPhysicalMaxMireds).to.equal(1000);
        });
    });

    describe('CtToMatter', () => {
        it('writes a MoveToColorTemperature command to the TEMPERATURE state in kelvin', async () => {
            const { adapter, endpoint } = await mount(Types.ct, {
                TEMPERATURE: { type: 'number', val: 2700, min: 2000, max: 6500 },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 0 });

            expect(await waitForWrite(adapter, 'TEMPERATURE')).to.equal(4000);
        });

        it('limits the commanded colour temperature to the TEMPERATURE range at the low end', async () => {
            const { adapter, endpoint } = await mount(Types.ct, {
                TEMPERATURE: { type: 'number', val: 2700, min: LOW_KELVIN, max: HIGH_KELVIN },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 600, transitionTime: 0 });

            expect(await waitForWrite(adapter, 'TEMPERATURE')).to.equal(LOW_KELVIN);
        });

        it('limits the commanded colour temperature to the TEMPERATURE range at the high end', async () => {
            const { adapter, endpoint } = await mount(Types.ct, {
                TEMPERATURE: { type: 'number', val: 2700, min: LOW_KELVIN, max: HIGH_KELVIN },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 100, transitionTime: 0 });

            expect(await waitForWrite(adapter, 'TEMPERATURE')).to.equal(HIGH_KELVIN);
        });

        it('converts an ioBroker colour temperature to mireds within the declared range', async () => {
            const { adapter, endpoint } = await mount(Types.ct, {
                TEMPERATURE: { type: 'number', val: 2700, min: 2000, max: 6500 },
                ON: { type: 'boolean', val: true },
            });

            await adapter.pushValue('TEMPERATURE', 4000);
            expect(colorControlState(endpoint).colorTemperatureMireds).to.equal(250);

            await adapter.pushValue('TEMPERATURE', 10000);
            expect(colorControlState(endpoint).colorTemperatureMireds).to.equal(154);

            await adapter.pushValue('TEMPERATURE', 1500);
            expect(colorControlState(endpoint).colorTemperatureMireds).to.equal(500);
        });

        it('limits the declared colour temperature range to 1000..20000 K', async () => {
            const { endpoint } = await mount(Types.ct, {
                TEMPERATURE: { type: 'number', val: 2700, min: 500, max: 30000 },
                ON: { type: 'boolean', val: true },
            });

            expect(colorControlState(endpoint).colorTempPhysicalMinMireds).to.equal(50);
            expect(colorControlState(endpoint).colorTempPhysicalMaxMireds).to.equal(1000);
        });
    });

    describe('HueAndRgbToMatter', () => {
        it('sends only the target when a command switches from hue/saturation to another colour temperature', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: LOW_KELVIN, max: HIGH_KELVIN },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 600, transitionTime: 0 });
            await settle();

            expect(adapter.written.get('TEMPERATURE')).to.deep.equal([LOW_KELVIN]);
        });

        it('sends the converted colour temperature when a command switches from hue/saturation to that value', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: LOW_KELVIN, max: HIGH_KELVIN },
            });

            await invoke(endpoint, 'moveToColorTemperature', {
                colorTemperatureMireds: convertedMireds(endpoint),
                transitionTime: 0,
            });
            await settle();

            // Hue 0 at full saturation converts to 160 mireds.
            expect(adapter.written.get('TEMPERATURE')).to.deep.equal([6250]);
        });

        const otherModeCommands: [mode: string, command: string, request: Record<string, unknown>][] = [
            ['colour temperature', 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 0 }],
            ['xy', 'moveToColor', { colorX: 20000, colorY: 20000, transitionTime: 0 }],
        ];
        for (const [mode, command, request] of otherModeCommands) {
            it(`finishes a hue and saturation command that leaves the ${mode} mode on a light without SATURATION`, async () => {
                const { adapter, endpoint } = await mount(Types.hue, {
                    HUE: { type: 'number', val: 0, min: 0, max: 360 },
                    ON: { type: 'boolean', val: true },
                    TEMPERATURE: { type: 'number', val: 2700, min: LOW_KELVIN, max: HIGH_KELVIN },
                });
                await invoke(endpoint, command, request);
                await settle();

                await invoke(endpoint, 'moveToHueAndSaturation', { hue: 127, saturation: 100, transitionTime: 0 });

                expect(await waitForWrite(adapter, 'HUE')).to.equal(180);
                await settle();
                expect(colorControlState(endpoint).currentSaturation).to.equal(254);
            });
        }

        it('finishes an xy command when the ioBroker write fails', async () => {
            const { adapter, endpoint } = await mount(Types.cie, RED_LIGHT);
            adapter.failingStates.add('CIE');

            await invoke(endpoint, 'moveToColor', { colorX: 20000, colorY: 20000, transitionTime: 0 });

            expect(colorControlState(endpoint).currentX).to.equal(20000);
        });

        const HUE_180 = 127;

        const commandsWithTransitionTime: [command: string, request: Record<string, unknown>][] = [
            ['moveToHue', { hue: HUE_180, direction: ColorControl.Direction.Shortest, transitionTime: 10 }],
            ['moveToSaturation', { saturation: 127, transitionTime: 10 }],
            ['moveToHueAndSaturation', { hue: HUE_180, saturation: 127, transitionTime: 10 }],
            ['moveToColor', { colorX: 20000, colorY: 20000, transitionTime: 10 }],
        ];
        for (const [command, request] of commandsWithTransitionTime) {
            it(`writes the transition time of a ${command} command in milliseconds`, async () => {
                const { adapter, endpoint } = await mount(Types.hue, {
                    HUE: { type: 'number', val: 0, min: 0, max: 360 },
                    SATURATION: { type: 'number', val: 100, min: 0, max: 100 },
                    DIMMER: { type: 'number', val: 100, min: 0, max: 100 },
                    ON: { type: 'boolean', val: true },
                    TRANSITION_TIME: { type: 'number', val: 0 },
                });

                await invoke(endpoint, command, request);

                expect(await waitForWrite(adapter, 'TRANSITION_TIME')).to.equal(1000);
            });
        }

        it('starts at 100 % when the DIMMER state has no value yet', async () => {
            const { endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                DIMMER: { type: 'number', val: null, min: 0, max: 255 },
                ON: { type: 'boolean', val: true },
            });

            expect((endpoint.state as any).levelControl.currentLevel).to.equal(LightingLevel.MAX);
        });

        it('keeps the CurrentLevel of the level mapping for a Hue device at DIMMER 0, so On restores 100 %', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                DIMMER: { type: 'number', val: 0, min: 0, max: 100 },
                ON: { type: 'boolean', val: true },
            });
            expect((endpoint.state as any).levelControl.currentLevel).to.equal(LightingLevel.MAX);
            expect((endpoint.state as any).onOff.onOff).to.equal(false);

            await endpoint.act((agent: any) => agent.onOff.on());

            expect(await waitForWrite(adapter, 'DIMMER')).to.equal(100);
        });

        it('takes CurrentLevel from DIMMER, not from the RGB brightness, for an RGB device with DIMMER', async () => {
            const { endpoint } = await mount(Types.rgbSingle, {
                RGB: { type: 'string', val: '#ff0000' },
                DIMMER: { type: 'number', val: 50, min: 0, max: 100 },
                ON: { type: 'boolean', val: true },
            });
            expect((endpoint.state as any).levelControl.currentLevel).to.equal(127);
        });

        it('keeps the CurrentLevel of DIMMER when the RGB state of an RGB device with DIMMER changes', async () => {
            const { adapter, endpoint } = await mount(Types.rgbSingle, {
                RGB: { type: 'string', val: '#ff0000' },
                DIMMER: { type: 'number', val: 50, min: 0, max: 100 },
                ON: { type: 'boolean', val: true },
            });

            await adapter.pushValue('RGB', '#00ff00');
            await settle();

            expect((endpoint.state as any).levelControl.currentLevel).to.equal(127);
            expect(colorControlState(endpoint).currentHue).to.equal(85);
        });

        it('keeps the RGB brightness on a MoveToHue command of an RGB device with DIMMER', async () => {
            const { adapter, endpoint } = await mount(Types.rgbSingle, {
                RGB: { type: 'string', val: '#ff0000' },
                DIMMER: { type: 'number', val: 50, min: 0, max: 100 },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToHue', {
                hue: HUE_180,
                direction: ColorControl.Direction.Shortest,
                transitionTime: 0,
            });

            expect(await waitForWrite(adapter, 'RGB')).to.equal('#00ffff');
        });

        it('writes a MoveToHue command to the HUE state in degrees', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                SATURATION: { type: 'number', val: 100, min: 0, max: 100 },
                DIMMER: { type: 'number', val: 100, min: 0, max: 100 },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToHue', {
                hue: HUE_180,
                direction: ColorControl.Direction.Shortest,
                transitionTime: 0,
            });

            expect(await waitForWrite(adapter, 'HUE')).to.equal(180);
        });

        it('writes the colour of a MoveToHue command to the RGB state of an RGB device', async () => {
            const { adapter, endpoint } = await mount(Types.rgbSingle, {
                RGB: { type: 'string', val: '#ff0000' },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToHue', {
                hue: HUE_180,
                direction: ColorControl.Direction.Shortest,
                transitionTime: 0,
            });

            expect(await waitForWrite(adapter, 'RGB')).to.equal('#00ffff');
        });

        it('writes the colour of a MoveToHue command to the RGBW state of an RGBW device', async () => {
            const { adapter, endpoint } = await mount(Types.rgbwSingle, {
                RGBW: { type: 'string', val: '#ff000000' },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToHue', {
                hue: HUE_180,
                direction: ColorControl.Direction.Shortest,
                transitionTime: 0,
            });

            expect(await waitForWrite(adapter, 'RGBW')).to.equal('#00ffff00');
        });

        it('characterization: MoveToSaturation keeps the current hue of an RGB device in degrees', async () => {
            const { adapter, endpoint } = await mount(Types.rgbSingle, {
                RGB: { type: 'string', val: '#00ffff' },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToSaturation', { saturation: 127, transitionTime: 0 });

            expect(await waitForWrite(adapter, 'RGB')).to.equal('#80ffff');
        });

        it('characterization: MoveToHueAndSaturation writes the hue in degrees', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                SATURATION: { type: 'number', val: 100, min: 0, max: 100 },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToHueAndSaturation', { hue: HUE_180, saturation: 254, transitionTime: 0 });

            expect(await waitForWrite(adapter, 'HUE')).to.equal(180);
        });

        it('keeps hue/saturation mode when a light without TEMPERATURE state gets a colour temperature command', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 0 });
            await settle();

            expect(adapter.written.has('TEMPERATURE')).to.equal(false);
            expect(colorControlState(endpoint).colorTemperatureMireds).to.equal(1000);
            expect(colorControlState(endpoint).colorMode).to.equal(
                ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
            );
            expect(colorControlState(endpoint).enhancedColorMode).to.equal(
                ColorControl.EnhancedColorMode.CurrentHueAndCurrentSaturation,
            );
        });

        it('keeps xy mode when a light without TEMPERATURE state in xy mode gets a colour temperature command', async () => {
            const { adapter, endpoint } = await mount(Types.rgbSingle, {
                RGB: { type: 'string', val: '#ff0000' },
                ON: { type: 'boolean', val: true },
            });

            await invoke(endpoint, 'moveToColor', { colorX: 20000, colorY: 20000, transitionTime: 0 });
            await waitForWrite(adapter, 'RGB');
            await settle();
            expect(colorControlState(endpoint).colorMode).to.equal(ColorControl.ColorMode.CurrentXAndCurrentY);
            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 250, transitionTime: 0 });
            await settle();

            expect(colorControlState(endpoint).colorMode).to.equal(ColorControl.ColorMode.CurrentXAndCurrentY);
            expect(colorControlState(endpoint).enhancedColorMode).to.equal(
                ColorControl.EnhancedColorMode.CurrentXAndCurrentY,
            );
        });

        it('limits the commanded colour temperature to the TEMPERATURE range at the low end', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: LOW_KELVIN, max: HIGH_KELVIN },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 600, transitionTime: 0 });

            expect(await waitForWrite(adapter, 'TEMPERATURE')).to.equal(LOW_KELVIN);
        });

        it('limits the commanded colour temperature to the TEMPERATURE range at the high end', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: LOW_KELVIN, max: HIGH_KELVIN },
            });

            await invoke(endpoint, 'moveToColorTemperature', { colorTemperatureMireds: 100, transitionTime: 0 });

            expect(await waitForWrite(adapter, 'TEMPERATURE')).to.equal(HIGH_KELVIN);
        });

        it('converts an ioBroker colour temperature to mireds within the declared range', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: 2000, max: 6500 },
            });

            await adapter.pushValue('TEMPERATURE', 4000);
            expect(colorControlState(endpoint).colorTemperatureMireds).to.equal(250);

            await adapter.pushValue('TEMPERATURE', 1500);
            expect(colorControlState(endpoint).colorTemperatureMireds).to.equal(500);
        });

        it('limits the declared colour temperature range to 1000..20000 K', async () => {
            const { endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                ON: { type: 'boolean', val: true },
                TEMPERATURE: { type: 'number', val: 2700, min: 500, max: 30000 },
            });

            expect(colorControlState(endpoint).colorTempPhysicalMinMireds).to.equal(50);
            expect(colorControlState(endpoint).colorTempPhysicalMaxMireds).to.equal(1000);
        });

        it('does not change the DIMMER state of a Hue device at level 1 on an xy colour command', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                SATURATION: { type: 'number', val: 100, min: 0, max: 100 },
                DIMMER: { type: 'number', val: 50, min: 0, max: 100 },
                ON: { type: 'boolean', val: true },
            });
            await endpoint.act((agent: any) =>
                agent.levelControl.moveToLevel({ ...NO_OPTIONS, level: 1, transitionTime: 0 }),
            );
            expect(await waitForWrite(adapter, 'DIMMER')).to.equal(1);

            await emitXyCommand(endpoint, 20000, 20000);
            await waitForWrite(adapter, 'HUE');
            await settle();

            expect(adapter.written.get('DIMMER')).to.deep.equal([1]);
        });

        it('writes the hue of an xy colour command to the HUE state in whole degrees', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                SATURATION: { type: 'number', val: 100, min: 0, max: 100 },
                ON: { type: 'boolean', val: true },
            });

            // x = y = 20000 / 65536; xyToRgb + rgbToHsv give 235.24 degrees for this colour
            await emitXyCommand(endpoint, 20000, 20000);

            expect(await waitForWrite(adapter, 'HUE')).to.equal(235);
        });

        it('writes the saturation of an xy colour command to the SATURATION state in percent', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                SATURATION: { type: 'number', val: 100, min: 0, max: 100 },
                ON: { type: 'boolean', val: true },
            });

            // xyToRgb gives (0xe7, 0xe9, 0xff) / 255 for this colour, saturation 1 - 231/255
            await emitXyCommand(endpoint, 20000, 20000);

            expect(await waitForWrite(adapter, 'SATURATION')).to.equal(9);
        });

        it('keeps the brightness of a dimmed RGB device on an xy colour command', async () => {
            const { adapter, endpoint } = await mount(Types.rgbSingle, {
                RGB: { type: 'string', val: '#400000' },
                ON: { type: 'boolean', val: true },
            });

            await emitXyCommand(endpoint, 20000, 20000);

            // The full scale colour #e7e9ff at the brightness 0x40 of #400000
            expect(await waitForWrite(adapter, 'RGB')).to.equal('#3a3a40');
        });

        it('shows an xy colour at full brightness on an RGB device whose state is black', async () => {
            const { adapter, endpoint } = await mount(Types.rgbSingle, {
                RGB: { type: 'string', val: '#000000' },
                ON: { type: 'boolean', val: true },
            });

            await emitXyCommand(endpoint, 20000, 20000);

            expect(await waitForWrite(adapter, 'RGB')).to.equal('#e7e9ff');
        });

        it('keeps the brightness of a dimmed RGBW device, white included, on an xy colour command', async () => {
            const { adapter, endpoint } = await mount(Types.rgbwSingle, {
                RGBW: { type: 'string', val: '#20000020' },
                ON: { type: 'boolean', val: true },
            });

            await emitXyCommand(endpoint, 20000, 20000);

            // Red plus white of #20000020 is 0x40; the colour #000218e7 at that brightness
            expect(await waitForWrite(adapter, 'RGBW')).to.equal('#0000063a');
        });

        it('keeps a full scale RGB value and does not write DIMMER on an xy colour command', async () => {
            const { adapter, endpoint } = await mount(Types.rgbSingle, {
                RGB: { type: 'string', val: '#ff0000' },
                DIMMER: { type: 'number', val: 50, min: 0, max: 100 },
                ON: { type: 'boolean', val: true },
            });
            await adapter.pushValue('DIMMER', 50);
            expect((endpoint.state as any).levelControl.currentLevel).to.equal(127);

            await emitXyCommand(endpoint, 20000, 20000);

            expect(await waitForWrite(adapter, 'RGB')).to.equal('#e7e9ff');
            expect(adapter.written.has('DIMMER')).to.equal(false);
        });

        it('converts the Matter xy units of an xy colour command for the RGB state of an RGB device', async () => {
            const { adapter, endpoint } = await mount(Types.rgbSingle, {
                RGB: { type: 'string', val: '#ff0000' },
                ON: { type: 'boolean', val: true },
            });

            await emitXyCommand(endpoint, 20000, 20000);

            expect(await waitForWrite(adapter, 'RGB')).to.equal('#e7e9ff');
        });

        it('converts the Matter xy units of an xy colour command for the RGBW state of an RGBW device', async () => {
            const { adapter, endpoint } = await mount(Types.rgbwSingle, {
                RGBW: { type: 'string', val: '#ff000000' },
                ON: { type: 'boolean', val: true },
            });

            await emitXyCommand(endpoint, 20000, 20000);

            expect(await waitForWrite(adapter, 'RGBW')).to.equal('#000218e7');
        });

        it('characterization: a MoveToHue command at level 1 writes a non-black colour to an RGB device', async () => {
            // #010000 has HSV value 1/255, which maps to level 1
            const { adapter, endpoint } = await mount(Types.rgbSingle, {
                RGB: { type: 'string', val: '#010000' },
                ON: { type: 'boolean', val: true },
            });
            expect((endpoint.state as any).levelControl.currentLevel).to.equal(1);

            await invoke(endpoint, 'moveToHue', {
                hue: HUE_180,
                direction: ColorControl.Direction.Shortest,
                transitionTime: 0,
            });

            expect(await waitForWrite(adapter, 'RGB')).to.equal('#000101');
        });

        it('limits red plus white of an RGBW device to full scale for the saturation', async () => {
            // Red 255 + white 128 is limited to 1, so the colour is (1, 0.5, 0.5) with saturation 0.5
            const { endpoint } = await mount(Types.rgbwSingle, {
                RGBW: { type: 'string', val: '#ff000080' },
                ON: { type: 'boolean', val: true },
            });

            expect(colorControlState(endpoint).currentSaturation).to.equal(127);
        });

        it('limits red plus white of an RGBW device to full scale for the xy colour', async () => {
            const { adapter, endpoint } = await mount(Types.rgbwSingle, {
                RGBW: { type: 'string', val: '#ff000000' },
                ON: { type: 'boolean', val: true },
            });
            await invoke(endpoint, 'moveToColor', { colorX: 20000, colorY: 20000, transitionTime: 0 });
            await waitForWrite(adapter, 'RGBW');
            await settle();
            expect(colorControlState(endpoint).colorMode).to.equal(ColorControl.ColorMode.CurrentXAndCurrentY);

            await adapter.pushValue('RGBW', '#ff000080');

            // rgbToXy(1, 128/255, 128/255)
            expect(colorControlState(endpoint).currentX).to.equal(34308);
            expect(colorControlState(endpoint).currentY).to.equal(20528);
        });

        it('characterization: an ioBroker hue in degrees reaches currentHue in the Matter range', async () => {
            const { adapter, endpoint } = await mount(Types.hue, {
                HUE: { type: 'number', val: 0, min: 0, max: 360 },
                ON: { type: 'boolean', val: true },
            });

            await adapter.pushValue('HUE', 180);

            expect(colorControlState(endpoint).currentHue).to.equal(HUE_180);
        });
    });
});
