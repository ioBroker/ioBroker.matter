import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    Bytes,
    DeviceTypeId,
    type Endpoint,
    Environment,
    LogLevel,
    Logger,
    ServerNode,
    Time,
    Timestamp,
    VendorId,
} from '@matter/main';
import { MeasurementType, Status, StatusResponseError } from '@matter/main/types';
import {
    ConcentrationMeasurement,
    PowerSource,
    ElectricalPowerMeasurement,
    FanControl,
    ModeBase,
    OperationalState,
    ResourceMonitoring,
    RvcCleanMode,
    RvcOperationalState,
    RvcRunMode,
    Thermostat,
    WindowCovering,
} from '@matter/main/clusters';
import { StateType, Types } from '@iobroker/type-detector';
import DeviceFactory from '../src/lib/DeviceFactory';
import { PropertyType } from '../src/lib/devices/DeviceStateObject';
import { Blind } from '../src/lib/devices/Blind';
import type { DetectedDevice, DeviceOptions, GenericDevice } from '../src/lib/devices/GenericDevice';
import { SubscribeManager } from '../src/lib/SubscribeManager';
import { createMatterTestEnvironment } from './helpers/matterTestEnvironment';
import { OnOffServer } from '@matter/main/behaviors';
import matterDeviceFabric from '../src/matter/to-matter/matterFactory';
import type { GenericDeviceToMatter } from '../src/matter/to-matter/GenericDeviceToMatter';
import { AirPurifierToMatter } from '../src/matter/to-matter/AirPurifierToMatter';
import { AirQualityToMatter } from '../src/matter/to-matter/AirQualityToMatter';
import { ContactToMatter } from '../src/matter/to-matter/ContactToMatter';
import { IoRvcOperationalStateServer } from '../src/matter/behaviors/EventedRvcServers';
import { FanToMatter } from '../src/matter/to-matter/FanToMatter';
import { FlowToMatter } from '../src/matter/to-matter/FlowToMatter';
import { MotionToMatter } from '../src/matter/to-matter/MotionToMatter';
import { PressureToMatter } from '../src/matter/to-matter/PressureToMatter';
import { PumpToMatter } from '../src/matter/to-matter/PumpToMatter';
import { VacuumCleanerToMatter } from '../src/matter/to-matter/VacuumCleanerToMatter';
import { BaseServerNode } from '../src/matter/BaseServerNode';
import type { MatterAdapter } from '../src/main';
import type { StructuredJsonFormData } from '../src/lib/JsonConfigUtils';
import { IoFanControlServer } from '../src/matter/behaviors/IoFanControlServer';
import { remoteWriteContext } from './helpers/remoteActor';
import { EventedWindowCoveringServer } from '../src/matter/behaviors/EventedWindowCoveringServer';

// ---------------------------------------------------------------------------------------------------------------
// ioBroker side: a mock adapter that serves exactly the states a test asks for, so the hasX() gating in the
// converters can be driven per test case.
// ---------------------------------------------------------------------------------------------------------------

interface StateSpec {
    type: 'number' | 'boolean' | 'string';
    val?: any;
    unit?: string;
    min?: number;
    max?: number;
    states?: Record<string, string>;
}

type StateSet = Record<string, StateSpec>;

const STATE_TYPES: Record<StateSpec['type'], StateType> = {
    number: StateType.Number,
    boolean: StateType.Boolean,
    string: StateType.String,
};

const num = (val?: number | null, unit?: string): StateSpec => ({ type: 'number', val, unit });
const percent = (val?: number | null): StateSpec => ({ type: 'number', val, min: 0, max: 100, unit: '%' });
const bool = (val?: boolean): StateSpec => ({ type: 'boolean', val });
const enumeration = (labels: string[], val = 0): StateSpec => ({
    type: 'number',
    val,
    states: Object.fromEntries(labels.map((label, index) => [String(index), label])),
});

const FAN_SPEEDS = ['AUTO', 'HIGH', 'LOW', 'MEDIUM', 'QUIET', 'TURBO'];
const FAN_SWINGS = ['AUTO', 'HORIZONTAL', 'STATIONARY', 'VERTICAL'];
const AIRFLOW_DIRECTIONS = ['FORWARD', 'REVERSE'];
const VACUUM_RUN_MODES = ['IDLE', 'CLEANING', 'MAPPING'];
const VACUUM_MODES = ['AUTO', 'NORMAL', 'QUIET', 'ECO', 'EXPRESS'];
const VACUUM_STATES = ['HOME', 'CLEANING', 'PAUSE'];

const AQI_LEVELS = ['UNKNOWN', 'GOOD', 'FAIR', 'MODERATE', 'POOR', 'VERY_POOR', 'EXTREMELY_POOR'];
const POLLUTANT_LEVELS = ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

let instanceCounter = 0;

class MockAdapter {
    readonly namespace = 'matter.0';
    readonly log = {
        silly: (): void => {},
        debug: (): void => {},
        info: (): void => {},
        warn: (): void => {},
        error: (message: string): void => console.error(message),
    };
    readonly #specs: StateSet;
    readonly #prefix: string;
    readonly #values = new Map<string, ioBroker.State>();

    constructor(specs: StateSet, prefix: string) {
        this.#specs = specs;
        this.#prefix = prefix;
    }

    idOf(name: string): string {
        return `${this.#prefix}.${name}`;
    }

