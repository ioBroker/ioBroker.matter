import { expect } from 'chai';
import { Matter } from '@matter/main/model';
import { commandHasFields } from '../src/lib/utils';

function command(clusterId: number, commandId: number) {
    const model = Matter.clusters(clusterId)?.commands(commandId);
    if (model === undefined) {
        throw new Error(`No command ${commandId} in cluster ${clusterId}`);
    }
    return model;
}

describe('commandHasFields (raw command states of controller nodes)', () => {
    it('sees the fields a command takes from the command it is based on', () => {
        // LevelControl MoveToLevelWithOnOff, MoveWithOnOff, StepWithOnOff and StopWithOnOff
        for (const id of [4, 5, 6, 7]) {
            expect(commandHasFields(command(0x0008, id)), `LevelControl command ${id}`).to.equal(true);
        }
        expect(commandHasFields(command(0x005e, 0)), 'MicrowaveOvenMode ChangeToMode').to.equal(true);
        expect(commandHasFields(command(0x0057, 0)), 'RefrigeratorAlarm ModifyEnabledAlarms').to.equal(true);
    });

    it('sees the own fields of a command and a command without fields', () => {
        expect(commandHasFields(command(0x0008, 2)), 'LevelControl Step').to.equal(true);
        expect(commandHasFields(command(0x0006, 2)), 'OnOff Toggle').to.equal(false);
    });
});
