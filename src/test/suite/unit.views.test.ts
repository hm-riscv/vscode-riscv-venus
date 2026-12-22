import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { LedMatrix, UIState, VenusLedMatrixUI } from '../../ledmatrix/venusLedMatrixUI';
import { LedMatrix as RobotLedMatrix, UIState as RobotUIState, VenusRobotUI } from '../../robot/venusRobotUI';
import { UIState as SegUIState, VenusSevenSegBoardUI } from '../../sevensegboard/venusSevenSegBoardUI';
import { venusTerminal } from '../../terminal/venusTerminal';

const root = vscode.Uri.file(path.resolve(__dirname, '../../..'));

suite('LED matrix ecalls', () => {
  test('0x100 and 0x101 return an empty result', () => {
    // Packed colour / fill semantics are covered in ledMatrix.test.ts; here one value proves the call reaches the matrix.
    const m = new LedMatrix(10, 10);
    const ui = VenusLedMatrixUI.createNewInstance(undefined, new UIState(m));
    assert.deepStrictEqual(ui.ecall(0x100, { a1: 0, a2: 1 }), {});
    assert.strictEqual(m.getLed(0, 0), 1);
    assert.deepStrictEqual(ui.ecall(0x101, { a1: 2 }), {});
    assert.strictEqual(m.getLed(5, 5), 2);
    ui.dispose();
  });

  test('unknown id leaves the matrix untouched', () => {
    const m = new LedMatrix(10, 10);
    const ui = VenusLedMatrixUI.createNewInstance(undefined, new UIState(m));
    assert.deepStrictEqual(ui.ecall(0x102, { a1: 1, a2: 1 }), {});
    assert.strictEqual(m.getLed(0, 0), 0);
    ui.dispose();
  });
});

suite('Robot ecall', () => {
  const rows = (): number[] => (VenusRobotUI as any)._uiState.getLedMatrix().ledState;

  test('0x110 stores a row and returns {}', () => {
    const ui = VenusRobotUI.createNewInstance(root, new RobotUIState(new RobotLedMatrix()));
    assert.deepStrictEqual(ui.ecall(0x110, { a1: 3, a2: 0xABC }), {});
    assert.strictEqual(rows()[3], 0xABC);
    assert.strictEqual(rows()[2], 0);
    ui.dispose();
  });

  test('row 12 and above is ignored, other ids do nothing', () => {
    const ui = VenusRobotUI.createNewInstance(root, new RobotUIState(new RobotLedMatrix()));
    ui.ecall(0x110, { a1: 12, a2: 1 });
    assert.deepStrictEqual(ui.ecall(0x111, { a1: 0, a2: 1 }), {});
    assert.deepStrictEqual(rows(), new Array(12).fill(0));
    ui.dispose();
  });
});

suite('Seven segment ecalls', () => {
  const state = () => (VenusSevenSegBoardUI as any)._uiState;

  test('0x120 sets segments where value and mask are both 1', () => {
    const ui = VenusSevenSegBoardUI.createNewInstance(root, new SegUIState());
    assert.deepStrictEqual(ui.ecall(0x120, { a1: 0xFFFF, a2: 0x0F03 }), {});
    assert.deepStrictEqual(state().sevenSegment0, [true, true, false, false, false, false, false, false]);
    assert.deepStrictEqual(state().sevenSegment1, [true, true, true, true, false, false, false, false]);
    ui.dispose();
  });

  test('0x121 sets the two LEDs from bit 0 and 1', () => {
    const ui = VenusSevenSegBoardUI.createNewInstance(root, new SegUIState());
    assert.deepStrictEqual(ui.ecall(0x121, { a1: 0x2 }), {});
    assert.deepStrictEqual(state().led, [false, true]);
    ui.ecall(0x121, { a1: 0x1 });
    assert.deepStrictEqual(state().led, [true, false]);
    ui.dispose();
  });

  test('0x122 returns both pressed buttons and resets them', () => {
    const s = new SegUIState();
    const ui = VenusSevenSegBoardUI.createNewInstance(root, s);
    s.setButtonPressed(1);
    assert.deepStrictEqual(ui.ecall(0x122, {}), { a0: 2 });
    s.setButtonPressed(0);
    s.setButtonPressed(1);
    assert.deepStrictEqual(ui.ecall(0x122, {}), { a0: 3 });
    assert.deepStrictEqual(ui.ecall(0x122, {}), { a0: 0 });
    ui.dispose();
  });

  test('UIState.reset clears everything', () => {
    const s = new SegUIState();
    s.setLed(3);
    s.setSegments(0xFFFF, 0xFFFF);
    s.setButtonPressed(0);
    s.reset();
    assert.deepStrictEqual((s as any).led, [false, false]);
    assert.ok((s as any).sevenSegment0.every((b: boolean) => !b));
    assert.strictEqual(s.getAndResetButtonPressed(0), false);
  });
});