    #specOf(id: string): StateSpec | undefined {
        return this.#specs[id.substring(this.#prefix.length + 1)];
    }

    async getForeignObjectAsync(id: string): Promise<ioBroker.Object | null> {
        const spec = this.#specOf(id);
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
                unit: spec.unit,
                states: spec.states,
            },
            native: {},
        } as ioBroker.Object;
    }

    async getForeignStateAsync(id: string): Promise<ioBroker.State | null> {
        const existing = this.#values.get(id);
        if (existing) {
            return existing;
        }
        const spec = this.#specOf(id);
        if (!spec) {
            return null;
        }
        const state = {
            // An explicit null is kept: js-controller reports a state without a value as null
            val: spec.val !== undefined ? spec.val : spec.type === 'boolean' ? false : spec.type === 'number' ? 0 : '',
            ack: true,
            ts: Date.now(),
        } as ioBroker.State;
        this.#values.set(id, state);
        return state;
    }

    /** Lets every state write fail, as a refused write of the real adapter would. */
    failWrites = false;

    /** While set, every state write waits for this promise, as a slow write of the real adapter would. */
    heldWrites?: Promise<void>;

    async setForeignStateAsync(id: string, value: any): Promise<void> {
        await this.heldWrites;
        if (this.failWrites) {
            throw new Error(`Write of ${id} refused`);
        }
        const val = typeof value === 'object' && value !== null && 'val' in value ? value.val : value;
        this.#values.set(id, { val, ack: true, ts: Date.now() } as ioBroker.State);
    }

    /** Simulates an acked value arriving from the real device, awaiting the full handler chain. */
    async pushValue(name: string, val: any): Promise<void> {
        const id = this.idOf(name);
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
    readonly #timers = new Map<NodeJS.Timeout, () => void>();
    setTimeout(callback: () => void, ms: number): NodeJS.Timeout {
        const timer = setTimeout(() => {
            this.#timers.delete(timer);
            callback();
        }, ms);
        this.#timers.set(timer, callback);
        return timer;
    }
    clearTimeout(timer: NodeJS.Timeout | undefined): void {
        if (timer !== undefined) {
            this.#timers.delete(timer);
            clearTimeout(timer);
        }
    }
    /** Runs every pending timer now instead of after its delay. */
    async fireAllTimers(): Promise<void> {
        const pending = [...this.#timers];
        this.#timers.clear();
        for (const [timer, callback] of pending) {
            clearTimeout(timer);
            callback();
        }
        await settle();
    }
}

/** Lets the async work that Matter events and timers started finish. */
async function settle(): Promise<void> {
    for (let round = 0; round < 10; round++) {
        await new Promise(resolve => setImmediate(resolve));
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Matter side: one shared in-memory environment; endpoints are added to a real ServerNode exactly like DeviceNode
// does it, so behavior conformance is validated for real.
// ---------------------------------------------------------------------------------------------------------------

let environment: Environment;

async function createNode(id: string): Promise<ServerNode> {
    return ServerNode.create(ServerNode.RootEndpoint, {
        environment,
        id,
        network: { port: 0 },
        productDescription: { name: 'Test', deviceType: DeviceTypeId(0x0016) },
        basicInformation: {
            vendorName: 'ioBroker',
            vendorId: VendorId(0xfff1),
            productName: 'Test',
            productId: 0x8000,
        },
    });
}

interface Mounted {
    adapter: MockAdapter;
    device: GenericDevice;
    converter: GenericDeviceToMatter;
    node: ServerNode;
}

const cleanups = new Array<() => Promise<void>>();

/**
 * Builds the ioBroker device, runs it through the production factory and mounts the resulting endpoints on a real
 * ServerNode. Nothing here swallows errors: a conformance violation fails the test that mounted the device.
 */
async function mount(
    type: Types,
    specs: StateSet,
    beforeAdd?: (converter: GenericDeviceToMatter, device: GenericDevice) => void,
): Promise<Mounted> {
    const index = ++instanceCounter;
    const prefix = `0_userdata.0.test${index}`;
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
        uuid: `uuid-${index}`,
        enabled: true,
        name: `Test ${index}`,
        oid: prefix,
        type,
        auto: false,
        noComposed: false,
    };
    const device = await DeviceFactory(detectedDevice, adapter as unknown as ioBroker.Adapter, options, false);
    const converter = await matterDeviceFabric(device, `Test ${index}`, `uuid-${index}`);
    expect(converter, `no converter for ${type}`).to.not.equal(null);

    beforeAdd?.(converter!, device);
    const node = await createNode(`test-${index}`);
    for (const endpoint of converter!.matterEndpoints) {
        await node.add(endpoint);
    }
    await converter!.init();

    cleanups.push(async () => {
        await node.close();
        await converter!.destroy();
    });

    return { adapter, device, converter: converter!, node };
}

function endpointsOf(mounted: Mounted): any[] {
    return mounted.converter.matterEndpoints;
}

/**
 * Writes FanControl attributes of the first endpoint as a remote client, each in its own transaction like a network
 * write request. Resolves to the first refusing status, if any; the other attributes are still written.
 */
async function clientFanControlWrite(mounted: Mounted, values: Record<string, unknown>): Promise<Status | undefined> {
    const [endpoint] = mounted.converter.matterEndpoints;
    let refused: Status | undefined;
    for (const [name, value] of Object.entries(values)) {
        try {
            await remoteWriteContext(mounted.node).act(context => {
                Object.assign(endpoint.agentFor(context).get(IoFanControlServer).state, { [name]: value });
            });
        } catch (error) {
            const status = StatusResponseError.of(error)?.code;
            if (status === undefined) {
                throw error;
            }
            refused ??= status;
        }
    }
    return refused;
}

/** Writes SystemMode as a remote client; returns the status of a refused write. */
async function clientSystemModeWrite(mounted: Mounted, systemMode: Thermostat.SystemMode): Promise<Status | undefined> {
    const [endpoint] = mounted.converter.matterEndpoints;
    const thermostat = endpoint.behaviors.supported.thermostat;
    try {
        await remoteWriteContext(mounted.node).act(context => {
            Object.assign(endpoint.agentFor(context).get(thermostat).state, { systemMode });
        });
    } catch (error) {
        const status = StatusResponseError.of(error)?.code;
        if (status === undefined) {
            throw error;
        }
        return status;
    }
    return undefined;
}

async function stateValue(mounted: Mounted, name: string): Promise<unknown> {
    return (await mounted.adapter.getForeignStateAsync(mounted.adapter.idOf(name)))?.val;
}

/** The maintenance cluster wiring of {@link BaseServerNode}, which both node types share, without a node around it. */
class MaintenanceClusters extends BaseServerNode {
    port = 0;

    constructor() {
        super({} as MatterAdapter, 'bridges', 'maintenance-test');
    }

    getDeviceDetails(): StructuredJsonFormData {
        return {};
    }
}

/** Mounts a device with the PowerSource cluster the bridge adds for its BATTERY state. */
async function mountWithBattery(type: Types, specs: StateSet): Promise<{ mounted: Mounted; powerSource: () => any }> {
    const maintenance = new MaintenanceClusters();
    const mounted = await mount(type, specs, (converter, device) =>
        maintenance.registerMaintenanceClusters(converter.matterEndpoints[0], device),
    );
    const [endpoint] = endpointsOf(mounted);
    maintenance.initializeMaintenanceStateHandlers(endpoint, mounted.device);
    return { mounted, powerSource: () => endpoint.state.powerSource };
}

/** A wall clock in 1990, before the Matter epoch; timers keep real time so the node keeps running. */
class ClockBeforeMatterEpoch extends Time {
    readonly #real: Time;

    constructor(real: Time) {
        super();
        this.#real = real;
    }

    override get nowMs(): Timestamp {
        return Timestamp(Date.UTC(1990, 0, 1));
    }

    override getTimer(...args: Parameters<Time['getTimer']>): ReturnType<Time['getTimer']> {
        return this.#real.getTimer(...args);
    }

    override getPeriodicTimer(...args: Parameters<Time['getPeriodicTimer']>): ReturnType<Time['getPeriodicTimer']> {
        return this.#real.getPeriodicTimer(...args);
    }

    override get macrotask(): Promise<void> {
        return this.#real.macrotask;
    }
}

describe('to-matter converters for type-detector v6 device types', function () {
    this.timeout(30000);

    let previousLogLevel: LogLevel;

    before(async () => {
        previousLogLevel = Logger.defaultLogLevel;
        Logger.defaultLogLevel = LogLevel.FATAL;
        environment = await createMatterTestEnvironment('to-matter-test');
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

    describe('FanToMatter', () => {
        it('initializes a fan that only has the detector-required SPEED state', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(FAN_SPEEDS, 3) });
            expect(mounted.converter).to.be.instanceOf(FanToMatter);
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.behaviors.has('onOff'), 'fan without POWER must not gain OnOff').to.equal(false);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Medium);
            expect(endpoint.state.fanControl.fanModeSequence).to.equal(FanControl.FanModeSequence.OffLowMedHighAuto);
        });

        it('narrows fanModeSequence to the steps the device actually offers', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(['HIGH'], 0) });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.fanModeSequence).to.equal(FanControl.FanModeSequence.OffHigh);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.High);
        });

        it('initializes a fully equipped fan and gates the rocking/airflow features on the states', async () => {
            const mounted = await mount(Types.fan, {
                SPEED: enumeration(FAN_SPEEDS, 3),
                POWER: bool(true),
                SPEED_LEVEL: percent(40),
                SWING: enumeration(FAN_SWINGS, 1),
                AIRFLOW_DIRECTION: enumeration(AIRFLOW_DIRECTIONS, 1),
                ON_TIME: num(0),
                ELECTRIC_POWER: num(12, 'W'),
                CURRENT: num(1, 'A'),
                VOLTAGE: num(230, 'V'),
                CONSUMPTION: num(5, 'Wh'),
                FREQUENCY: num(50, 'Hz'),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.behaviors.has('onOff')).to.equal(true);
            expect(endpoint.state.onOff.onOff).to.equal(true);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Medium);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(40);
            expect(endpoint.state.fanControl.rockSetting.rockLeftRight).to.equal(true);
            expect(endpoint.state.fanControl.airflowDirection).to.equal(FanControl.AirflowDirection.Reverse);
        });

        it('reports percentSetting as null while the fan runs in Auto', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(FAN_SPEEDS, 0), POWER: bool(true) });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Auto);
            expect(endpoint.state.fanControl.percentSetting).to.equal(null);
        });

        it('follows an ioBroker power change into fanMode Off', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(FAN_SPEEDS, 3), POWER: bool(true) });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('POWER', false);
            expect(endpoint.state.onOff.onOff).to.equal(false);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Off);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(0);
        });

        it('writes a controller PercentSetting to SPEED_LEVEL and moves FanMode and SPEED to its step', async () => {
            const mounted = await mount(Types.fan, {
                SPEED: enumeration(FAN_SPEEDS, 2),
                POWER: bool(true),
                SPEED_LEVEL: percent(20),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Low);
            expect(await clientFanControlWrite(mounted, { percentSetting: 90 })).to.equal(undefined);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.High);
            expect(endpoint.state.fanControl.percentSetting).to.equal(90);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(90);
            expect(await stateValue(mounted, 'SPEED_LEVEL')).to.equal(90);
            expect(await stateValue(mounted, 'SPEED')).to.equal(FAN_SPEEDS.indexOf('HIGH'));
        });

        it('characterization: writes a controller PercentSetting within the range of the fan mode to SPEED_LEVEL', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(FAN_SPEEDS, 2), SPEED_LEVEL: percent(20) });
            const [endpoint] = endpointsOf(mounted);
            expect(await clientFanControlWrite(mounted, { percentSetting: 25 })).to.equal(undefined);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Low);
            expect(await stateValue(mounted, 'SPEED_LEVEL')).to.equal(25);
        });

        it('switches OnOff off when a controller sets fanMode Off on a fan with a power state', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(FAN_SPEEDS, 3), POWER: bool(true) });
            const [endpoint] = endpointsOf(mounted);
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.Off })).to.equal(undefined);
            expect(await stateValue(mounted, 'POWER')).to.equal(false);
            expect(endpoint.state.onOff.onOff).to.equal(false);
        });

        it('stores a controller FanMode On as High and writes SPEED HIGH', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(FAN_SPEEDS, 2), POWER: bool(true) });
            const [endpoint] = endpointsOf(mounted);
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.On })).to.equal(undefined);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.High);
            expect(endpoint.state.fanControl.percentSetting).to.equal(100);
            expect(await stateValue(mounted, 'SPEED')).to.equal(FAN_SPEEDS.indexOf('HIGH'));
        });

        it('reports a controller Off command of a fan with a power state as fanMode Off', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(FAN_SPEEDS, 3), POWER: bool(true) });
            const [endpoint] = endpointsOf(mounted);
            await remoteWriteContext(mounted.node, true).act(context =>
                endpoint.agentFor(context).get(OnOffServer).off(),
            );
            expect(await stateValue(mounted, 'POWER')).to.equal(false);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Off);
        });

        it('refuses a controller Off for a fan without a power or level state', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(FAN_SPEEDS, 3) });
            const [endpoint] = endpointsOf(mounted);
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.Off })).to.equal(
                Status.InvalidInState,
            );
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Medium);
        });

        it('writes a controller AirflowDirection to AIRFLOW_DIRECTION of a fan and shows SWING changes', async () => {
            const mounted = await mount(Types.fan, {
                SPEED: enumeration(FAN_SPEEDS, 3),
                SWING: enumeration(['HORIZONTAL', 'STATIONARY'], 1),
                AIRFLOW_DIRECTION: enumeration(AIRFLOW_DIRECTIONS, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(
                await clientFanControlWrite(mounted, { airflowDirection: FanControl.AirflowDirection.Reverse }),
            ).to.equal(undefined);
            expect(await stateValue(mounted, 'AIRFLOW_DIRECTION')).to.equal(1);
            expect(endpoint.state.fanControl.rockSetting.rockLeftRight).to.equal(false);
            await mounted.adapter.pushValue('SWING', 0);
            expect(endpoint.state.fanControl.rockSetting.rockLeftRight).to.equal(true);
        });

        it('switches a fan whose SPEED labels are no known speed names through POWER', async () => {
            const mounted = await mount(Types.fan, {
                SPEED: enumeration(['stop', 'slow', 'fast'], 1),
                POWER: bool(true),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.fanModeSequence).to.equal(FanControl.FanModeSequence.OffHigh);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.High);
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.Off })).to.equal(undefined);
            expect(await stateValue(mounted, 'POWER')).to.equal(false);
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.High })).to.equal(undefined);
            expect(await stateValue(mounted, 'POWER')).to.equal(true);
        });

        it('refuses every speed for a fan whose SPEED labels are no known speed names and that has no POWER', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(['stop', 'slow', 'fast'], 1) });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Off);
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.High })).to.equal(
                Status.InvalidInState,
            );
            expect(endpoint.state.fanControl.offAllowed).to.equal(false);
        });

        it('reads SPEED, SWING and AIRFLOW_DIRECTION labels in lower case as the known names', async () => {
            const mounted = await mount(Types.fan, {
                SPEED: enumeration(['auto', 'low', 'high'], 2),
                SWING: enumeration(['horizontal', 'stationary'], 1),
                AIRFLOW_DIRECTION: enumeration(['forward', 'reverse'], 1),
                POWER: bool(true),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.fanModeSequence).to.equal(FanControl.FanModeSequence.OffLowHighAuto);
            expect(endpoint.state.fanControl.airflowDirection).to.equal(FanControl.AirflowDirection.Reverse);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.High);
            expect(endpoint.state.fanControl.rockSupport).to.deep.include({ rockLeftRight: true });
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.Low })).to.equal(undefined);
            expect(await stateValue(mounted, 'SPEED')).to.equal(1);
            expect(
                await clientFanControlWrite(mounted, {
                    rockSetting: { rockLeftRight: true, rockUpDown: false, rockRound: false },
                }),
            ).to.equal(undefined);
            expect(await stateValue(mounted, 'SWING')).to.equal(0);
        });

        it('switches a fan whose SPEED lists no values through POWER and never writes SPEED', async () => {
            const mounted = await mount(Types.fan, { SPEED: num(2), POWER: bool(true) });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.fanModeSequence).to.equal(FanControl.FanModeSequence.OffHigh);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.High);
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.Off })).to.equal(undefined);
            expect(await stateValue(mounted, 'POWER')).to.equal(false);
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.High })).to.equal(undefined);
            expect(await stateValue(mounted, 'POWER')).to.equal(true);
            expect(await stateValue(mounted, 'SPEED')).to.equal(2);
        });

        it('shows a number SWING without listed values as rocking and writes 1 / 0', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(FAN_SPEEDS, 3), SWING: num(1) });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.rockSetting).to.deep.include({ rockLeftRight: true });
            const none = { rockLeftRight: false, rockUpDown: false, rockRound: false };
            expect(await clientFanControlWrite(mounted, { rockSetting: none })).to.equal(undefined);
            expect(await stateValue(mounted, 'SWING')).to.equal(0);
            await mounted.adapter.pushValue('SWING', 1);
            expect(endpoint.state.fanControl.rockSetting).to.deep.include({ rockLeftRight: true });
        });

        it('shows a boolean SWING that is off as not rocking', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(FAN_SPEEDS, 3), SWING: bool(false) });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.rockSetting).to.deep.equal({
                rockLeftRight: false,
                rockUpDown: false,
                rockRound: false,
            });
        });

        it('switches a fan without POWER off and on again while SPEED is AUTO', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(FAN_SPEEDS, 0), SPEED_LEVEL: percent(40) });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Auto);
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.Off })).to.equal(undefined);
            expect(await stateValue(mounted, 'SPEED_LEVEL')).to.equal(0);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Off);
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.Auto })).to.equal(undefined);
            expect(await stateValue(mounted, 'SPEED_LEVEL')).to.equal(40);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Auto);
        });

        it('refuses a step for a fan whose SPEED lists only AUTO, also with SPEED_LEVEL', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(['AUTO'], 0), SPEED_LEVEL: percent(40) });
            const [endpoint] = endpointsOf(mounted);
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.High })).to.equal(
                Status.InvalidInState,
            );
            expect(await clientFanControlWrite(mounted, { percentSetting: 60 })).to.equal(Status.InvalidInState);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Auto);
        });

        it('shows SPEED_LEVEL and AIRFLOW_DIRECTION changes of a fan', async () => {
            const mounted = await mount(Types.fan, {
                SPEED: enumeration(FAN_SPEEDS, 2),
                POWER: bool(true),
                SPEED_LEVEL: percent(20),
                AIRFLOW_DIRECTION: enumeration(AIRFLOW_DIRECTIONS, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('SPEED_LEVEL', 25);
            expect(endpoint.state.fanControl.percentSetting).to.equal(25);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(25);
            await mounted.adapter.pushValue('AIRFLOW_DIRECTION', 1);
            expect(endpoint.state.fanControl.airflowDirection).to.equal(FanControl.AirflowDirection.Reverse);
        });

        it('writes a local FanControl change of a fan not to ioBroker', async () => {
            const mounted = await mount(Types.fan, { SPEED: enumeration(FAN_SPEEDS, 2), POWER: bool(true) });
            const [endpoint] = endpointsOf(mounted);
            await endpoint.setStateOf(IoFanControlServer, { fanMode: FanControl.FanMode.High, percentSetting: 100 });
            expect(await stateValue(mounted, 'SPEED')).to.equal(FAN_SPEEDS.indexOf('LOW'));
        });

        it('refuses a controller RockSetting direction the swing state does not list', async () => {
            const mounted = await mount(Types.fan, {
                SPEED: enumeration(FAN_SPEEDS, 3),
                SWING: enumeration(['HORIZONTAL', 'STATIONARY'], 1),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.rockSupport).to.deep.equal({
                rockLeftRight: true,
                rockUpDown: false,
                rockRound: false,
            });
            expect(await clientFanControlWrite(mounted, { rockSetting: { rockUpDown: true } })).to.equal(
                Status.ConstraintError,
            );
            expect(await clientFanControlWrite(mounted, { rockSetting: { rockLeftRight: true } })).to.equal(undefined);
            expect(await stateValue(mounted, 'SWING')).to.equal(0);
        });
    });

    describe('AirConditionerToMatter', () => {
        it('initializes an air conditioner with swing, whose Rocking feature needs rockSupport from construction', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                SWING: enumeration(FAN_SWINGS, 1),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.rockSupport.rockLeftRight).to.equal(true);
            expect(endpoint.state.fanControl.rockSetting.rockLeftRight).to.equal(true);
        });

        it('gives a swing-only air conditioner no Auto fan mode and only the rock directions it lists', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                SWING: enumeration(['HORIZONTAL', 'STATIONARY'], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.featureMap.auto).to.equal(false);
            expect(endpoint.state.fanControl.fanModeSequence).to.equal(FanControl.FanModeSequence.OffHigh);
            expect(endpoint.state.fanControl.rockSupport).to.deep.equal({
                rockLeftRight: true,
                rockUpDown: false,
                rockRound: false,
            });
        });

        it('writes a controller PercentSetting to the SPEED of an air conditioner', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                POWER: bool(true),
                SPEED: enumeration(FAN_SPEEDS, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Auto);
            expect(await clientFanControlWrite(mounted, { percentSetting: 20 })).to.equal(undefined);
            expect(await stateValue(mounted, 'SPEED')).to.equal(FAN_SPEEDS.indexOf('LOW'));
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.Low);
            expect(endpoint.state.fanControl.percentSetting).to.equal(20);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(33);
        });

        it('reads MODE, SPEED, SWING and AIRFLOW_DIRECTION labels of an air conditioner in lower case', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                MODE: enumeration(['auto', 'cool', 'off'], 1),
                SPEED: enumeration(['auto', 'low', 'high'], 2),
                SWING: enumeration(['vertical', 'stationary'], 0),
                AIRFLOW_DIRECTION: enumeration(['forward', 'reverse'], 1),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.thermostat.systemMode).to.equal(Thermostat.SystemMode.Cool);
            expect(endpoint.state.fanControl.fanModeSequence).to.equal(FanControl.FanModeSequence.OffLowHighAuto);
            expect(endpoint.state.fanControl.rockSetting).to.deep.include({ rockUpDown: true });
            expect(endpoint.state.fanControl.airflowDirection).to.equal(FanControl.AirflowDirection.Reverse);
            await mounted.adapter.pushValue('MODE', 2);
            expect(endpoint.state.onOff.onOff).to.equal(false);
        });

        it('shows a number SWING of an air conditioner without listed values as rocking', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                POWER: bool(true),
                SWING: num(1),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.rockSetting).to.deep.include({ rockLeftRight: true });
        });

        it('reports PercentCurrent 0 while the MODE of an air conditioner without POWER is OFF', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                MODE: enumeration(['AUTO', 'COOL', 'OFF'], 1),
                SPEED: enumeration(FAN_SPEEDS, 1),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(100);
            await mounted.adapter.pushValue('MODE', 2);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(0);
        });

        it('reports PercentCurrent 0 right after a controller switches an air conditioner off by OnOff', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                POWER: bool(true),
                SPEED: enumeration(FAN_SPEEDS, 1),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(100);
            await remoteWriteContext(mounted.node, true).act(context =>
                endpoint.agentFor(context).get(OnOffServer).off(),
            );
            expect(await stateValue(mounted, 'POWER')).to.equal(false);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(0);
            await remoteWriteContext(mounted.node, true).act(context =>
                endpoint.agentFor(context).get(OnOffServer).on(),
            );
            expect(endpoint.state.fanControl.percentCurrent).to.equal(100);
        });

        it('reports PercentCurrent 0 right after a controller sets the SystemMode of an air conditioner to Off', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                MODE: enumeration(['AUTO', 'COOL', 'OFF'], 1),
                SPEED: enumeration(FAN_SPEEDS, 1),
            });
            const [endpoint] = endpointsOf(mounted);
            const thermostat = endpoint.behaviors.supported.thermostat;
            const writeSystemMode = async (systemMode: Thermostat.SystemMode): Promise<void> => {
                await remoteWriteContext(mounted.node).act(context => {
                    Object.assign(endpoint.agentFor(context).get(thermostat).state, { systemMode });
                });
            };
            expect(endpoint.state.fanControl.percentCurrent).to.equal(100);
            await writeSystemMode(Thermostat.SystemMode.Off);
            expect(await stateValue(mounted, 'MODE')).to.equal(2);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(0);
            await writeSystemMode(Thermostat.SystemMode.Cool);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(100);
        });

        it('exposes the fan of an air conditioner that only has SPEED_LEVEL and writes its PercentSetting', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                POWER: bool(true),
                SPEED_LEVEL: percent(20),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.fanModeSequence).to.equal(FanControl.FanModeSequence.OffHigh);
            expect(endpoint.state.fanControl.percentSetting).to.equal(20);
            expect(await clientFanControlWrite(mounted, { percentSetting: 25 })).to.equal(undefined);
            expect(await stateValue(mounted, 'SPEED_LEVEL')).to.equal(25);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(25);
        });

        it('reports PercentCurrent 0 while the MODE of an air conditioner with POWER is OFF', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                POWER: bool(true),
                MODE: enumeration(['AUTO', 'COOL', 'OFF'], 1),
                SPEED: enumeration(FAN_SPEEDS, 1),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(100);
            await mounted.adapter.pushValue('MODE', 2);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(0);
            await mounted.adapter.pushValue('MODE', 1);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(100);
        });

        it('updates the fan when MODE changes to a value Matter has no system mode for', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                POWER: bool(true),
                MODE: enumeration(['COOL', 'OFF', 'VENDOR_SPECIAL'], 1),
                SPEED: enumeration(FAN_SPEEDS, 1),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(0);
            await mounted.adapter.pushValue('MODE', 2);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(100);
        });

        it('shows SPEED_LEVEL and AIRFLOW_DIRECTION changes of an air conditioner', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                POWER: bool(true),
                SPEED_LEVEL: percent(20),
                AIRFLOW_DIRECTION: enumeration(AIRFLOW_DIRECTIONS, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('SPEED_LEVEL', 70);
            expect(endpoint.state.fanControl.percentSetting).to.equal(70);
            await mounted.adapter.pushValue('AIRFLOW_DIRECTION', 1);
            expect(endpoint.state.fanControl.airflowDirection).to.equal(FanControl.AirflowDirection.Reverse);
        });

        it('exposes the fan of an air conditioner that only has AIRFLOW_DIRECTION', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                AIRFLOW_DIRECTION: enumeration(AIRFLOW_DIRECTIONS, 1),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.featureMap.airflowDirection).to.equal(true);
            expect(endpoint.state.fanControl.airflowDirection).to.equal(FanControl.AirflowDirection.Reverse);
        });

        it('exposes and writes the AIRFLOW_DIRECTION of an air conditioner', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                SPEED: enumeration(FAN_SPEEDS, 1),
                AIRFLOW_DIRECTION: enumeration(AIRFLOW_DIRECTIONS, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.fanControl.featureMap.airflowDirection).to.equal(true);
            expect(endpoint.state.fanControl.airflowDirection).to.equal(FanControl.AirflowDirection.Forward);
            expect(
                await clientFanControlWrite(mounted, { airflowDirection: FanControl.AirflowDirection.Reverse }),
            ).to.equal(undefined);
            expect(await stateValue(mounted, 'AIRFLOW_DIRECTION')).to.equal(1);
        });

        it('writes a controller RockSetting to the SWING of an air conditioner and shows SWING changes', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                SPEED: enumeration(FAN_SPEEDS, 1),
                SWING: enumeration(['HORIZONTAL', 'STATIONARY'], 1),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(await clientFanControlWrite(mounted, { rockSetting: { rockLeftRight: true } })).to.equal(undefined);
            expect(await stateValue(mounted, 'SWING')).to.equal(0);
            await mounted.adapter.pushValue('SWING', 1);
            expect(endpoint.state.fanControl.rockSetting.rockLeftRight).to.equal(false);
        });

        it('refuses a controller fan speed for a swing-only air conditioner', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                SWING: enumeration(['HORIZONTAL', 'STATIONARY'], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(await clientFanControlWrite(mounted, { percentSetting: 50 })).to.equal(Status.InvalidInState);
            expect(endpoint.state.fanControl.percentSetting).to.equal(100);
        });

        it('refuses a controller fan Off on an air conditioner and reports PercentCurrent 0 while it is off', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: { type: 'number', val: 24, min: 16, max: 32, unit: '°C' },
                POWER: bool(true),
                SPEED: enumeration(FAN_SPEEDS, 1),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(await clientFanControlWrite(mounted, { fanMode: FanControl.FanMode.Off })).to.equal(
                Status.InvalidInState,
            );
            expect(endpoint.state.fanControl.percentCurrent).to.equal(100);
            await mounted.adapter.pushValue('POWER', false);
            expect(endpoint.state.fanControl.fanMode).to.equal(FanControl.FanMode.High);
            expect(endpoint.state.fanControl.percentCurrent).to.equal(0);
        });
    });

    describe('Thermostat SystemMode', () => {
        const SETPOINT: StateSpec = { type: 'number', val: 21, min: 5, max: 30, unit: '°C' };

        function systemModeOf(mounted: Mounted): Thermostat.SystemMode {
            const [endpoint] = endpointsOf(mounted);
            return endpoint.stateOf(endpoint.behaviors.supported.thermostat).systemMode;
        }

        it('reports the MODE OFF of a thermostat as SystemMode Off, at start and on a change', async () => {
            const mounted = await mount(Types.thermostat, {
                SET: SETPOINT,
                MODE: enumeration(['HEAT', 'COOL', 'OFF'], 2),
            });
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Off);
            await mounted.adapter.pushValue('MODE', 0);
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Heat);
            await mounted.adapter.pushValue('MODE', 2);
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Off);
        });

        it('reports a thermostat with POWER and without MODE as heating again when POWER turns on', async () => {
            const mounted = await mount(Types.thermostat, { SET: SETPOINT, POWER: bool(false) });
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Off);
            await mounted.adapter.pushValue('POWER', true);
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Heat);
            await mounted.adapter.pushValue('POWER', false);
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Off);
        });

        it('refuses a SystemMode the thermostat cannot run with CONSTRAINT_ERROR', async () => {
            const mounted = await mount(Types.thermostat, {
                SET: SETPOINT,
                MODE: enumeration(['HEAT', 'COOL'], 0),
            });
            expect(await clientSystemModeWrite(mounted, Thermostat.SystemMode.Off)).to.equal(Status.ConstraintError);
            expect(await clientSystemModeWrite(mounted, Thermostat.SystemMode.FanOnly)).to.equal(
                Status.ConstraintError,
            );
            expect(await clientSystemModeWrite(mounted, Thermostat.SystemMode.Dry)).to.equal(Status.ConstraintError);
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Heat);
            expect(await stateValue(mounted, 'MODE')).to.equal(0);
        });

        it('takes Off from a thermostat with POWER and FanOnly from one whose MODE lists it', async () => {
            const mounted = await mount(Types.thermostat, {
                SET: SETPOINT,
                POWER: bool(true),
                MODE: enumeration(['HEAT', 'FAN_ONLY'], 0),
            });
            expect(await clientSystemModeWrite(mounted, Thermostat.SystemMode.FanOnly)).to.equal(undefined);
            expect(await stateValue(mounted, 'MODE')).to.equal(1);
            expect(await clientSystemModeWrite(mounted, Thermostat.SystemMode.Off)).to.equal(undefined);
            expect(await stateValue(mounted, 'POWER')).to.equal(false);
        });

        it('reports the MODE ECO of an air conditioner as SystemMode Auto', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_HEATING: SETPOINT,
                SET_COOLING: { ...SETPOINT, val: 24 },
                POWER: bool(true),
                MODE: enumeration(['AUTO', 'COOL', 'HEAT', 'ECO'], 1),
            });
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Cool);
            await mounted.adapter.pushValue('MODE', 3);
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Auto);
        });

        it('refuses Dry from an air conditioner whose MODE does not list it', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: SETPOINT,
                MODE: enumeration(['COOL', 'OFF'], 0),
            });
            expect(await clientSystemModeWrite(mounted, Thermostat.SystemMode.Dry)).to.equal(Status.ConstraintError);
            expect(await clientSystemModeWrite(mounted, Thermostat.SystemMode.Off)).to.equal(undefined);
            expect(await stateValue(mounted, 'MODE')).to.equal(1);
        });

        it('keeps the SystemMode of a thermostat when POWER becomes unknown', async () => {
            const mounted = await mount(Types.thermostat, { SET: SETPOINT, POWER: bool(true) });
            await mounted.adapter.pushValue('POWER', null);
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Heat);
        });

        it('reports an air conditioner with POWER and without MODE as Off while off and cooling again when on', async () => {
            const mounted = await mount(Types.airCondition, { SET_COOLING: SETPOINT, POWER: bool(false) });
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Off);
            await mounted.adapter.pushValue('POWER', true);
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Cool);
            await mounted.adapter.pushValue('POWER', null);
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Cool);
            await mounted.adapter.pushValue('POWER', false);
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Off);
        });

        it('reports the MODE OFF of an air conditioner without POWER as Off also after a change', async () => {
            const mounted = await mount(Types.airCondition, {
                SET_COOLING: SETPOINT,
                MODE: enumeration(['COOL', 'OFF'], 0),
            });
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Cool);
            await mounted.adapter.pushValue('MODE', 1);
            expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Off);
        });

        it('reports the MODE of a thermostat or air conditioner again when POWER turns on', async () => {
            const thermostat = await mount(Types.thermostat, {
                SET: SETPOINT,
                POWER: bool(true),
                MODE: enumeration(['HEAT', 'COOL'], 1),
            });
            const airCondition = await mount(Types.airCondition, {
                SET_HEATING: SETPOINT,
                SET_COOLING: SETPOINT,
                POWER: bool(true),
                MODE: enumeration(['COOL', 'HEAT'], 1),
            });
            expect(systemModeOf(airCondition)).to.equal(Thermostat.SystemMode.Heat);
            for (const mounted of [thermostat, airCondition]) {
                const before = systemModeOf(mounted);
                await mounted.adapter.pushValue('POWER', false);
                expect(systemModeOf(mounted)).to.equal(Thermostat.SystemMode.Off);
                await mounted.adapter.pushValue('POWER', true);
                expect(systemModeOf(mounted)).to.equal(before);
            }
            expect(systemModeOf(thermostat)).to.equal(Thermostat.SystemMode.Cool);
        });

        it('falls back to the mode the device is built for, else to the other one, when POWER turns on', async () => {
            const both = await mount(Types.airCondition, {
                SET_HEATING: SETPOINT,
                SET_COOLING: SETPOINT,
                POWER: bool(false),
            });
            const heatOnly = await mount(Types.airCondition, { SET_HEATING: SETPOINT, POWER: bool(false) });
            await both.adapter.pushValue('POWER', true);
            await heatOnly.adapter.pushValue('POWER', true);
            expect(systemModeOf(both)).to.equal(Thermostat.SystemMode.Cool);
            expect(systemModeOf(heatOnly)).to.equal(Thermostat.SystemMode.Heat);
        });

        it('keeps the SystemMode for a MODE without a Matter mode', async () => {
            const thermostat = await mount(Types.thermostat, {
                SET: SETPOINT,
                MODE: enumeration(['HEAT', 'COOL', 'BOOST'], 1),
            });
            const airCondition = await mount(Types.airCondition, {
                SET_COOLING: SETPOINT,
                MODE: enumeration(['COOL', 'ECO'], 0),
            });
            await thermostat.adapter.pushValue('MODE', 2);
            await airCondition.adapter.pushValue('MODE', 1);
            expect(systemModeOf(thermostat)).to.equal(Thermostat.SystemMode.Cool);
            expect(systemModeOf(airCondition)).to.equal(Thermostat.SystemMode.Cool);
        });

        it('writes Off to MODE of a thermostat without POWER, and only POWER for one whose MODE lacks OFF', async () => {
            const modeOff = await mount(Types.thermostat, { SET: SETPOINT, MODE: enumeration(['HEAT', 'OFF'], 0) });
            const powerOnly = await mount(Types.thermostat, {
                SET: SETPOINT,
                POWER: bool(true),
                MODE: enumeration(['HEAT', 'COOL'], 0),
            });
            expect(await clientSystemModeWrite(modeOff, Thermostat.SystemMode.Off)).to.equal(undefined);
            expect(await stateValue(modeOff, 'MODE')).to.equal(1);
            expect(await clientSystemModeWrite(powerOnly, Thermostat.SystemMode.Off)).to.equal(undefined);
            expect(await stateValue(powerOnly, 'POWER')).to.equal(false);
            expect(await stateValue(powerOnly, 'MODE')).to.equal(0);
        });

        it('crops a shared SET outside the limits also as the cooling setpoint', async () => {
            const mounted = await mount(Types.thermostat, { SET: SETPOINT, MODE: enumeration(['HEAT', 'COOL'], 1) });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('SET', 35);
            expect(endpoint.stateOf(endpoint.behaviors.supported.thermostat).occupiedCoolingSetpoint).to.equal(3000);
        });

        it('crops a SET outside the setpoint limits and keeps the setpoint when SET holds no number', async () => {
            const mounted = await mount(Types.thermostat, { SET: SETPOINT });
            const [endpoint] = endpointsOf(mounted);
            const setpoint = (): number =>
                endpoint.stateOf(endpoint.behaviors.supported.thermostat).occupiedHeatingSetpoint;
            expect(setpoint()).to.equal(2100);
            await mounted.adapter.pushValue('SET', 35);
            expect(setpoint()).to.equal(3000);
            await mounted.adapter.pushValue('SET', null);
            expect(setpoint()).to.equal(3000);
        });

        it('crops a SET_COOLING outside the limits and keeps the setpoint when it holds no number', async () => {
            const mounted = await mount(Types.airCondition, { SET_COOLING: SETPOINT, POWER: bool(true) });
            const [endpoint] = endpointsOf(mounted);
            const setpoint = (): number =>
                endpoint.stateOf(endpoint.behaviors.supported.thermostat).occupiedCoolingSetpoint;
            await mounted.adapter.pushValue('SET_COOLING', 2);
            expect(setpoint()).to.equal(500);
            await mounted.adapter.pushValue('SET_COOLING', 24);
            await mounted.adapter.pushValue('SET_COOLING', null);
            expect(setpoint()).to.equal(2400);
        });
    });

    describe('BlindsToMatter', () => {
        const { Feature, MovementStatus } = WindowCovering;
        const LiftCovering = EventedWindowCoveringServer.with(Feature.Lift, Feature.PositionAwareLift);
        const ButtonCovering = EventedWindowCoveringServer.with(Feature.Lift, Feature.Tilt, Feature.PositionAwareTilt);
        const NOT_MOVING = { global: MovementStatus.Stopped, lift: MovementStatus.Stopped };

        /** Sends a command as a remote client and waits until the converter handled it. */
        async function command(
            mounted: Mounted,
            send: (agent: ReturnType<Endpoint['agentFor']>) => unknown,
        ): Promise<void> {
            const [endpoint] = endpointsOf(mounted);
            await remoteWriteContext(mounted.node, true).act(context => send(endpoint.agentFor(context)));
            await settle();
        }

        async function goToLift(mounted: Mounted, liftPercent100thsValue: number): Promise<void> {
            await command(mounted, agent => agent.get(LiftCovering).goToLiftPercentage({ liftPercent100thsValue }));
        }

        it('reports a lift movement until ACTUAL reaches the target', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30), ACTUAL: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            await goToLift(mounted, 2500);
            expect(await stateValue(mounted, 'SET')).to.equal(75);
            expect(endpoint.state.windowCovering.currentPositionLiftPercent100ths).to.equal(7000);
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Opening);

            await mounted.adapter.pushValue('SET', 75);
            expect(endpoint.state.windowCovering.currentPositionLiftPercent100ths).to.equal(7000);
            await mounted.adapter.pushValue('ACTUAL', 50);
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Opening);
            await mounted.adapter.pushValue('ACTUAL', 75);
            expect(endpoint.state.windowCovering.currentPositionLiftPercent100ths).to.equal(2500);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('starts as not moving when SET and ACTUAL differ', async () => {
            const mounted = await mount(Types.blind, { SET: percent(74), ACTUAL: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.windowCovering.currentPositionLiftPercent100ths).to.equal(7000);
            expect(endpoint.state.windowCovering.targetPositionLiftPercent100ths).to.equal(7000);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('ends a movement when ACTUAL stops within 1 % of the target, also without a SET ack', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30), ACTUAL: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            await goToLift(mounted, 2550);
            expect(await stateValue(mounted, 'SET')).to.equal(74);
            await mounted.adapter.pushValue('ACTUAL', 74);
            expect(endpoint.state.windowCovering.targetPositionLiftPercent100ths).to.equal(2600);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('ends a movement whose ACTUAL stops changing before the target', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30), ACTUAL: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            await goToLift(mounted, 0);
            await mounted.adapter.pushValue('ACTUAL', 96);
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Opening);
            await mounted.adapter.fireAllTimers();
            expect(endpoint.state.windowCovering.targetPositionLiftPercent100ths).to.equal(400);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('reports no movement for UpOrOpen of a blind that is already open', async () => {
            const mounted = await mount(Types.blind, { SET: percent(100), ACTUAL: percent(100) });
            const [endpoint] = endpointsOf(mounted);
            await command(mounted, agent => agent.get(LiftCovering).upOrOpen());
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('follows a blind moved by hand without reporting a movement', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30), ACTUAL: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('ACTUAL', 60);
            expect(endpoint.state.windowCovering.currentPositionLiftPercent100ths).to.equal(4000);
            expect(endpoint.state.windowCovering.targetPositionLiftPercent100ths).to.equal(4000);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('ends a tilt movement when TILT_ACTUAL reaches the target', async () => {
            const mounted = await mount(Types.blindButtons, {
                OPEN: bool(false),
                CLOSE: bool(false),
                TILT_SET: percent(30),
                TILT_ACTUAL: percent(30),
            });
            const [endpoint] = endpointsOf(mounted);
            await command(mounted, agent =>
                agent.get(ButtonCovering).goToTiltPercentage({ tiltPercent100thsValue: 2500 }),
            );
            expect(await stateValue(mounted, 'TILT_SET')).to.equal(75);
            expect(endpoint.state.windowCovering.operationalStatus.tilt).to.equal(MovementStatus.Opening);
            await mounted.adapter.pushValue('TILT_ACTUAL', 75);
            expect(endpoint.state.windowCovering.operationalStatus.tilt).to.equal(MovementStatus.Stopped);
        });

        it('reports the movement of a button blind from DIRECTION_ENUM', async () => {
            const mounted = await mount(Types.blindButtons, {
                OPEN: bool(false),
                CLOSE: bool(false),
                STOP: bool(false),
                TILT_SET: percent(30),
                DIRECTION_ENUM: enumeration(['None', 'Up/Open', 'Down/Close', 'Unknown'], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            await command(mounted, agent => agent.get(ButtonCovering).downOrClose());
            expect(await stateValue(mounted, 'CLOSE')).to.equal(true);
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Closing);
            await mounted.adapter.pushValue('DIRECTION_ENUM', 2);
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Closing);
            await mounted.adapter.pushValue('DIRECTION_ENUM', 0);
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Stopped);
        });

        it('keeps a blind moving while WORKING is true and ends the movement when it goes false', async () => {
            const mounted = await mount(Types.blind, {
                SET: percent(30),
                ACTUAL: percent(30),
                WORKING: bool(false),
            });
            const [endpoint] = endpointsOf(mounted);
            await goToLift(mounted, 0);
            await mounted.adapter.pushValue('WORKING', true);
            await mounted.adapter.pushValue('ACTUAL', 90);
            await mounted.adapter.fireAllTimers();
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Opening);
            await mounted.adapter.pushValue('WORKING', false);
            expect(endpoint.state.windowCovering.targetPositionLiftPercent100ths).to.equal(1000);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('takes each DIRECTION_ENUM report with its own value while a SET write is pending', async () => {
            const mounted = await mount(Types.blind, {
                SET: percent(30),
                ACTUAL: percent(30),
                DIRECTION_ENUM: enumeration(['None', 'Up/Open', 'Down/Close', 'Unknown'], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            let release = (): void => {};
            mounted.adapter.heldWrites = new Promise(resolve => (release = resolve));
            await goToLift(mounted, 2500);
            const reports = [
                mounted.adapter.pushValue('DIRECTION_ENUM', 1),
                mounted.adapter.pushValue('DIRECTION_ENUM', 0),
            ];
            release();
            await Promise.all(reports);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('shows an unknown SET of a blind without ACTUAL as an unknown position', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('SET', null);
            expect(endpoint.state.windowCovering.currentPositionLiftPercent100ths).to.equal(null);
            expect(endpoint.state.windowCovering.targetPositionLiftPercent100ths).to.equal(null);
            await mounted.adapter.pushValue('SET', 30);
            expect(endpoint.state.windowCovering.currentPositionLiftPercent100ths).to.equal(7000);
        });

        it('reports no movement when the SET write fails', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            mounted.adapter.failWrites = true;
            await goToLift(mounted, 2500);
            expect(endpoint.state.windowCovering.currentPositionLiftPercent100ths).to.equal(7000);
            expect(endpoint.state.windowCovering.targetPositionLiftPercent100ths).to.equal(7000);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('reports the movement of a blind with SET and ACTUAL from DIRECTION_ENUM', async () => {
            const mounted = await mount(Types.blind, {
                SET: percent(30),
                ACTUAL: percent(30),
                DIRECTION_ENUM: enumeration(['none', 'up/open', 'down/close', 'unknown'], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            await goToLift(mounted, 2500);
            await mounted.adapter.pushValue('DIRECTION_ENUM', 1);
            await mounted.adapter.pushValue('ACTUAL', 74);
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Opening);
            await mounted.adapter.pushValue('DIRECTION_ENUM', 0);
            expect(endpoint.state.windowCovering.targetPositionLiftPercent100ths).to.equal(2600);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('keeps reporting a movement while DIRECTION_ENUM does, also when ACTUAL is at the target', async () => {
            const mounted = await mount(Types.blind, {
                SET: percent(30),
                ACTUAL: percent(30),
                DIRECTION_ENUM: enumeration(['None', 'Up/Open', 'Down/Close', 'Unknown'], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            await goToLift(mounted, 2500);
            await mounted.adapter.pushValue('DIRECTION_ENUM', 1);
            await mounted.adapter.pushValue('ACTUAL', 75);
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Opening);
        });

        it('reads DIRECTION_ENUM labels such as UP and DOWN', async () => {
            const mounted = await mount(Types.blindButtons, {
                OPEN: bool(false),
                CLOSE: bool(false),
                TILT_SET: percent(30),
                DIRECTION_ENUM: enumeration(['STOP', 'UP', 'DOWN'], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('DIRECTION_ENUM', 2);
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Closing);
        });

        it('reports no movement for a repeated SET after a start with SET and ACTUAL apart', async () => {
            const mounted = await mount(Types.blind, { SET: percent(74), ACTUAL: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('SET', 74);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('ends the movement of every axis on StopMotion, also when one stop write fails', async () => {
            const mounted = await mount(Types.blindButtons, {
                OPEN: bool(false),
                CLOSE: bool(false),
                STOP: bool(false),
                TILT_SET: percent(30),
                TILT_ACTUAL: percent(30),
            });
            const [endpoint] = endpointsOf(mounted);
            await command(mounted, agent =>
                agent.get(ButtonCovering).goToTiltPercentage({ tiltPercent100thsValue: 2500 }),
            );
            expect(endpoint.state.windowCovering.operationalStatus.tilt).to.equal(MovementStatus.Opening);
            mounted.adapter.failWrites = true;
            await command(mounted, agent => agent.get(ButtonCovering).stopMotion());
            expect(endpoint.state.windowCovering.operationalStatus.tilt).to.equal(MovementStatus.Stopped);
            expect(endpoint.state.windowCovering.targetPositionTiltPercent100ths).to.equal(7000);
        });

        it('lets no replaced watchdog end a movement that a queued position change restarted', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30), ACTUAL: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            await goToLift(mounted, 0);
            const position = mounted.adapter.pushValue('ACTUAL', 50);
            await mounted.adapter.fireAllTimers();
            await position;
            await settle();
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Opening);
        });

        it('leaves OperationalStatus to the converter when the target changes otherwise', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30), ACTUAL: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            await endpoint.setStateOf(LiftCovering, { targetPositionLiftPercent100ths: 2000 });
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('reads DIRECTION_ENUM without listed values by its number', async () => {
            const mounted = await mount(Types.blindButtons, {
                OPEN: bool(false),
                CLOSE: bool(false),
                TILT_SET: percent(30),
                DIRECTION_ENUM: num(0),
            });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('DIRECTION_ENUM', 2);
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Closing);
        });

        it('reports no movement for a repeated SET or the ack of its own SET write', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30), ACTUAL: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('ACTUAL', 60);
            await mounted.adapter.pushValue('SET', 30);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
            await goToLift(mounted, 2550);
            await mounted.adapter.pushValue('ACTUAL', 75);
            expect(endpoint.state.windowCovering.targetPositionLiftPercent100ths).to.equal(2500);
            await mounted.adapter.pushValue('SET', 74);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('reports no movement for UpOrOpen of an open blind without ACTUAL', async () => {
            const mounted = await mount(Types.blind, { SET: percent(100) });
            const [endpoint] = endpointsOf(mounted);
            await command(mounted, agent => agent.get(LiftCovering).upOrOpen());
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('keeps CurrentPositionLiftPercentage in step with the position', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30), ACTUAL: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.windowCovering.currentPositionLiftPercentage).to.equal(70);
            await mounted.adapter.pushValue('ACTUAL', 55);
            expect(endpoint.state.windowCovering.currentPositionLiftPercentage).to.equal(45);
        });

        it('presses CLOSE for UpOrOpen when a client set the motor reversed', async () => {
            const mounted = await mount(Types.blindButtons, {
                OPEN: bool(false),
                CLOSE: bool(false),
                TILT_SET: percent(30),
            });
            const [endpoint] = endpointsOf(mounted);
            await remoteWriteContext(mounted.node).act(context => {
                endpoint.agentFor(context).get(ButtonCovering).state.mode = { motorDirectionReversed: true };
            });
            await command(mounted, agent => agent.get(ButtonCovering).upOrOpen());
            expect(await stateValue(mounted, 'CLOSE')).to.equal(true);
            expect(await stateValue(mounted, 'OPEN')).to.equal(false);
        });

        it('takes SET as the position of a blind without ACTUAL, also without a SET ack', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            await goToLift(mounted, 2500);
            expect(endpoint.state.windowCovering.currentPositionLiftPercent100ths).to.equal(2500);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('writes the ACTUAL level to SET on StopMotion of a blind without STOP', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30), ACTUAL: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            await goToLift(mounted, 2500);
            await mounted.adapter.pushValue('ACTUAL', 50);
            await command(mounted, agent => agent.get(LiftCovering).stopMotion());
            expect(await stateValue(mounted, 'SET')).to.equal(50);
            expect(endpoint.state.windowCovering.targetPositionLiftPercent100ths).to.equal(5000);
        });

        it('reads a null ACTUAL as unknown and leaves SET alone on StopMotion', async () => {
            const mounted = await mount(Types.blind, { SET: percent(30), ACTUAL: percent(30) });
            const [endpoint] = endpointsOf(mounted);
            await goToLift(mounted, 2500);
            await mounted.adapter.pushValue('ACTUAL', null);
            if (!(mounted.device instanceof Blind)) {
                throw new Error('a blind is expected');
            }
            expect(mounted.device.getLevelActual()).to.equal(null);
            await command(mounted, agent => agent.get(LiftCovering).stopMotion());
            expect(await stateValue(mounted, 'SET')).to.equal(75);
            expect(endpoint.state.windowCovering.currentPositionLiftPercent100ths).to.equal(null);
            expect(endpoint.state.windowCovering.operationalStatus).to.include(NOT_MOVING);
        });

        it('presses OPEN for a lift without level and reports no movement it cannot follow', async () => {
            const mounted = await mount(Types.blindButtons, {
                OPEN: bool(false),
                CLOSE: bool(false),
                STOP: bool(false),
                TILT_SET: percent(30),
            });
            const [endpoint] = endpointsOf(mounted);
            await command(mounted, agent => agent.get(ButtonCovering).upOrOpen());
            expect(await stateValue(mounted, 'OPEN')).to.equal(true);
            expect(endpoint.state.windowCovering.operationalStatus.lift).to.equal(MovementStatus.Stopped);
        });

        it('presses only the lift STOP on StopMotion when the tilt has no stop button', async () => {
            const mounted = await mount(Types.blindButtons, {
                OPEN: bool(false),
                CLOSE: bool(false),
                STOP: bool(false),
                TILT_SET: percent(30),
            });
            const [endpoint] = endpointsOf(mounted);
            await command(mounted, agent => agent.get(ButtonCovering).stopMotion());
            expect(await stateValue(mounted, 'STOP')).to.equal(true);
            expect(await stateValue(mounted, 'TILT_SET')).to.equal(30);
        });
    });

    describe('AirPurifierToMatter', () => {
        it('initializes an air purifier that only has the detector-required SPEED state', async () => {
            const mounted = await mount(Types.airPurifier, { SPEED: enumeration(FAN_SPEEDS, 1) });
            expect(mounted.converter).to.be.instanceOf(AirPurifierToMatter);
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.behaviors.has('hepaFilterMonitoring')).to.equal(false);
            expect(endpoint.behaviors.has('activatedCarbonFilterMonitoring')).to.equal(false);
        });

        it('initializes a carbon-filter-only air purifier', async () => {
            const mounted = await mount(Types.airPurifier, {
                SPEED: enumeration(FAN_SPEEDS, 1),
                FILTER_CONDITION_CARBON: percent(42),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.behaviors.has('hepaFilterMonitoring')).to.equal(false);
            expect(endpoint.state.activatedCarbonFilterMonitoring.condition).to.equal(42);
            expect(endpoint.state.activatedCarbonFilterMonitoring.degradationDirection).to.equal(
                ResourceMonitoring.DegradationDirection.Down,
            );
        });

        it('initializes a change-indication-only air purifier without a condition attribute', async () => {
            const mounted = await mount(Types.airPurifier, {
                SPEED: enumeration(FAN_SPEEDS, 1),
                FILTER_CHANGE: bool(true),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.hepaFilterMonitoring.changeIndication).to.equal(
                ResourceMonitoring.ChangeIndication.Warning,
            );
            // Without a FILTER_CONDITION state the Condition feature stays off, so the attribute must not appear
            expect(endpoint.state.hepaFilterMonitoring.condition).to.equal(undefined);
        });

        it('initializes a fully equipped air purifier and follows filter changes', async () => {
            const mounted = await mount(Types.airPurifier, {
                SPEED: enumeration(FAN_SPEEDS, 1),
                POWER: bool(true),
                SPEED_LEVEL: percent(80),
                FILTER_CONDITION: percent(70),
                FILTER_CONDITION_CARBON: percent(60),
                FILTER_CHANGE: bool(false),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.hepaFilterMonitoring.condition).to.equal(70);
            expect(endpoint.state.hepaFilterMonitoring.changeIndication).to.equal(
                ResourceMonitoring.ChangeIndication.Ok,
            );
            expect(endpoint.state.activatedCarbonFilterMonitoring.condition).to.equal(60);

            await mounted.adapter.pushValue('FILTER_CHANGE', true);
            expect(endpoint.state.hepaFilterMonitoring.changeIndication).to.equal(
                ResourceMonitoring.ChangeIndication.Warning,
            );
            expect(endpoint.state.activatedCarbonFilterMonitoring.changeIndication).to.equal(
                ResourceMonitoring.ChangeIndication.Warning,
            );
        });
    });

    describe('AirQualityToMatter', () => {
        it('initializes an air quality sensor that only has the detector-required AQI state', async () => {
            const mounted = await mount(Types.airQuality, { AQI: enumeration(AQI_LEVELS, 4) });
            expect(mounted.converter).to.be.instanceOf(AirQualityToMatter);
            expect(mounted.converter.matterEndpoints).to.have.length(1);
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.airQuality.airQuality).to.equal(4);
            expect(endpoint.behaviors.has('carbonDioxideConcentrationMeasurement')).to.equal(false);
            expect(endpoint.behaviors.has('temperatureMeasurement')).to.equal(false);
        });

        it('initializes a sensor with a single pollutant concentration', async () => {
            const mounted = await mount(Types.airQuality, {
                AQI: enumeration(AQI_LEVELS, 1),
                CO: num(7, 'ppm'),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.behaviors.has('carbonMonoxideConcentrationMeasurement')).to.equal(true);
            expect(endpoint.behaviors.has('carbonDioxideConcentrationMeasurement')).to.equal(false);
            expect(endpoint.state.carbonMonoxideConcentrationMeasurement.measuredValue).to.equal(7);
            expect(endpoint.state.carbonMonoxideConcentrationMeasurement.levelValue).to.equal(
                ConcentrationMeasurement.LevelValue.Unknown,
            );
        });

        it('initializes a sensor that only reports a pollutant level, without a concentration', async () => {
            const mounted = await mount(Types.airQuality, {
                AQI: enumeration(AQI_LEVELS, 1),
                PM25_LEVEL: enumeration(POLLUTANT_LEVELS, 3),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.behaviors.has('pm25ConcentrationMeasurement')).to.equal(true);
            expect(endpoint.state.pm25ConcentrationMeasurement.measuredValue).to.equal(null);
            expect(endpoint.state.pm25ConcentrationMeasurement.levelValue).to.equal(
                ConcentrationMeasurement.LevelValue.High,
            );
        });

        it('initializes a fully equipped air quality sensor with all three endpoints', async () => {
            const mounted = await mount(Types.airQuality, {
                AQI: enumeration(AQI_LEVELS, 2),
                POWER: bool(true),
                PRESSURE: num(1013, 'mbar'),
                ACTUAL: num(21.5, '°C'),
                HUMIDITY: percent(55.5),
                CO2: num(800, 'ppm'),
                CO2_LEVEL: enumeration(POLLUTANT_LEVELS, 1),
                TVOC: num(120, 'ppb'),
                TVOC_LEVEL: enumeration(POLLUTANT_LEVELS, 2),
                PM1: num(3, 'µg/m³'),
                PM25: num(9, 'µg/m³'),
                PM10: num(14, 'µg/m³'),
                CO: num(2, 'ppm'),
                NO2: num(18, 'ppb'),
                O3: num(25, 'ppb'),
                CH2O: num(6, 'µg/m³'),
                RN: num(40, 'Bq/m³'),
                SO2: num(11, 'µg/m³'),
            });
            expect(mounted.converter.matterEndpoints).to.have.length(3);
            const [airQuality, pressure, power] = endpointsOf(mounted);
            expect(airQuality.state.temperatureMeasurement.measuredValue).to.equal(2150);
            expect(airQuality.state.relativeHumidityMeasurement.measuredValue).to.equal(5550);
            expect(airQuality.state.carbonDioxideConcentrationMeasurement.measuredValue).to.equal(800);
            expect(airQuality.state.carbonDioxideConcentrationMeasurement.levelValue).to.equal(
                ConcentrationMeasurement.LevelValue.Low,
            );
            expect(pressure.state.pressureMeasurement.measuredValue).to.equal(1013);
            expect(power.state.onOff.onOff).to.equal(true);
        });

        // Characterization test: the detector declares no unit in this mock harness, so this passes the same way
        // with or without a declared canonical unit. It documents the no-regression case, not the fix itself.
        it('leaves a pollutant unchanged when the ioBroker object already uses the canonical unit', async () => {
            const mounted = await mount(Types.airQuality, {
                AQI: enumeration(AQI_LEVELS, 1),
                CO2: num(800, 'ppm'),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.carbonDioxideConcentrationMeasurement.measuredValue).to.equal(800);
        });

        it('scales a pollutant reported in mg/m³ into the µg/m³ its cluster expects', async () => {
            const mounted = await mount(Types.airQuality, {
                AQI: enumeration(AQI_LEVELS, 1),
                CH2O: num(0.006, 'mg/m³'),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.formaldehydeConcentrationMeasurement.measuredValue).to.equal(6);
        });

        it('scales a pollutant reported in ppb into the ppm its cluster expects', async () => {
            const mounted = await mount(Types.airQuality, {
                AQI: enumeration(AQI_LEVELS, 1),
                CO: num(2000, 'ppb'),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.carbonMonoxideConcentrationMeasurement.measuredValue).to.equal(2);
        });

        it('accepts the ASCII spelling of a mass unit alongside the superscript one', async () => {
            const mounted = await mount(Types.airQuality, {
                AQI: enumeration(AQI_LEVELS, 1),
                CH2O: num(0.006, 'mg/m3'),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.formaldehydeConcentrationMeasurement.measuredValue).to.equal(6);
        });

        it('keeps scaling a non-canonical pollutant on every update, not only at mount', async () => {
            const mounted = await mount(Types.airQuality, {
                AQI: enumeration(AQI_LEVELS, 1),
                CH2O: num(0.006, 'mg/m³'),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.formaldehydeConcentrationMeasurement.measuredValue).to.equal(6);

            await mounted.adapter.pushValue('CH2O', 0.012);
            expect(endpoint.state.formaldehydeConcentrationMeasurement.measuredValue).to.equal(12);
        });

        it('scales temperature and humidity updates and passes pressure through unchanged', async () => {
            const mounted = await mount(Types.airQuality, {
                AQI: enumeration(AQI_LEVELS, 1),
                ACTUAL: num(0, '°C'),
                HUMIDITY: percent(0),
                PRESSURE: num(0, 'mbar'),
            });
            const [airQuality, pressure] = endpointsOf(mounted);
            await mounted.adapter.pushValue('ACTUAL', -12.34);
            await mounted.adapter.pushValue('HUMIDITY', 43.21);
            await mounted.adapter.pushValue('PRESSURE', 987.6);
            expect(airQuality.state.temperatureMeasurement.measuredValue).to.equal(-1234);
            expect(airQuality.state.relativeHumidityMeasurement.measuredValue).to.equal(4321);
            expect(pressure.state.pressureMeasurement.measuredValue).to.equal(988);
        });

        it('scales an air-quality pressure reading reported in kPa into the mbar its cluster expects', async () => {
            const mounted = await mount(Types.airQuality, {
                AQI: enumeration(AQI_LEVELS, 1),
                PRESSURE: num(101.3, 'kPa'),
            });
            const [, pressure] = endpointsOf(mounted);
            expect(pressure.state.pressureMeasurement.measuredValue).to.equal(1013);
        });
    });

    describe('MotionToMatter', () => {
        for (const type of [Types.motion, Types.presence]) {
            it(`exposes a ${type} sensor with brightness as occupancy and light sensor`, async () => {
                const mounted = await mount(type, { ACTUAL: bool(true), SECOND: num(100, 'lux') });
                expect(mounted.converter).to.be.instanceOf(MotionToMatter);
                const [occupancy, light] = endpointsOf(mounted);
                expect(occupancy.state.occupancySensing.occupancy.occupied).to.equal(true);
                // 10000 x log10(lux) + 1
                expect(light.state.illuminanceMeasurement.measuredValue).to.equal(20001);

                await mounted.adapter.pushValue('ACTUAL', false);
                expect(occupancy.state.occupancySensing.occupancy.occupied).to.equal(false);
            });
        }
    });

    describe('ContactToMatter', () => {
        it('maps the ioBroker contact state without inverting it', async () => {
            const mounted = await mount(Types.contact, { ACTUAL: bool(true) });
            expect(mounted.converter).to.be.instanceOf(ContactToMatter);
            const [endpoint] = endpointsOf(mounted);
            // ioBroker sensor.contact and Matter BooleanState agree: true = closed
            expect(endpoint.state.booleanState.stateValue).to.equal(true);

            await mounted.adapter.pushValue('ACTUAL', false);
            expect(endpoint.state.booleanState.stateValue).to.equal(false);
        });

        it('differs from the Window converter, which does invert', async () => {
            const contact = await mount(Types.contact, { ACTUAL: bool(true) });
            const window = await mount(Types.window, { ACTUAL: bool(true) });
            expect(endpointsOf(contact)[0].state.booleanState.stateValue).to.equal(true);
            expect(endpointsOf(window)[0].state.booleanState.stateValue).to.equal(false);
        });
    });

    describe('FlowToMatter', () => {
        it('converts m³/h to the Matter 10 x m³/h measured value', async () => {
            const mounted = await mount(Types.flow, { FLOW: num(12.5, 'm³/h') });
            expect(mounted.converter).to.be.instanceOf(FlowToMatter);
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.flowMeasurement.measuredValue).to.equal(125);

            await mounted.adapter.pushValue('FLOW', 3.26);
            expect(endpoint.state.flowMeasurement.measuredValue).to.equal(33);
        });

        it('clamps out-of-range flow into the nullable uint16 range', async () => {
            const mounted = await mount(Types.flow, { FLOW: num(0, 'm³/h') });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('FLOW', 1_000_000);
            expect(endpoint.state.flowMeasurement.measuredValue).to.equal(0xfffe);
            await mounted.adapter.pushValue('FLOW', -5);
            expect(endpoint.state.flowMeasurement.measuredValue).to.equal(0);
        });

        it('scales an object reporting l/min into the m³/h its cluster expects', async () => {
            const mounted = await mount(Types.flow, { FLOW: num(20, 'l/min') });
            const [endpoint] = endpointsOf(mounted);
            // 20 l/min = 1.2 m³/h -> Matter MeasuredValue = 10 x 1.2 = 12
            expect(endpoint.state.flowMeasurement.measuredValue).to.equal(12);

            await mounted.adapter.pushValue('FLOW', 50);
            // 50 l/min = 3.0 m³/h -> Matter MeasuredValue = 30
            expect(endpoint.state.flowMeasurement.measuredValue).to.equal(30);
        });
    });

    describe('PressureToMatter', () => {
        it('passes mbar through unchanged because 10 x kPa and mbar cancel out', async () => {
            const mounted = await mount(Types.pressure, { PRESSURE: num(1013.25, 'mbar') });
            expect(mounted.converter).to.be.instanceOf(PressureToMatter);
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.pressureMeasurement.measuredValue).to.equal(1013);

            await mounted.adapter.pushValue('PRESSURE', 950.4);
            expect(endpoint.state.pressureMeasurement.measuredValue).to.equal(950);
        });

        it('clamps to -32767, the most negative value a nullable int16 can encode', async () => {
            const mounted = await mount(Types.pressure, { PRESSURE: num(0, 'mbar') });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('PRESSURE', -40_000);
            expect(endpoint.state.pressureMeasurement.measuredValue).to.equal(-32767);
        });

        it('scales an object reporting kPa into the mbar its cluster expects', async () => {
            const mounted = await mount(Types.pressure, { PRESSURE: num(101.3, 'kPa') });
            const [endpoint] = endpointsOf(mounted);
            // 101.3 kPa = 1013 mbar, and 10 x kPa / mbar cancel out, so MeasuredValue equals the mbar value
            expect(endpoint.state.pressureMeasurement.measuredValue).to.equal(1013);

            await mounted.adapter.pushValue('PRESSURE', 98.7);
            expect(endpoint.state.pressureMeasurement.measuredValue).to.equal(987);
        });
    });

    describe('electrical power measurement', () => {
        function measurementTypesOf(endpoint: any): MeasurementType[] {
            const state = endpoint.state.electricalPowerMeasurement;
            expect(state.numberOfMeasurementTypes).to.equal(state.accuracy.length);
            return state.accuracy.map((accuracy: { measurementType: MeasurementType }) => accuracy.measurementType);
        }

        const withoutPower: [string, StateSpec, MeasurementType][] = [
            ['current', num(1, 'A'), MeasurementType.ActiveCurrent],
            ['voltage', num(230, 'V'), MeasurementType.Voltage],
            ['frequency', num(50, 'Hz'), MeasurementType.Frequency],
        ];
        for (const [name, spec, measurementType] of withoutPower) {
            it(`lists ActivePower in Accuracy for a device that measures ${name} but not power`, async () => {
                const mounted = await mount(Types.pump, { POWER: bool(true), [name.toUpperCase()]: spec });
                const [endpoint] = endpointsOf(mounted);
                const state = endpoint.state.electricalPowerMeasurement;
                expect(measurementTypesOf(endpoint)).to.deep.equal([MeasurementType.ActivePower, measurementType]);
                expect(state.accuracy[0].measured).to.equal(false);
                expect(state.activePower).to.equal(null);
                expect(state.attributeList).to.include(ElectricalPowerMeasurement.Cluster.attributes.activePower.id);
            });
        }

        it('keeps ActivePower null and adds no other attribute while a current-only device reports', async () => {
            const mounted = await mount(Types.pump, { POWER: bool(true), CURRENT: num(1, 'A') });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('CURRENT', 2.5);
            const state = endpoint.state.electricalPowerMeasurement;
            expect(state.activeCurrent).to.equal(2500);
            expect(state.activePower).to.equal(null);
            expect(state.attributeList).to.not.include(ElectricalPowerMeasurement.Cluster.attributes.voltage.id);
        });

        it('lists ActivePower once, as measured, ahead of the other types of a device that measures power', async () => {
            const mounted = await mount(Types.pump, {
                POWER: bool(true),
                ELECTRIC_POWER: num(30, 'W'),
                CURRENT: num(1, 'A'),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(measurementTypesOf(endpoint)).to.deep.equal([
                MeasurementType.ActivePower,
                MeasurementType.ActiveCurrent,
            ]);
            expect(endpoint.state.electricalPowerMeasurement.accuracy[0].measured).to.equal(true);
            expect(endpoint.state.electricalPowerMeasurement.activePower).to.equal(30000);
        });

        it('lists only ActivePower for a device that measures power and nothing else', async () => {
            const mounted = await mount(Types.pump, { POWER: bool(true), ELECTRIC_POWER: num(30, 'W') });
            const [endpoint] = endpointsOf(mounted);
            expect(measurementTypesOf(endpoint)).to.deep.equal([MeasurementType.ActivePower]);
        });

        it('adds no power measurement cluster to a device without electricity states', async () => {
            const mounted = await mount(Types.pump, { POWER: bool(true) });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.behaviors.has('electricalPowerMeasurement')).to.equal(false);
        });
    });

    describe('PumpToMatter', () => {
        it('initializes a pump that only has the detector-required POWER state', async () => {
            const mounted = await mount(Types.pump, { POWER: bool(true) });
            expect(mounted.converter).to.be.instanceOf(PumpToMatter);
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.behaviors.has('levelControl')).to.equal(false);
            expect(endpoint.behaviors.has('temperatureMeasurement')).to.equal(false);
            expect(endpoint.behaviors.has('pressureMeasurement')).to.equal(false);
            expect(endpoint.behaviors.has('flowMeasurement')).to.equal(false);
            expect(endpoint.state.onOff.onOff).to.equal(true);
            expect(endpoint.state.pumpConfigurationAndControl.pumpStatus.running).to.equal(true);
        });

        it('initializes a fully equipped pump and converts every measurement', async () => {
            const mounted = await mount(Types.pump, {
                POWER: bool(true),
                LEVEL: percent(50),
                TEMPERATURE: num(21.5, '°C'),
                PRESSURE: num(1013, 'mbar'),
                FLOW: num(12.5, 'm³/h'),
                ELECTRIC_POWER: num(30, 'W'),
                CURRENT: num(1, 'A'),
                VOLTAGE: num(230, 'V'),
                CONSUMPTION: num(8, 'Wh'),
                FREQUENCY: num(50, 'Hz'),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.levelControl.currentLevel).to.equal(100);
            expect(endpoint.state.temperatureMeasurement.measuredValue).to.equal(2150);
            expect(endpoint.state.pressureMeasurement.measuredValue).to.equal(1013);
            expect(endpoint.state.flowMeasurement.measuredValue).to.equal(125);

            await mounted.adapter.pushValue('TEMPERATURE', -5.5);
            await mounted.adapter.pushValue('FLOW', 4.44);
            expect(endpoint.state.temperatureMeasurement.measuredValue).to.equal(-550);
            expect(endpoint.state.flowMeasurement.measuredValue).to.equal(44);
        });

        it('clears the running bit when the level drops to zero', async () => {
            const mounted = await mount(Types.pump, { POWER: bool(true), LEVEL: percent(50) });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.pumpConfigurationAndControl.pumpStatus.running).to.equal(true);
            await mounted.adapter.pushValue('LEVEL', 0);
            expect(endpoint.state.pumpConfigurationAndControl.pumpStatus.running).to.equal(false);
        });

        it('scales pressure reported in kPa and flow reported in l/min into the units their clusters expect', async () => {
            const mounted = await mount(Types.pump, {
                POWER: bool(true),
                PRESSURE: num(101.3, 'kPa'),
                FLOW: num(20, 'l/min'),
            });
            const [endpoint] = endpointsOf(mounted);
            // 101.3 kPa = 1013 mbar; 20 l/min = 1.2 m³/h -> Matter MeasuredValue = 10 x 1.2 = 12
            expect(endpoint.state.pressureMeasurement.measuredValue).to.equal(1013);
            expect(endpoint.state.flowMeasurement.measuredValue).to.equal(12);
        });
    });

    describe('VacuumCleanerToMatter', () => {
        /** Invokes a cluster command the way a controller would, so the command handlers are covered end to end. */
        async function invoke(endpoint: any, cluster: string, command: string, request?: any): Promise<any> {
            return endpoint.act((agent: any) => agent[cluster][command](request));
        }

        it('offers the Idle and Cleaning run modes a robot without RUN_MODE can still be driven with', async () => {
            const mounted = await mount(Types.vacuumCleaner, { POWER: bool(false) });
            expect(mounted.converter).to.be.instanceOf(VacuumCleanerToMatter);
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcRunMode.supportedModes.map((mode: any) => mode.mode)).to.deep.equal([0, 1]);
            expect(endpoint.state.rvcRunMode.currentMode).to.equal(0);
            expect(endpoint.behaviors.has('rvcCleanMode'), 'no MODE state must mean no RvcCleanMode').to.equal(false);
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Docked,
            );
        });

        it('advertises pause, resume and go home only when the device has the states behind them', async () => {
            const without = await mount(Types.vacuumCleaner, { POWER: bool(false) });
            expect(endpointsOf(without)[0].state.rvcOperationalState.acceptedCommandList).to.deep.equal([]);

            const withPauseOnly = await mount(Types.vacuumCleaner, { POWER: bool(false), PAUSE: bool(false) });
            expect(endpointsOf(withPauseOnly)[0].state.rvcOperationalState.acceptedCommandList).to.deep.equal([0, 3]);

            const withHomeOnly = await mount(Types.vacuumCleaner, { POWER: bool(false), HOME: bool(false) });
            expect(endpointsOf(withHomeOnly)[0].state.rvcOperationalState.acceptedCommandList).to.deep.equal([128]);

            const withBoth = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                PAUSE: bool(false),
                HOME: bool(false),
            });
            expect(endpointsOf(withBoth)[0].state.rvcOperationalState.acceptedCommandList).to.deep.equal([0, 3, 128]);
        });

        it('initializes a fully equipped robot from its ioBroker states', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(true),
                RUN_MODE: enumeration(VACUUM_RUN_MODES, 1),
                MODE: enumeration(VACUUM_MODES, 3),
                STATE: enumeration(VACUUM_STATES, 1),
                PAUSE: bool(false),
                HOME: bool(false),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcRunMode.supportedModes.map((mode: any) => mode.mode)).to.deep.equal([0, 1, 2]);
            expect(endpoint.state.rvcRunMode.currentMode).to.equal(1);
            expect(endpoint.state.rvcCleanMode.supportedModes.map((mode: any) => mode.label)).to.deep.equal(
                VACUUM_MODES,
            );
            expect(endpoint.state.rvcCleanMode.currentMode).to.equal(3);
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Running,
            );
        });

        it('tags every clean mode as Vacuum so the cluster stays conformant', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                MODE: enumeration(VACUUM_MODES, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            const tagsOf = (label: string): number[] =>
                endpoint.state.rvcCleanMode.supportedModes
                    .find((mode: any) => mode.label === label)
                    .modeTags.map((tag: any) => tag.value);
            expect(tagsOf('NORMAL')).to.deep.equal([RvcCleanMode.ModeTag.Vacuum]);
            expect(tagsOf('ECO')).to.deep.equal([RvcCleanMode.ModeTag.Vacuum, ModeBase.ModeTag.LowEnergy]);
        });

        it('does not add RvcCleanMode for a device that offers a single mode', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                MODE: enumeration(['AUTO'], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            // The cluster constrains supportedModes to 2 to 255 entries
            expect(endpoint.behaviors.has('rvcCleanMode')).to.equal(false);
        });

        it('offers a repeated ioBroker mode name once, because a write could only ever reach the first', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                MODE: enumeration(['AUTO', 'AUTO', 'TURBO'], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcCleanMode.supportedModes.map((mode: any) => mode.label)).to.deep.equal([
                'AUTO',
                'TURBO',
            ]);
        });

        it('keeps two mode names apart that only collide once cropped', async () => {
            const shared = 'M'.repeat(64);
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                MODE: enumeration([`${shared}A`, `${shared}B`], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            const labels = endpoint.state.rvcCleanMode.supportedModes.map((mode: any) => mode.label);
            expect(new Set(labels).size, 'Matter rejects a duplicate label').to.equal(2);
            expect(Math.max(...labels.map((label: string) => label.length))).to.be.at.most(64);
        });

        it('crops a mode name to 64 UTF-8 bytes, not 64 characters', async () => {
            const shared = 'Ü'.repeat(32);
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                MODE: enumeration([`${shared}A`, `${shared}B`], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            const labels = endpoint.state.rvcCleanMode.supportedModes.map((mode: any) => mode.label);
            expect(new Set(labels).size, 'Matter rejects a duplicate label').to.equal(2);
            expect(Math.max(...labels.map((label: string) => Bytes.utf8Length(label)))).to.be.at.most(64);
        });

        it('caps the advertised modes at the 255 the cluster holds', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                MODE: enumeration(
                    Array.from({ length: 300 }, (_, index) => `MODE_${index}`),
                    0,
                ),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcCleanMode.supportedModes).to.have.lengthOf(255);
        });

        it('lets a power change decide the run mode even while RUN_MODE disagrees', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(true),
                RUN_MODE: enumeration(VACUUM_RUN_MODES, 1),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcRunMode.currentMode).to.equal(1);

            // RUN_MODE still says CLEANING, but the robot was just switched off
            await mounted.adapter.pushValue('POWER', false);
            expect(endpoint.state.rvcRunMode.currentMode).to.equal(0);
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Docked,
            );

            // Switching it on again has to leave it doing something
            await mounted.adapter.pushValue('POWER', true);
            expect(endpoint.state.rvcRunMode.currentMode).to.equal(1);
        });

        it('switches on into cleaning when RUN_MODE still says idle', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                RUN_MODE: enumeration(VACUUM_RUN_MODES, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('POWER', true);
            expect(endpoint.state.rvcRunMode.currentMode).to.equal(1);
        });

        it('starts in Error with the error attribute that explains it', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(true),
                ERROR: { type: 'string', val: 'Stuck' },
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Error,
            );
            expect(endpoint.state.rvcOperationalState.operationalError.errorStateId).to.equal(
                RvcOperationalState.ErrorState.UnableToCompleteOperation,
            );
        });

        it('crops a mode name to the 64 bytes a Matter label holds', async () => {
            const long = 'M'.repeat(80);
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                MODE: enumeration([long, 'TURBO'], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcCleanMode.supportedModes[0].label).to.equal('M'.repeat(64));
        });

        it('drops the Mapping run mode when the device does not offer it', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                RUN_MODE: enumeration(['IDLE', 'CLEANING'], 0),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcRunMode.supportedModes.map((mode: any) => mode.mode)).to.deep.equal([0, 1]);
        });

        it('follows an ioBroker run mode change into the cluster', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                RUN_MODE: enumeration(VACUUM_RUN_MODES, 0),
                STATE: enumeration(VACUUM_STATES, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('RUN_MODE', 2);
            expect(endpoint.state.rvcRunMode.currentMode).to.equal(2);
            await mounted.adapter.pushValue('STATE', 1);
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Running,
            );
        });

        it('writes a controller run mode change back to RUN_MODE and POWER', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                RUN_MODE: enumeration(VACUUM_RUN_MODES, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            const response = await invoke(endpoint, 'rvcRunMode', 'changeToMode', { newMode: 1 });
            expect(response.status).to.equal(ModeBase.ModeChangeStatus.Success);
            expect(mounted.device.getPropertyValue(PropertyType.RunMode)).to.equal('CLEANING');
            expect(mounted.device.getPropertyValue(PropertyType.Power)).to.equal(true);
        });

        it('writes a controller clean mode change back to MODE', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                MODE: enumeration(VACUUM_MODES, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            await invoke(endpoint, 'rvcCleanMode', 'changeToMode', { newMode: 4 });
            expect(mounted.device.getPropertyValue(PropertyType.Mode)).to.equal('EXPRESS');
        });

        it('declares DirectModeChange on both mode clusters, which matches taking mode changes while cleaning', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(true),
                RUN_MODE: enumeration(VACUUM_RUN_MODES, 1),
                MODE: enumeration(VACUUM_MODES, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcRunMode.currentMode).to.equal(1);
            expect(endpoint.state.rvcRunMode.featureMap.directModeChange).to.equal(true);
            expect(endpoint.state.rvcCleanMode.featureMap.directModeChange).to.equal(true);

            const clean = await invoke(endpoint, 'rvcCleanMode', 'changeToMode', { newMode: 2 });
            expect(clean.status).to.equal(ModeBase.ModeChangeStatus.Success);
            expect(mounted.device.getPropertyValue(PropertyType.Mode)).to.equal('QUIET');
            const run = await invoke(endpoint, 'rvcRunMode', 'changeToMode', { newMode: 2 });
            expect(run.status).to.equal(ModeBase.ModeChangeStatus.Success);
            expect(mounted.device.getPropertyValue(PropertyType.RunMode)).to.equal('MAPPING');
        });

        it('turns pause, resume and go home into the ioBroker button states', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(true),
                PAUSE: bool(false),
                HOME: bool(false),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Running,
            );

            const paused = await invoke(endpoint, 'rvcOperationalState', 'pause');
            expect(paused.commandResponseState.errorStateId).to.equal(RvcOperationalState.ErrorState.NoError);
            expect(await mounted.adapter.getForeignStateAsync(mounted.adapter.idOf('PAUSE'))).to.include({ val: true });
            // Without a STATE state the cluster has to report the result itself, or resume is refused afterwards
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Paused,
            );

            const resumed = await invoke(endpoint, 'rvcOperationalState', 'resume');
            expect(resumed.commandResponseState.errorStateId).to.equal(RvcOperationalState.ErrorState.NoError);
            expect(await mounted.adapter.getForeignStateAsync(mounted.adapter.idOf('PAUSE'))).to.include({
                val: false,
            });

            await invoke(endpoint, 'rvcOperationalState', 'goHome');
            expect(await mounted.adapter.getForeignStateAsync(mounted.adapter.idOf('HOME'))).to.include({ val: true });
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Docked,
            );
        });

        it('leaves the operational state to STATE when the device reports one', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(true),
                RUN_MODE: enumeration(VACUUM_RUN_MODES, 1),
                STATE: enumeration(VACUUM_STATES, 1),
                PAUSE: bool(false),
                HOME: bool(false),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Running,
            );

            // A device that reports its own state must not have it guessed for it from a command or a run mode
            await invoke(endpoint, 'rvcOperationalState', 'pause');
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Running,
            );
            await invoke(endpoint, 'rvcRunMode', 'changeToMode', { newMode: 0 });
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Running,
            );

            await mounted.adapter.pushValue('STATE', 2);
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Paused,
            );
            await mounted.adapter.pushValue('STATE', 0);
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Docked,
            );
        });

        it('reports an idle ioBroker run mode as the idle Matter mode', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                RUN_MODE: enumeration(VACUUM_RUN_MODES, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcRunMode.currentMode).to.equal(0);
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Docked,
            );
        });

        it('falls back to the first clean mode when MODE holds a value the device does not list', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                MODE: { ...enumeration(VACUUM_MODES, 0), val: 99 },
            });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.rvcCleanMode.currentMode).to.equal(0);
        });

        it('carries every controller run mode into the ioBroker states', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                RUN_MODE: enumeration(VACUUM_RUN_MODES, 0),
            });
            const [endpoint] = endpointsOf(mounted);

            await invoke(endpoint, 'rvcRunMode', 'changeToMode', { newMode: 2 });
            expect(mounted.device.getPropertyValue(PropertyType.RunMode)).to.equal('MAPPING');
            expect(mounted.device.getPropertyValue(PropertyType.Power)).to.equal(true);

            await invoke(endpoint, 'rvcRunMode', 'changeToMode', { newMode: 0 });
            expect(mounted.device.getPropertyValue(PropertyType.RunMode)).to.equal('IDLE');
            expect(mounted.device.getPropertyValue(PropertyType.Power)).to.equal(false);
        });

        it('follows an ioBroker clean mode change into the cluster', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                MODE: enumeration(VACUUM_MODES, 0),
            });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('MODE', 4);
            expect(endpoint.state.rvcCleanMode.currentMode).to.equal(4);
        });

        it('does not write an unsupported mode number back to ioBroker', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(false),
                RUN_MODE: enumeration(VACUUM_RUN_MODES, 0),
                MODE: enumeration(VACUUM_MODES, 0),
            });
            const [endpoint] = endpointsOf(mounted);

            const runMode = await invoke(endpoint, 'rvcRunMode', 'changeToMode', { newMode: 42 });
            expect(runMode.status).to.equal(ModeBase.ModeChangeStatus.UnsupportedMode);
            expect(mounted.device.getPropertyValue(PropertyType.RunMode)).to.equal('IDLE');

            const cleanMode = await invoke(endpoint, 'rvcCleanMode', 'changeToMode', { newMode: 42 });
            expect(cleanMode.status).to.equal(ModeBase.ModeChangeStatus.UnsupportedMode);
            expect(mounted.device.getPropertyValue(PropertyType.Mode)).to.equal('AUTO');
        });

        it('refuses go home while the robot is already docked', async () => {
            const mounted = await mount(Types.vacuumCleaner, { POWER: bool(false), HOME: bool(false) });
            const [endpoint] = endpointsOf(mounted);
            const response = await invoke(endpoint, 'rvcOperationalState', 'goHome');
            expect(response.commandResponseState.errorStateId).to.equal(
                RvcOperationalState.ErrorState.CommandInvalidInState,
            );
            expect(await mounted.adapter.getForeignStateAsync(mounted.adapter.idOf('HOME'))).to.include({ val: false });
        });

        it('reports the end of a cleaning run as OperationCompletion, with the error it ended in', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(true),
                STATE: enumeration(VACUUM_STATES, 1),
                ERROR: { type: 'string', val: '' },
            });
            const [endpoint] = endpointsOf(mounted);
            const completions = new Array<number>();
            endpoint
                .eventsOf(IoRvcOperationalStateServer)
                .operationCompletion.on(({ completionErrorCode }: OperationalState.OperationCompletionEvent) =>
                    completions.push(completionErrorCode),
                );

            await mounted.adapter.pushValue('STATE', 2);
            expect(completions, 'pausing does not end the run').to.deep.equal([]);
            await mounted.adapter.pushValue('STATE', 0);
            await mounted.adapter.pushValue('STATE', 1);
            await mounted.adapter.pushValue('ERROR', 'Stuck');
            // Neither leaving Error nor entering it from the dock is the end of a run
            await mounted.adapter.pushValue('STATE', 0);
            await mounted.adapter.pushValue('ERROR', '');
            await mounted.adapter.pushValue('ERROR', 'Stuck');

            expect(completions).to.deep.equal([
                OperationalState.ErrorState.NoError,
                OperationalState.ErrorState.UnableToCompleteOperation,
            ]);
        });

        it('raises and clears the operational error from the ioBroker ERROR state', async () => {
            const mounted = await mount(Types.vacuumCleaner, {
                POWER: bool(true),
                STATE: enumeration(VACUUM_STATES, 1),
                // The detector types ERROR as a string, so an empty text is what "no error" looks like
                ERROR: { type: 'string', val: '' },
            });
            const [endpoint] = endpointsOf(mounted);
            await mounted.adapter.pushValue('ERROR', 'Stuck');
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Error,
            );
            await mounted.adapter.pushValue('ERROR', '');
            expect(endpoint.state.rvcOperationalState.operationalError.errorStateId).to.equal(
                RvcOperationalState.ErrorState.NoError,
            );
            expect(endpoint.state.rvcOperationalState.operationalState).to.equal(
                RvcOperationalState.OperationalState.Running,
            );
        });
    });

    describe('unknown measurements', () => {
        /** The endpoint of a converter that carries the given cluster. */
        function endpointWith(mounted: Mounted, behavior: string): any {
            return endpointsOf(mounted).find(endpoint => endpoint.behaviors.has(behavior));
        }

        it('reports a temperature that changes to null as unknown, not as 0 °C', async () => {
            const mounted = await mount(Types.temperature, { ACTUAL: num(21.5, '°C') });
            const [temperature] = endpointsOf(mounted);
            expect(temperature.state.temperatureMeasurement.measuredValue).to.equal(2150);

            await mounted.adapter.pushValue('ACTUAL', null);
            expect(temperature.state.temperatureMeasurement.measuredValue).to.equal(null);
        });

        it('characterization: starts with an unknown temperature when the state holds null', async () => {
            const mounted = await mount(Types.temperature, { ACTUAL: num(null, '°C') });
            const [temperature] = endpointsOf(mounted);
            expect(temperature.state.temperatureMeasurement.measuredValue).to.equal(null);
        });

        it('reports the humidity of a temperature sensor that changes to null as unknown, not as 0 %', async () => {
            const mounted = await mount(Types.temperature, { ACTUAL: num(21.5, '°C'), SECOND: percent(40) });
            const [, humidity] = endpointsOf(mounted);
            expect(humidity.state.relativeHumidityMeasurement.measuredValue).to.equal(4000);

            await mounted.adapter.pushValue('SECOND', null);
            expect(humidity.state.relativeHumidityMeasurement.measuredValue).to.equal(null);
        });

        it('starts with an unknown humidity when the percent state holds null', async () => {
            // A percent state without a value reads as NaN in the device layer, which passes a typeof check
            const mounted = await mount(Types.temperature, { ACTUAL: num(21.5, '°C'), SECOND: percent(null) });
            const [, humidity] = endpointsOf(mounted);
            expect(humidity.state.relativeHumidityMeasurement.measuredValue).to.equal(null);
        });

        it('reports a standalone humidity that changes to null as unknown, not as 0 %', async () => {
            const mounted = await mount(Types.humidity, { ACTUAL: percent(40) });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.relativeHumidityMeasurement.measuredValue).to.equal(4000);

            await mounted.adapter.pushValue('ACTUAL', null);
            expect(endpoint.state.relativeHumidityMeasurement.measuredValue).to.equal(null);
        });

        it('starts a standalone humidity sensor with an unknown humidity when the percent state holds null', async () => {
            const mounted = await mount(Types.humidity, { ACTUAL: percent(null) });
            expect(endpointsOf(mounted)[0].state.relativeHumidityMeasurement.measuredValue).to.equal(null);
        });

        it('characterization: starts pressure, flow, illuminance and motion sensors as unknown when the states hold null', async () => {
            const pressure = await mount(Types.pressure, { PRESSURE: num(null, 'mbar') });
            expect(endpointsOf(pressure)[0].state.pressureMeasurement.measuredValue).to.equal(null);
            const flow = await mount(Types.flow, { FLOW: num(null, 'm³/h') });
            expect(endpointsOf(flow)[0].state.flowMeasurement.measuredValue).to.equal(null);
            const illuminance = await mount(Types.illuminance, { ACTUAL: num(null, 'lux') });
            expect(endpointsOf(illuminance)[0].state.illuminanceMeasurement.measuredValue).to.equal(null);
            const motion = await mount(Types.motion, { ACTUAL: bool(false), SECOND: num(null, 'lux') });
            expect(endpointsOf(motion)[1].state.illuminanceMeasurement.measuredValue).to.equal(null);
        });

        it('characterization: reports a standalone pressure and flow that change to null as unknown', async () => {
            const pressure = await mount(Types.pressure, { PRESSURE: num(1013, 'mbar') });
            await pressure.adapter.pushValue('PRESSURE', null);
            expect(endpointsOf(pressure)[0].state.pressureMeasurement.measuredValue).to.equal(null);

            const flow = await mount(Types.flow, { FLOW: num(12.5, 'm³/h') });
            await flow.adapter.pushValue('FLOW', null);
            expect(endpointsOf(flow)[0].state.flowMeasurement.measuredValue).to.equal(null);
        });

        it('reports an illuminance that changes to null as unknown, not as too low to measure', async () => {
            const mounted = await mount(Types.illuminance, { ACTUAL: num(100, 'lux') });
            const [endpoint] = endpointsOf(mounted);
            expect(endpoint.state.illuminanceMeasurement.measuredValue).to.equal(20001);

            await mounted.adapter.pushValue('ACTUAL', null);
            expect(endpoint.state.illuminanceMeasurement.measuredValue).to.equal(null);
        });

        it('reports the brightness of a motion sensor that changes to null as unknown', async () => {
            const mounted = await mount(Types.motion, { ACTUAL: bool(false), SECOND: num(100, 'lux') });
            const [, lightSensor] = endpointsOf(mounted);
            expect(lightSensor.state.illuminanceMeasurement.measuredValue).to.equal(20001);

            await mounted.adapter.pushValue('SECOND', null);
            expect(lightSensor.state.illuminanceMeasurement.measuredValue).to.equal(null);
        });

        for (const [name, unit, cluster] of [
            ['TEMPERATURE', '°C', 'temperatureMeasurement'],
            ['PRESSURE', 'kPa', 'pressureMeasurement'],
            ['FLOW', 'm³/h', 'flowMeasurement'],
        ] as const) {
            it(`reports a pump ${name.toLowerCase()} that changes to null as unknown instead of keeping the last value`, async () => {
                const mounted = await mount(Types.pump, { POWER: bool(true), [name]: num(20, unit) });
                const [endpoint] = endpointsOf(mounted);
                expect(endpoint.state[cluster].measuredValue).to.not.equal(null);

                await mounted.adapter.pushValue(name, null);
                expect(endpoint.state[cluster].measuredValue).to.equal(null);
            });

            it(`characterization: starts with an unknown pump ${name.toLowerCase()} when the state holds null`, async () => {
                const mounted = await mount(Types.pump, { POWER: bool(true), [name]: num(null, unit) });
                const [endpoint] = endpointsOf(mounted);
                expect(endpoint.state[cluster].measuredValue).to.equal(null);
            });
        }

        it('characterization: starts an air quality sensor with unknown measurements when the states hold null', async () => {
            const mounted = await mount(Types.airQuality, {
                AQI: enumeration(AQI_LEVELS, 2),
                PRESSURE: num(null, 'mbar'),
                ACTUAL: num(null, '°C'),
                HUMIDITY: { type: 'number', val: null, min: 0, max: 100, unit: '%' },
                CO2: num(null, 'ppm'),
            });
            expect(endpointWith(mounted, 'temperatureMeasurement').state.temperatureMeasurement.measuredValue).to.equal(
                null,
            );
            expect(endpointWith(mounted, 'pressureMeasurement').state.pressureMeasurement.measuredValue).to.equal(null);
            expect(
                endpointWith(mounted, 'carbonDioxideConcentrationMeasurement').state
                    .carbonDioxideConcentrationMeasurement.measuredValue,
            ).to.equal(null);
        });

        it('reports an air quality temperature and humidity that change to null as unknown', async () => {
            const mounted = await mount(Types.airQuality, {
                AQI: enumeration(AQI_LEVELS, 2),
                ACTUAL: num(21.5, '°C'),
                HUMIDITY: percent(40),
            });
            await mounted.adapter.pushValue('ACTUAL', null);
            await mounted.adapter.pushValue('HUMIDITY', null);
            const temperature = endpointWith(mounted, 'temperatureMeasurement');
            const humidity = endpointWith(mounted, 'relativeHumidityMeasurement');
            expect(temperature.state.temperatureMeasurement.measuredValue).to.equal(null);
            expect(humidity.state.relativeHumidityMeasurement.measuredValue).to.equal(null);
        });

        it('starts an air quality sensor with an unknown humidity when the percent state holds null', async () => {
            const mounted = await mount(Types.airQuality, { AQI: enumeration(AQI_LEVELS, 2), HUMIDITY: percent(null) });
            const humidity = endpointWith(mounted, 'relativeHumidityMeasurement');
            expect(humidity.state.relativeHumidityMeasurement.measuredValue).to.equal(null);
        });

        it('reads MODE labels of a thermostat in lower case as the known modes', async () => {
            const mounted = await mount(Types.thermostat, {
                SET: { type: 'number', val: 21, min: 5, max: 30, unit: '°C' },
                MODE: enumeration(['heat', 'cool', 'off'], 1),
            });
            const thermostat = endpointWith(mounted, 'thermostat');
            expect(thermostat.state.thermostat.systemMode).to.equal(Thermostat.SystemMode.Cool);
            expect(thermostat.state.thermostat.controlSequenceOfOperation).to.equal(
                Thermostat.ControlSequenceOfOperation.CoolingAndHeating,
            );
        });

        for (const [type, setpoint] of [
            [Types.thermostat, 'SET'],
            [Types.airCondition, 'SET_COOLING'],
        ] as const) {
            const withHumidity = (): StateSet => ({
                [setpoint]: { type: 'number', val: 21, min: 5, max: 30, unit: '°C' },
                HUMIDITY: percent(40),
            });

            it(`reports the humidity of a ${type} that changes to null as unknown`, async () => {
                const mounted = await mount(type, withHumidity());
                const humidity = endpointWith(mounted, 'relativeHumidityMeasurement');
                expect(humidity.state.relativeHumidityMeasurement.measuredValue).to.equal(4000);

                await mounted.adapter.pushValue('HUMIDITY', null);
                expect(humidity.state.relativeHumidityMeasurement.measuredValue).to.equal(null);
            });

            it(`starts a ${type} with an unknown humidity when the percent state holds null`, async () => {
                const mounted = await mount(type, { ...withHumidity(), HUMIDITY: percent(null) });
                const humidity = endpointWith(mounted, 'relativeHumidityMeasurement');
                expect(humidity.state.relativeHumidityMeasurement.measuredValue).to.equal(null);
            });

            it(`limits the humidity of a ${type} to 100 %`, async () => {
                const mounted = await mount(type, withHumidity());
                const humidity = endpointWith(mounted, 'relativeHumidityMeasurement');

                await mounted.adapter.pushValue('HUMIDITY', 120);
                expect(humidity.state.relativeHumidityMeasurement.measuredValue).to.equal(10000);
            });

            it(`characterization: starts a ${type} without a measured indoor temperature when the state holds null`, async () => {
                const mounted = await mount(type, {
                    [setpoint]: { type: 'number', val: 21, min: 5, max: 30, unit: '°C' },
                    ACTUAL: num(null, '°C'),
                });
                const thermostat = endpointWith(mounted, 'thermostat');
                expect(thermostat.state.thermostat.externalMeasuredIndoorTemperature).to.equal(undefined);
            });

            it(`characterization: keeps the last measured indoor temperature of a ${type} when its temperature changes to null`, async () => {
                const mounted = await mount(type, {
                    [setpoint]: { type: 'number', val: 21, min: 5, max: 30, unit: '°C' },
                    ACTUAL: num(19.5, '°C'),
                });
                const thermostat = endpointWith(mounted, 'thermostat');
                expect(thermostat.state.thermostat.externalMeasuredIndoorTemperature).to.equal(1950);

                await mounted.adapter.pushValue('ACTUAL', 20);
                expect(thermostat.state.thermostat.externalMeasuredIndoorTemperature).to.equal(2000);
                await mounted.adapter.pushValue('ACTUAL', null);
                expect(thermostat.state.thermostat.externalMeasuredIndoorTemperature).to.equal(2000);
            });
        }
    });

    describe('battery', () => {
        it('reports BatPercentRemaining in half percent and rounds a fractional percent', async () => {
            const { powerSource } = await mountWithBattery(Types.temperature, {
                ACTUAL: num(20, '°C'),
                BATTERY: percent(55.3),
            });
            expect(powerSource().batPercentRemaining).to.equal(111);
        });

        it('limits a battery change to 0..200', async () => {
            const { mounted, powerSource } = await mountWithBattery(Types.temperature, {
                ACTUAL: num(20, '°C'),
                BATTERY: percent(50),
            });
            await mounted.adapter.pushValue('BATTERY', 120);
            expect(powerSource().batPercentRemaining).to.equal(200);
            await mounted.adapter.pushValue('BATTERY', -5);
            expect(powerSource().batPercentRemaining).to.equal(0);
        });

        it('starts a device whose battery state holds more than its declared maximum', async () => {
            const { powerSource } = await mountWithBattery(Types.temperature, {
                ACTUAL: num(20, '°C'),
                BATTERY: percent(150),
            });
            expect(powerSource().batPercentRemaining).to.equal(200);
        });

        it('starts with an unknown battery when the battery state holds null', async () => {
            const { powerSource } = await mountWithBattery(Types.temperature, {
                ACTUAL: num(20, '°C'),
                BATTERY: percent(null),
            });
            expect(powerSource().batPercentRemaining).to.equal(null);
        });

        it('reports a battery that changes to null as unknown', async () => {
            const { mounted, powerSource } = await mountWithBattery(Types.temperature, {
                ACTUAL: num(20, '°C'),
                BATTERY: percent(80),
            });
            expect(powerSource().batPercentRemaining).to.equal(160);
            await mounted.adapter.pushValue('BATTERY', null);
            expect(powerSource().batPercentRemaining).to.equal(null);
        });

        it('characterization: leaves BatPercentRemaining out for a device that only reports a low battery', async () => {
            const { powerSource } = await mountWithBattery(Types.temperature, {
                ACTUAL: num(20, '°C'),
                LOWBAT: bool(true),
            });
            expect(powerSource().batPercentRemaining).to.equal(undefined);
            expect(powerSource().batChargeLevel).to.equal(PowerSource.BatChargeLevel.Critical);
        });
    });

    describe('electrical energy measurement', () => {
        function importedOf(mounted: Mounted): any {
            return endpointsOf(mounted)[0].state.electricalEnergyMeasurement.cumulativeEnergyImported;
        }

        it('reports the consumption in whole mWh with the time of the measurement and no start time', async () => {
            const before = Math.floor(Date.now() / 1000);
            const mounted = await mount(Types.pump, { POWER: bool(true), CONSUMPTION: num(12.3456, 'Wh') });
            expect(importedOf(mounted).energy).to.equal(12346);
            expect(importedOf(mounted).endTimestamp).to.be.within(before, Math.floor(Date.now() / 1000));
            expect(importedOf(mounted).startTimestamp).to.equal(undefined);

            await mounted.adapter.pushValue('CONSUMPTION', 0.0004);
            expect(importedOf(mounted).energy).to.equal(0);
        });

        it('reports a negative consumption as unknown', async () => {
            const mounted = await mount(Types.pump, { POWER: bool(true), CONSUMPTION: num(5, 'Wh') });
            await mounted.adapter.pushValue('CONSUMPTION', -5);
            expect(importedOf(mounted)).to.equal(null);
        });

        it('reports a negative consumption that rounds to 0 mWh as unknown', async () => {
            const mounted = await mount(Types.pump, { POWER: bool(true), CONSUMPTION: num(5, 'Wh') });
            await mounted.adapter.pushValue('CONSUMPTION', -0.0004);
            expect(importedOf(mounted)).to.equal(null);
        });

        it('reports an unknown consumption as null instead of 0 mWh', async () => {
            const mounted = await mount(Types.pump, { POWER: bool(true), CONSUMPTION: num(null, 'Wh') });
            expect(importedOf(mounted)).to.equal(null);

            await mounted.adapter.pushValue('CONSUMPTION', 5);
            expect(importedOf(mounted).energy).to.equal(5000);
            await mounted.adapter.pushValue('CONSUMPTION', null);
            expect(importedOf(mounted)).to.equal(null);
        });

        it('leaves out the end time while the clock is before 2000-01-01', async () => {
            const mounted = await mount(Types.pump, { POWER: bool(true), CONSUMPTION: num(5, 'Wh') });
            const realTime = Time.default;
            Time.default = new ClockBeforeMatterEpoch(realTime);
            try {
                await mounted.adapter.pushValue('CONSUMPTION', 6);
            } finally {
                Time.default = realTime;
            }
            expect(importedOf(mounted).energy).to.equal(6000);
            expect(importedOf(mounted).endTimestamp).to.equal(undefined);

            await mounted.adapter.pushValue('CONSUMPTION', 7);
            expect(importedOf(mounted).endTimestamp).to.be.a('number');
        });

        it('rounds power, current, voltage and frequency to whole thousandths', async () => {
            const mounted = await mount(Types.pump, {
                POWER: bool(true),
                ELECTRIC_POWER: num(12.3456, 'W'),
                CURRENT: num(0.0526, 'A'),
                VOLTAGE: num(229.9999, 'V'),
                FREQUENCY: num(49.9876, 'Hz'),
            });
            const state = (): any => endpointsOf(mounted)[0].state.electricalPowerMeasurement;
            expect(state().activePower).to.equal(12346);
            expect(state().activeCurrent).to.equal(53);
            expect(state().voltage).to.equal(230000);
            expect(state().frequency).to.equal(49988);

            await mounted.adapter.pushValue('ELECTRIC_POWER', 0.0015);
            expect(state().activePower).to.equal(2);
        });
    });

    describe('factory wiring', () => {
        /**
         * The admin UI and the factory live in separate TypeScript projects that must not import each other, so the
         * UI list is read as data. A type offered by the UI without a factory case would let the user pick a device
         * that then silently does nothing.
         */
        function supportedDevicesFromUi(): string[] {
            const source = readFileSync(
                join(__dirname, '..', 'src-admin', 'src', 'components', 'DeviceDialog.tsx'),
                'utf8',
            );
            const list = /export const SUPPORTED_DEVICES: Types\[\] = \[([^\]]*)\]/.exec(source);
            expect(list, 'SUPPORTED_DEVICES not found in DeviceDialog.tsx').to.not.equal(null);
            return Array.from(list![1].matchAll(/Types\.(\w+)/g)).map(match => match[1]);
        }

        it('has a factory case for every device type the admin UI offers', async () => {
            const uiTypes = supportedDevicesFromUi();
            expect(uiTypes.length).to.be.greaterThan(20);

            const unmapped = new Array<string>();
            for (const uiType of uiTypes) {
                const type = Types[uiType as keyof typeof Types];
                expect(type, `unknown Types member ${uiType}`).to.not.equal(undefined);
                // Only the switch statement is under test here, so a stub device is enough: reaching the
                // constructor (even if it throws) already proves the type is not falling through to `default`.
                const stub = { deviceType: type, init: async (): Promise<void> => {} };
                let mapped: boolean;
                try {
                    mapped = (await matterDeviceFabric(stub as unknown as GenericDevice, 'x', 'x')) !== null;
                } catch {
                    mapped = true;
                }
                if (!mapped) {
                    unmapped.push(uiType);
                }
            }
            expect(unmapped, 'UI offers device types without a to-matter converter').to.deep.equal([]);
        });
    });
});
