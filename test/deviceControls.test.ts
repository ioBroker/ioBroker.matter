import { expect } from 'chai';
import { MessageContext } from '@iobroker/dm-utils';
import {
    DeviceControls,
    type CameraControlSource,
    type DeviceControlsHost,
    type MatterDeviceControl,
    type SpeakerControlSource,
} from '../src/lib/DeviceControls';
import { MockControllerAdapter } from './helpers/mockControllerAdapter';

/** The adapter as the controls use it: it records debug lines and state writes, and can fail the writes. */
class FakeHost implements DeviceControlsHost {
    readonly namespace = 'matter.0';
    readonly debugs = new Array<string>();
    readonly writes = new Array<{ id: string; state: ioBroker.StateValue; ack: boolean }>();
    writeFailure?: Error;
    readonly log = { debug: (message: string): void => void this.debugs.push(message) };

    getText(word: string): ioBroker.Translated {
        return { en: word };
    }

    async setForeignStateAsync(id: string, state: ioBroker.StateValue, ack: boolean): Promise<unknown> {
        if (this.writeFailure) {
            throw this.writeFailure;
        }
        this.writes.push({ id, state, ack });
        return id;
    }
}

/** A camera with every control; the tests switch parts off. */
class FakeCamera implements CameraControlSource {
    readonly name = 'Door camera';
    hasJpegSnapshots = true;
    ptzAxes: ('pan' | 'tilt' | 'zoom')[] = ['pan', 'tilt', 'zoom'];
    ptzPresets: { value: string; label: string }[] | undefined = [{ value: '1', label: 'Door' }];
    motionStateId: string | undefined = 'matter.0.camera.motion';
    pictureFailure?: Error;
    accepts = true;
    readonly moves = new Array<string>();

    async takePicture(): Promise<string> {
        if (this.pictureFailure) {
            throw this.pictureFailure;
        }
        return 'data:image/jpeg;base64,/9j/2Q==';
    }

    async movePtzStep(field: 'pan' | 'tilt' | 'zoom', direction: 1 | -1): Promise<boolean> {
        this.moves.push(`${field} ${direction}`);
        return this.accepts;
    }

    async moveToPreset(value: unknown): Promise<boolean> {
        this.moves.push(`preset ${String(value)}`);
        return this.accepts;
    }
}

const context = new MessageContext<string>(
    { command: 'dm:deviceControl', message: null, from: 'test', _id: 1 },
    new MockControllerAdapter() as unknown as ConstructorParameters<typeof MessageContext<string>>[1],
);

function control(controls: MatterDeviceControl[], id: string): MatterDeviceControl {
    const found = controls.find(control => control.id === id);
    if (found === undefined) {
        throw new Error(`no control ${id}`);
    }
    return found;
}

async function press(found: MatterDeviceControl, value: ioBroker.StateValue): Promise<unknown> {
    if (found.handler === undefined) {
        throw new Error(`control ${found.id} has no handler`);
    }
    return found.handler('device', found.id, value, context);
}

async function stateOf(found: MatterDeviceControl): Promise<unknown> {
    if (found.getStateHandler === undefined) {
        throw new Error(`control ${found.id} has no state handler`);
    }
    return found.getStateHandler('device', found.id, context);
}