suite('Terminal input ecall state (0x130/0x131)', () => {
  const T = venusTerminal as any;
  const written: string[] = [];
  let sub: vscode.Disposable;

  const type = async (...keys: string[]) => { for (const k of keys) { await T.pty.handleInput(k); } };
  const lineState = () => ({ line: T.currentline, pos: T.cursorPos });

  setup(() => {
    written.length = 0;
    sub = T.writeEmitter.event((s: string) => written.push(s));
    T.pty.open();
    written.length = 0;
    T.currentline = '';
    T.cursorPos = 0;
    T.backgroundStringBuffer = '';
    venusTerminal.resetInputBuffer();
    venusTerminal.deactivateInput();
  });

  teardown(() => {
    sub.dispose();
    venusTerminal.dispose();
    venusTerminal.resetInputBuffer();
    venusTerminal.deactivateInput();
  });

  test('0x130 activates input and clears the old buffer', async () => {
    T.inputBuffer = 'old';
    venusTerminal.activateInput();
    assert.strictEqual(venusTerminal.waitingForInput(), true);
    assert.strictEqual(venusTerminal.getInputBuffer(), null);
  });

  test('0x131 without a full line reports waiting (1) or idle (0)', () => {
    assert.strictEqual(venusTerminal.consumeInputBuffer(), null);
    assert.strictEqual(venusTerminal.waitingForInput(), false);
    venusTerminal.activateInput();
    assert.strictEqual(venusTerminal.consumeInputBuffer(), null);
    assert.strictEqual(venusTerminal.waitingForInput(), true);
  });

  test('enter stores the line, deactivates input and echoes CRLF', async () => {
    venusTerminal.activateInput();
    await type('h', 'i', '\r');
    assert.strictEqual(venusTerminal.getInputBuffer(), 'hi');
    assert.strictEqual(venusTerminal.waitingForInput(), false);
    assert.deepStrictEqual(written, ['h', 'i', '\r\n']);
    assert.deepStrictEqual(lineState(), { line: '', pos: 0 });
  });

  test('consumeInputBuffer returns the chars one by one, then null', async () => {
    venusTerminal.activateInput();
    await type('a', 'B', '\r');
    assert.strictEqual(venusTerminal.consumeInputBuffer(), 'a');
    assert.strictEqual(venusTerminal.consumeInputBuffer(), 'B');
    assert.strictEqual(venusTerminal.consumeInputBuffer(), null);
    assert.strictEqual(venusTerminal.getInputBuffer(), null);
  });

  test('enter on an empty line yields an empty buffer that consumes to null', async () => {
    venusTerminal.activateInput();
    await type('\r');
    assert.strictEqual(venusTerminal.getInputBuffer(), '');
    assert.strictEqual(venusTerminal.consumeInputBuffer(), null);
    assert.strictEqual(venusTerminal.getInputBuffer(), null);
  });

  test('typing is ignored while input is not activated', async () => {
    await type('x');
    assert.deepStrictEqual(lineState(), { line: '', pos: 0 });
    assert.deepStrictEqual(written, []);
  });

  test('backspace removes the last char and sends cursor-left plus delete', async () => {
    venusTerminal.activateInput();
    await type('a', 'b', '\x7f');
    assert.deepStrictEqual(lineState(), { line: 'a', pos: 1 });
    assert.deepStrictEqual(written.slice(2), ['\x1b[D', '\x1b[P']);
    await type('\x7f', '\x7f');
    assert.deepStrictEqual(lineState(), { line: '', pos: 0 });
  });

  test('left, right and delete move the cursor and edit in place', async () => {
    venusTerminal.activateInput();
    await type('a', 'b', '\x1b[D', '\x1b[3~');
    assert.deepStrictEqual(lineState(), { line: 'a', pos: 1 });
    await type('\x1b[C');
    assert.strictEqual(T.cursorPos, 1);
    await type('\x1b[D', '\x1b[D', '\x1b[D');
    assert.strictEqual(T.cursorPos, 0);
  });

  test('a char typed mid-line replaces the char to its right', async () => {
    venusTerminal.activateInput();
    await type('a', 'b', '\x1b[D', 'X', '\r');
    assert.strictEqual(venusTerminal.getInputBuffer(), 'aX');
  });

  test('ctrl+c clears the line and deactivates input', async () => {
    venusTerminal.activateInput();
    await type('a', '\u0003');
    assert.deepStrictEqual(lineState(), { line: '', pos: 0 });
    assert.strictEqual(venusTerminal.waitingForInput(), false);
    assert.strictEqual(written[written.length - 1], '\u0003\r\n');
    assert.strictEqual(venusTerminal.getInputBuffer(), null);
  });

  test('tabs and multi-char pastes are dropped', async () => {
    venusTerminal.activateInput();
    await type('\t', 'abc');
    assert.deepStrictEqual(lineState(), { line: '', pos: 0 });
    assert.deepStrictEqual(written, []);
  });

  test('input to a closed terminal is buffered and written on open', async () => {
    T.isOpen = false;
    await type('hi');
    assert.deepStrictEqual(written, []);
    T.pty.open();
    assert.deepStrictEqual(written, ['hi']);
    assert.strictEqual(T.backgroundStringBuffer, '');
  });
});

