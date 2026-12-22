import * as assert from 'assert';
import { LedMatrix, UIState, VenusLedMatrixUI } from '../../ledmatrix/venusLedMatrixUI';

function newUi(m = new LedMatrix(10, 10)) {
  return { m, ui: VenusLedMatrixUI.createNewInstance(undefined, new UIState(m)) };
}

suite('LedMatrix', () => {
  test('ecall 0x100 stores packed color at x,y', () => {
    const { m, ui } = newUi();
    ui.ecall(0x100, { a1: (2 << 16) | 3, a2: 0x12345678 });
    assert.strictEqual(m.getLed(2, 3), 0x345678);
    ui.dispose();
  });

  test('ecall 0x101 fills all', () => {
    const { m, ui } = newUi();
    ui.ecall(0x101, { a1: 0xFF00FF });
    for (let x = 0; x < 10; x++) { for (let y = 0; y < 10; y++) { assert.strictEqual(m.getLed(x, y), 0xFF00FF); } }
    ui.dispose();
  });

  test('reset sets all LEDs to 0', () => {
    const { m, ui } = newUi();
    ui.ecall(0x101, { a1: 0xFF00FF });
    ui.resetLedMatrix();
    for (let x = 0; x < 10; x++) { for (let y = 0; y < 10; y++) { assert.strictEqual(m.getLed(x, y), 0); } }
    ui.dispose();
  });

  test('out-of-range x,y is ignored', () => {
    const { m, ui } = newUi();
    ui.ecall(0x100, { a1: (10 << 16) | 0, a2: 0xFFFFFF });
    ui.ecall(0x100, { a1: (0 << 16) | 10, a2: 0xFFFFFF });
    ui.ecall(0x100, { a1: (0xFFFF << 16) | 0xFFFF, a2: 0xFFFFFF });
    for (let x = 0; x < 10; x++) { for (let y = 0; y < 10; y++) { assert.strictEqual(m.getLed(x, y), 0); } }
    ui.dispose();
  });

  test('flush after createNewInstance does not throw', () => {
    const { ui } = newUi();
    ui.ecall(0x101, { a1: 1 });
    newUi();
    assert.doesNotThrow(() => ui.flush());
    VenusLedMatrixUI.instance?.dispose();
  });

  test('resetLedMatrix sends the cleared state immediately', () => {
    const { ui } = newUi();
    let sent = 0;
    (ui as any).postState = () => { sent++; };
    ui.resetLedMatrix();
    assert.strictEqual(sent, 1);
    ui.dispose();
  });
});
