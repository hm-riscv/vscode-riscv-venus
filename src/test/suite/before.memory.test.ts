import * as assert from 'assert';
import * as vscode from 'vscode';
import { absorbInitError } from './helpers/session';

const pkg = require('../../../package.json');

// The file name sorts before every test that starts a debug session: the bundled driver has never loaded a program here.
suite('E2E: Memory view before any debug session', () => {
  test('opening the view shows the empty state, no exception', async function () {
    this.timeout(60000);
    let end!: () => void;
    // activation loads the driver here, so its known init error (see helpers/session.ts) happens in this test
    absorbInitError(new Promise<void>(r => { end = r; }));
    try {
      await vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`)!.activate();
      await vscode.commands.executeCommand('riscv-venus.openMemory');
      const state: any = await vscode.commands.executeCommand('riscv-venus.memoryTestHook', { command: 'setWidth', width: 2 });
      assert.deepStrictEqual(state.list.rows, []);
      assert.strictEqual(state.list.width, 2);
      assert.strictEqual((await vscode.commands.executeCommand<any>('riscv-venus.memoryTestHook', { command: 'goto', text: 'sp' })).error, 'No program loaded.');
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    } finally {
      end();
    }
  });
});