suite('Memory UI address handling', () => {
  // The real simulator would start its own driver load in this test process; a stub memory is enough here.
  const simPath = require.resolve('../../runtime/riscvSimulator');
  const uiPath = require.resolve('../../memoryui/memoryUI');
  const saved = { sim: require.cache[simPath], ui: require.cache[uiPath] };
  let memoryUi: typeof import('../../memoryui/memoryUI').MemoryUI;

  suiteSetup(() => {
    delete require.cache[uiPath];
    require.cache[simPath] = { id: simPath, filename: simPath, loaded: true, exports: { driver: { loadByte: () => 0 } } } as any;
    memoryUi = require('../../memoryui/memoryUI').MemoryUI;
  });

  suiteTeardown(() => {
    for (const [p, e] of [[simPath, saved.sim], [uiPath, saved.ui]] as const) {
      if (e) { require.cache[p] = e; } else { delete require.cache[p]; }
    }
  });

  type Handler = (m: any) => void;
  let handler: Handler;
  let posted: any[];
  let orig: typeof vscode.window.createWebviewPanel;

  const fakePanel = () => ({
    visible: true,
    webview: {
      html: '',
      asWebviewUri: (u: vscode.Uri) => u,
      postMessage: (m: any) => { posted.push(m); return Promise.resolve(true); },
      onDidReceiveMessage: (h: Handler) => { handler = h; return { dispose() { } }; },
    },
    onDidDispose: () => ({ dispose() { } }),
    onDidChangeViewState: () => ({ dispose() { } }),
    reveal() { },
    dispose() { },
  });

  /** Sends a message and returns [first, centre] row address of the latest update. */
  const send = (msg: any) => {
    posted.length = 0;
    handler(msg);
    const lines = posted[posted.length - 1].lines;
    return { first: lines[0].rowAddr, centre: lines[6].rowAddr, count: lines.length, lines };
  };

  setup(() => {
    posted = [];
    orig = vscode.window.createWebviewPanel;
    (vscode.window as any).createWebviewPanel = () => fakePanel();
    memoryUi.instance = undefined; // an instance without panel would throw on dispose
    memoryUi.createNewInstance(root).show();
  });

  teardown(() => {
    memoryUi.instance?.dispose();
    (vscode.window as any).createWebviewPanel = orig;
  });

  test('opening posts 13 rows around address 0', () => {
    const { count, first } = send({ command: 'updateDisplayType', displayType: 'Hex' });
    assert.strictEqual(count, 13);
    assert.strictEqual(first, -24);
  });

  test('moveMemoryLocation parses hex with and without 0x, rounded down to a word', () => {
    assert.strictEqual(send({ command: 'moveMemoryLocation', memAddress: '1000' }).centre, 0x1000);
    assert.strictEqual(send({ command: 'moveMemoryLocation', memAddress: '0x2004' }).centre, 0x2004);
    assert.strictEqual(send({ command: 'moveMemoryLocation', memAddress: 'ff' }).centre, 0xfc);
    assert.strictEqual(send({ command: 'moveMemoryLocation', memAddress: 'FF' }).centre, 0xfc);
  });

  test('moveMemoryLocation with invalid input jumps to address 0', () => {
    send({ command: 'moveMemoryLocation', memAddress: '1000' });
    assert.strictEqual(send({ command: 'moveMemoryLocation', memAddress: 'zz' }).centre, 0);
    send({ command: 'moveMemoryLocation', memAddress: '1000' });
    assert.strictEqual(send({ command: 'moveMemoryLocation', memAddress: '' }).centre, 0);
  });

  test('moveMemoryJump selects the segment start, unknown segment falls back to text', () => {
    assert.strictEqual(send({ command: 'moveMemoryJump', segment: 'Data' }).centre, 0x10000000);
    assert.strictEqual(send({ command: 'moveMemoryJump', segment: 'Heap' }).centre, 0x10008000);
    assert.strictEqual(send({ command: 'moveMemoryJump', segment: 'Stack' }).centre, 0x7ffffff0);
    assert.strictEqual(send({ command: 'moveMemoryJump', segment: 'Nope' }).centre, 0);
  });

  test('moveMemoryUp and Down move by six rows, never below 0', () => {
    send({ command: 'moveMemoryLocation', memAddress: '100' });
    assert.strictEqual(send({ command: 'moveMemoryUp' }).centre, 0x100 + 24);
    assert.strictEqual(send({ command: 'moveMemoryDown' }).centre, 0x100);
    send({ command: 'moveMemoryLocation', memAddress: '8' });
    posted.length = 0;
    handler({ command: 'moveMemoryDown' });
    assert.strictEqual(posted.length, 0);
  });

  test('bytes per row and display type change the formatting', () => {
    send({ command: 'moveMemoryLocation', memAddress: '0' });
    assert.strictEqual(send({ command: 'updateBytesPerRow', bytesPerRow: 8 }).lines[0].bytes.length, 8);
    send({ command: 'updateDisplayType', displayType: 'Binary' });
    assert.ok(send({ command: 'moveMemoryJump', segment: 'Text' }).lines[6].bytes.every((b: string) => /^[01]{8}$/.test(b)));
    send({ command: 'updateDisplayType', displayType: 'Bogus' });
    assert.ok(send({ command: 'moveMemoryJump', segment: 'Text' }).lines[6].bytes.every((b: string) => /^[01]{8}$/.test(b)));
  });
});