describe('DeviceControls (device manager cards of cameras and speakers)', () => {
    describe('camera', () => {
        it('offers the picture, the buttons of each axis, the presets and the motion', () => {
            const controls = new DeviceControls(new FakeHost()).camera(() => new FakeCamera(), false);
            expect(controls.map(({ id, role }) => `${id} ${role}`)).to.deep.equal([
                'picture link.camera',
                'ptzLeft button.camera.left',
                'ptzRight button.camera.right',
                'ptzUp button.camera.up',
                'ptzDown button.camera.down',
                'ptzZoomIn button.camera.zoomin',
                'ptzZoomOut button.camera.zoomout',
                'ptzPreset level.camera.ptz',
                'motion sensor.motion',
            ]);
            expect(controls.filter(({ needsConnection }) => !needsConnection).map(({ id }) => id)).to.deep.equal([
                'motion',
            ]);
            expect(control(controls, 'motion').stateId).to.equal('matter.0.camera.motion');
        });

        it('leaves out what the camera does not have', () => {
            const camera = new FakeCamera();
            camera.hasJpegSnapshots = false;
            camera.ptzAxes = ['zoom'];
            camera.ptzPresets = [];
            camera.motionStateId = undefined;
            const controls = new DeviceControls(new FakeHost()).camera(() => camera, false);
            expect(controls.map(({ id }) => id)).to.deep.equal(['ptzZoomIn', 'ptzZoomOut']);
        });

        it('asks for a picture every 2 minutes, and only on a click for a camera that saves power', () => {
            const host = new FakeHost();
            const powered = control(
                new DeviceControls(host).camera(() => new FakeCamera(), false),
                'picture',
            );
            const savesPower = control(
                new DeviceControls(host).camera(() => new FakeCamera(), true),
                'picture',
            );
            expect(powered.refreshInterval).to.equal(120_000);
            expect(savesPower.refreshInterval).to.equal(0);
        });

        it('returns the picture, and an empty one with a debug line when the camera cannot take it', async () => {
            const host = new FakeHost();
            const camera = new FakeCamera();
            const picture = control(
                new DeviceControls(host).camera(() => camera, false),
                'picture',
            );
            expect(await stateOf(picture)).to.include({ val: 'data:image/jpeg;base64,/9j/2Q==', ack: true });

            camera.pictureFailure = new Error('The camera is in privacy mode');
            expect(await stateOf(picture)).to.include({ val: '', ack: true });
            expect(host.debugs).to.deep.equal(['Cannot take a picture of Door camera: The camera is in privacy mode']);
        });

        it('moves a step for each press, nothing when the button is let go, and reports a refusal', async () => {
            const camera = new FakeCamera();
            const left = control(
                new DeviceControls(new FakeHost()).camera(() => camera, false),
                'ptzLeft',
            );
            expect(await press(left, true)).to.include({ val: true, ack: false });
            expect(await press(left, false)).to.include({ val: false, ack: false });
            expect(camera.moves).to.deep.equal(['pan -1']);

            camera.accepts = false;
            expect(await press(left, true)).to.have.nested.property(
                'error.message',
                'Door camera: the camera did not move pan',
            );
        });

        it('moves to the selected preset and reports a refusal', async () => {
            const camera = new FakeCamera();
            const preset = control(
                new DeviceControls(new FakeHost()).camera(() => camera, false),
                'ptzPreset',
            );
            expect(preset.options).to.deep.equal([{ value: '1', label: 'Door' }]);
            expect(await press(preset, '1')).to.include({ val: '1', ack: false });
            expect(camera.moves).to.deep.equal(['preset 1']);

            camera.accepts = false;
            expect(await press(preset, '1')).to.have.nested.property(
                'error.message',
                'Door camera: the camera did not move to preset 1',
            );
        });
        it('sends the commands to the camera as it is mapped when the button is pressed', async () => {
            const first = new FakeCamera();
            let current: FakeCamera | undefined = first;
            const controls = new DeviceControls(new FakeHost()).camera(() => current, false);
            const second = new FakeCamera();
            current = second;
            await press(control(controls, 'ptzLeft'), true);
            await press(control(controls, 'ptzPreset'), '1');
            expect(first.moves).to.deep.equal([]);
            expect(second.moves).to.deep.equal(['pan -1', 'preset 1']);

            current = undefined;
            expect(await press(control(controls, 'ptzLeft'), true)).to.have.property('error');
            expect(await press(control(controls, 'ptzPreset'), '1')).to.have.property('error');
            expect(await stateOf(control(controls, 'picture'))).to.include({ val: '' });
        });

        it('offers nothing for a camera that is no longer mapped', () => {
            expect(new DeviceControls(new FakeHost()).camera(() => undefined, false)).to.deep.equal([]);
        });
    });

    describe('speaker', () => {
        const speaker = (ids: SpeakerControlSource['playerStateIds']): SpeakerControlSource => ({
            playerStateIds: ids,
        });

        it('shows the reported volume, writes the volume and the mute without ack', async () => {
            const host = new FakeHost();
            const controls = new DeviceControls(host).speaker(
                speaker({ volume: 'speaker.SET', volumeActual: 'speaker.ACTUAL', mute: 'speaker.MUTE' }),
            );
            expect(controls.map(({ id, role }) => `${id} ${role}`)).to.deep.equal([
                'volume level.volume',
                'mute media.mute',
            ]);
            const volume = control(controls, 'volume');
            expect(volume.stateId).to.equal('speaker.ACTUAL');

            expect(await press(volume, 30)).to.include({ val: 30, ack: false });
            expect(await press(control(controls, 'mute'), 1)).to.include({ val: true, ack: false });
            expect(host.writes).to.deep.equal([
                { id: 'speaker.SET', state: 30, ack: false },
                { id: 'speaker.MUTE', state: true, ack: false },
            ]);
        });

        it('shows the written volume when the speaker has no reported one, and leaves out a missing mute', () => {
            const controls = new DeviceControls(new FakeHost()).speaker(speaker({ volume: 'speaker.SET' }));
            expect(controls.map(({ id }) => id)).to.deep.equal(['volume']);
            expect(control(controls, 'volume').stateId).to.equal('speaker.SET');
        });

        it('reports a write that fails', async () => {
            const host = new FakeHost();
            host.writeFailure = new Error('no permission');
            const volume = control(new DeviceControls(host).speaker(speaker({ volume: 'speaker.SET' })), 'volume');
            expect(await press(volume, 30)).to.have.nested.property(
                'error.message',
                'Cannot write speaker.SET: no permission',
            );
        });
    });
});
