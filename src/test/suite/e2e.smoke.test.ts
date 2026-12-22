import * as assert from 'assert';
import * as vscode from 'vscode';
import { resetSimulatorDefaults, startSession, TestSession, writeProgram } from './helpers/session';

suite('E2E harness', () => {
  let current: TestSession | undefined;

  setup(async () => { await resetSimulatorDefaults(); });
  teardown(async () => {
    await current?.stop();
    current = undefined;
    await resetSimulatorDefaults();
  });

  test('smoke: program runs to terminated', async function () {
    this.timeout(90000);
    current = await startSession(writeProgram('li a0, 10\necall\n'));
    await current.waitFor('terminated');
  });

  test('events before wait are not lost', async function () {
    this.timeout(90000);
    current = await startSession(writeProgram('li a0, 10\necall\n'), { stopOnEntry: true });
    await current.stop(); // terminate first; the entry stop is then only in the buffer
    await current.waitFor('stopped', b => b.reason === 'entry', 20000);
  });

  test('teardown stops a running session', async function () {
    this.timeout(90000);
    current = await startSession(writeProgram('main:\n  j main\n'));
    await current.stop();
    assert.strictEqual(vscode.debug.activeDebugSession, undefined);
  });
});
