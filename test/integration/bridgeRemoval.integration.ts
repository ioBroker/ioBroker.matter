import { strict as assert } from 'node:assert';
import path from 'node:path';
import { tests } from '@iobroker/testing';

// A real ioBroker test instance, with no enabled bridges, devices or controller.
tests.integration(path.join(__dirname, '../..'), {
    defineAdditionalTests({ suite }) {
        suite('Bridge removal', getHarness => {
            it('removes explicitly deleted bridges including their commissioned state, keeping siblings', async function () {
                this.timeout(60000);
                const harness = getHarness();
                const deletedBridge = 'matter.0.bridges.deleted-test-bridge';
                const siblingBridge = `${deletedBridge}-keep`;
                const runtimeBridge = 'matter.0.bridges.runtime-deletion';

                for (const [id, deleted] of [
                    [deletedBridge, true],
                    [siblingBridge, false],
                    [runtimeBridge, false],
                ] as const) {
                    await harness.objects.setObjectAsync(id, {
                        type: 'channel',
                        common: { name: id },
                        native: { uuid: id.split('.').pop(), enabled: false, deleted },
                    });
                    await harness.objects.setObjectAsync(`${id}.commissioned`, {
                        type: 'state',
                        common: { name: 'commissioned', type: 'boolean', role: 'indicator', read: true, write: false },
                        native: {},
                    });
                    await harness.states.setStateAsync(`${id}.commissioned`, { val: true, ack: true });
                }

                async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
                    const deadline = Date.now() + 20000;
                    do {
                        if (await condition()) {
                            return;
                        }
                        await new Promise(resolve => setTimeout(resolve, 100));
                    } while (Date.now() < deadline);
                    assert.fail('Timed out waiting for bridge synchronization');
                }

                await harness.startAdapterAndWait();
                await waitFor(() => harness.hasLog('Initialization done, processing object changes'));
                assert.ok(!(await harness.objects.getObjectAsync(deletedBridge)));
                assert.ok(!(await harness.objects.getObjectAsync(`${deletedBridge}.commissioned`)));
                assert.ok(!(await harness.states.getStateAsync(`${deletedBridge}.commissioned`)));

                // Deleting just the bridge channel also queues a synthetic deleted configuration.
                await harness.objects.delObjectAsync(runtimeBridge);
                await waitFor(
                    async () =>
                        !(await harness.objects.getObjectAsync(`${runtimeBridge}.commissioned`)) &&
                        !(await harness.states.getStateAsync(`${runtimeBridge}.commissioned`)),
                );

                assert.equal((await harness.objects.getObjectAsync(siblingBridge))?.type, 'channel');
                assert.equal((await harness.objects.getObjectAsync(`${siblingBridge}.commissioned`))?.type, 'state');
                assert.equal((await harness.states.getStateAsync(`${siblingBridge}.commissioned`))?.val, true);
                await harness.stopAdapter();
            });
        });
    },
});
