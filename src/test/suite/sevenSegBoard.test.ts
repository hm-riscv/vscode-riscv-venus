import * as assert from 'assert';
import * as vscode from 'vscode';
import { UIState, VenusSevenSegBoardUI } from '../../sevensegboard/venusSevenSegBoardUI';
import { VenusRobotUI } from '../../robot/venusRobotUI';

suite('SevenSegBoard and Robot throttling', () => {
  test('0x122 returns pressed buttons while updates are throttled', () => {
    const state = new UIState();
    const ui = VenusSevenSegBoardUI.createNewInstance(vscode.Uri.file('/'), state);
    state.setButtonPressed(0);
    for (let i = 0; i < 100; i++) { ui.ecall(0x120, { a1: i, a2: 0xFFFF }); }
    assert.deepStrictEqual(ui.ecall(0x122, {}), { a0: 1 });
    assert.deepStrictEqual(ui.ecall(0x122, {}), { a0: 0 });
    ui.dispose();
  });

  test('seven segment flush exists and does not throw without a panel', () => {
    const ui = VenusSevenSegBoardUI.createNewInstance(vscode.Uri.file('/'), new UIState());
    ui.ecall(0x121, { a1: 1 });
    assert.doesNotThrow(() => ui.flush());
    ui.dispose();
  });

  test('robot flush exists and does not throw without a panel', () => {
    const ui = VenusRobotUI.createNewInstance(vscode.Uri.file('/'));
    ui.ecall(0x110, { a1: 0, a2: 5 });
    assert.doesNotThrow(() => ui.flush());
    ui.dispose();
  });

  test('robot resetLedMatrix sends the cleared state immediately', () => {
    const ui = VenusRobotUI.createNewInstance(vscode.Uri.file('/'));
    let sent = 0;
    (ui as any).postState = () => { sent++; };
    ui.resetLedMatrix();
    assert.strictEqual(sent, 1);
    ui.dispose();
  });
});
