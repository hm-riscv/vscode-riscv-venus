import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { toPosixPath } from '../../venusHelpers';
import { formatRegister, parseRegister, settingsChangeAction } from '../../registerFormat';
import { integerVariables, register, resetSimulatorDefaults, startSession, TestSession, writeProgram } from './helpers/session';

const pkg = require('../../../package.json');
const THREAD_ID = 1;
const SETTLE_TIMEOUT_MS = 45000;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Executes the first instruction of a session that stopped on entry. */
async function stepOnce(s: TestSession) {
  await s.session.customRequest('next', { threadId: THREAD_ID });
  await s.waitFor('stopped', b => b.reason === 'step', 20000);
}

suite('Unit: toPosixPath', () => {
  test('posix path is unchanged', () => {
    assert.strictEqual(toPosixPath('/x/y.s'), '/x/y.s');
  });

  test('backslashes are only converted where path.sep is a backslash', () => {
    // Today's output: on a posix host path.sep is '/', so a windows path is returned unchanged; on Windows every backslash becomes '/'.
    const win = path.sep === '\\';
    assert.strictEqual(toPosixPath('C:\\a\\b.s'), win ? 'C:/a/b.s' : 'C:\\a\\b.s');
    assert.strictEqual(toPosixPath('C:\\a/b\\c.s'), win ? 'C:/a/b/c.s' : 'C:\\a/b\\c.s');
  });
});

suite('Unit: settings reach the simulator', () => {
  const cfg = () => vscode.workspace.getConfiguration('riscv-venus');
  let current: TestSession | undefined;

  setup(async () => { await resetSimulatorDefaults(); });
  teardown(async () => {
    try { await current?.stop(); } finally {
      current = undefined;
      await resetSimulatorDefaults();
    }
  });

  /** Runs the program once with the setting changed and reports how the run ended. */
  async function run(key: string, value: unknown, source: string, extra: Partial<vscode.DebugConfiguration> = {}): Promise<TestSession> {
    await resetSimulatorDefaults();
    if (value !== undefined) { await cfg().update(key, value, vscode.ConfigurationTarget.Global); }
    return current = await startSession(writeProgram(source), extra);
  }

  async function finish(): Promise<'terminated' | 'error stop'> {
    const events = current!.events;
    for (let i = 0; i < SETTLE_TIMEOUT_MS / 50; i++) {
      if (events.some(e => e.event === 'terminated')) { return 'terminated'; }
      if (events.some(e => e.event === 'stopped' && e.body?.reason === 'step')) { return 'error stop'; }
      await sleep(50);
    }
    throw new Error('run neither ended nor stopped; saw: ' + events.map(e => e.event + ':' + (e.body?.reason ?? '')).join(', '));
  }

  /** Same program, two values of one setting, two sessions. */
  async function outcomes(key: string, source: string, a: unknown, b: unknown) {
    const result: string[] = [];
    for (const value of [a, b]) {
      await run(key, value, source);
      result.push(await finish());
      await current!.stop();
      current = undefined;
    }
    return result;
  }

  test('variableFormat changes how registers are shown', async function () {
    this.timeout(180000);
    const program = 'li a0, 65\necall\n';
    const shown: Record<string, string> = {};
    const floats: Record<string, string> = {};
    for (const format of ['hex', 'binary', 'decimal', 'unsigned', 'ascii']) {
      const s = await run('variableFormat', format, program, { stopOnEntry: true });
      await s.waitFor('stopped', b => b.reason === 'entry');
      await stepOnce(s);
      shown[format] = await register(s, 'a0');
      floats[format] = await register(s, 'f00');
      await s.stop();
      current = undefined;
    }
    assert.deepStrictEqual(shown, {
      hex: '0x00000041',
      binary: '00000000000000000000000001000001',
      decimal: '65',
      unsigned: '65',
      ascii: '...A',
    });
    // float registers show unsigned like decimal
    assert.strictEqual(floats.unsigned, floats.decimal);
    assert.notStrictEqual(floats.decimal, floats.hex);
  });

  test('setRegesOnInit decides whether sp starts at the stack top', async function () {
    this.timeout(120000);
    const sp: string[] = [];
    for (const value of [true, false]) {
      const s = await run('setRegesOnInit', value, 'li a0, 1\necall\n', { stopOnEntry: true });
      await s.waitFor('stopped', b => b.reason === 'entry');
      sp.push(await register(s, 'sp'));
      await s.stop();
      current = undefined;
    }
    assert.deepStrictEqual(sp, ['0x7FFFFFF0', '0x00000000']);
  });

  test('onlyShowUsedRegs hides the integer registers', async function () {
    this.timeout(120000);
    const counts: number[] = [];
    for (const value of [false, true]) {
      const s = await run('onlyShowUsedRegs', value, 'li a0, 1\nli a1, 3\necall\n', { stopOnEntry: true });
      await s.waitFor('stopped', b => b.reason === 'entry');
      await stepOnce(s);
      counts.push((await integerVariables(s)).length);
      await s.stop();
      current = undefined;
    }
    // Pin: with the setting on, the list is empty after the first step (the used set is not filled by 'next').
    assert.deepStrictEqual(counts, [32, 0]);
  });

  test('maxSteps stops an endless loop', async function () {
    this.timeout(120000);
    await run('maxSteps', 50, 'main:\n  j main\n');
    assert.strictEqual(await finish(), 'error stop');
    await current!.stop();
    current = undefined;
    // default (-1, no limit): a finite program ends normally
    await run('maxSteps', undefined, 'li a0, 10\necall\n');
    assert.strictEqual(await finish(), 'terminated');
  });

  test('mutableText: writing into the text segment', async function () {
    this.timeout(120000);
    const source = 'main:\n  la t0, main\n  li t1, 5\n  sw t1, 0(t0)\n  li a0, 10\n  ecall\n';
    assert.deepStrictEqual(await outcomes('mutableText', source, true, false), ['terminated', 'error stop']);
  });

  test('forceAlignedAddressing: misaligned load from data', async function () {
    this.timeout(120000);
    const source = 'main:\n  la t0, d\n  lw a2, 1(t0)\n  li a0, 10\n  ecall\n.data\nd: .word 1, 2\n';
    assert.deepStrictEqual(await outcomes('forceAlignedAddressing', source, false, true), ['terminated', 'error stop']);
  });

  test('ecallOnlyExit: running off the end of the program', async function () {
    this.timeout(120000);
    assert.deepStrictEqual(await outcomes('ecallOnlyExit', 'li a1, 1\n', false, true), ['terminated', 'error stop']);
  });

  test('allowAccessBtnStackHeap: load from an address between heap and stack', async function () {
    this.timeout(120000);
    const source = 'li t0, 0x40000000\n  lw a0, 0(t0)\n  li a0, 10\n  ecall\n';
    assert.deepStrictEqual(await outcomes('allowAccessBtnStackHeap', source, false, true), ['error stop', 'terminated']);
  });

  // maxInstructionsPerSecond is pacing (timing); it is covered without wall-clock assertions in runtime.test.ts.
});

suite('Unit: resolveDebugConfiguration', () => {
  let current: vscode.DebugSession | undefined;

  setup(async () => {
    await resetSimulatorDefaults();
    // the first launch of a process absorbs the Venus init error inside startSession
    const warmup = await startSession(writeProgram('li a0, 10\necall\n'));
    try { await warmup.waitFor('terminated'); } finally { await warmup.stop(); }
  });
  teardown(async () => {
    if (current) {
      const gone = new Promise<void>(r => { const d = vscode.debug.onDidTerminateDebugSession(s => { if (s === current) { d.dispose(); r(); } }); });
      await vscode.debug.stopDebugging(current);
      await Promise.race([gone, sleep(20000)]);
    }
    current = undefined;
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('empty configuration with an open .s editor launches that file', async function () {
    this.timeout(120000);
    const file = writeProgram('li a0, 10\necall\n');
    const doc = await vscode.workspace.openTextDocument(file);
    assert.strictEqual(doc.languageId, 'riscv');
    await vscode.window.showTextDocument(doc);
    const started = new Promise<vscode.DebugSession>((resolve, reject) => {
      const timer = setTimeout(() => { d.dispose(); reject(new Error('no debug session after F5 within 45 s')); }, SETTLE_TIMEOUT_MS);
      const d = vscode.debug.onDidStartDebugSession(s => { clearTimeout(timer); d.dispose(); resolve(s); });
    });
    // not awaited: the command settles with the session
    void vscode.commands.executeCommand('workbench.action.debug.start');
    current = await started;
    const c = current.configuration;
    assert.strictEqual(c.type, 'venus');
    assert.strictEqual(c.request, 'launch');
    assert.strictEqual(c.name, 'Launch');
    // ${file} is already resolved; Uri.fsPath lower-cases the Windows drive letter, so compare as Uris
    assert.strictEqual(vscode.Uri.file(c.program).fsPath, doc.uri.fsPath);
    assert.strictEqual(c.stopOnEntry, true);
  });

  test('configuration without a program is not launched', async function () {
    this.timeout(60000);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const name = 'no-program-' + process.pid;
    const seen: string[] = [];
    const d = vscode.debug.onDidStartDebugSession(s => seen.push(s.name));
    try {
      // The provider answers with showInformationMessage(...).then(...), which nobody dismisses here,
      // so this promise stays pending; do not await it. This test therefore leaves startDebugging pending and a
      // notification open: no later suite may rely on a clean notification state.
      // The 3 s sleep is a negative check (nothing may happen); it cannot be an event wait, so it only bounds
      // how long a wrongly started session would have to show up. It never makes the test pass wrongly: a late start is missed, not required.
      const result = vscode.debug.startDebugging(undefined, { type: 'venus', request: 'launch', name });
      assert.strictEqual(typeof result.then, 'function');
      result.then(undefined, () => { /* ignore */ });
      await sleep(3000);
      assert.ok(!seen.includes(name), 'a session was started without a program');
    } finally { d.dispose(); }
  });
});

suite('Unit: commands', () => {
  test('every contributed command is registered after activation', async function () {
    this.timeout(60000);
    const ext = vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`);
    assert.ok(ext, 'extension not found');
    await ext.activate();
    const registered = new Set(await vscode.commands.getCommands(true));
    const missing = pkg.contributes.commands.map((c: any) => c.command).filter((c: string) => !registered.has(c));
    assert.deepStrictEqual(missing, []);
    assert.ok(pkg.contributes.commands.length > 0);
  });
});

suite('Unit: extension pack', () => {
  test('RISC-V syntax extension is installed with Venus but not required', () => {
    const json = vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`)!.packageJSON;
    assert.deepStrictEqual(json.extensionPack, ['sunshaoce.RISC-V']);
    assert.strictEqual(json.extensionDependencies, undefined);
  });
});

suite('Unit: memory view setting', () => {
  test('memoryView.layout picks new or classic, default new', () => {
    const p = pkg.contributes.configuration.properties['riscv-venus.memoryView.layout'];
    assert.deepStrictEqual(p.enum, ['new', 'classic']);
    assert.strictEqual(p.default, 'new');
    assert.strictEqual(p.description, 'Layout of the Memory view. You can switch it in the view itself.');
    assert.strictEqual(vscode.workspace.getConfiguration('riscv-venus').get('memoryView.layout'), 'new');
  });
});

suite('Unit: register format', () => {
  const cfg = () => vscode.workspace.getConfiguration('riscv-venus');
  setup(async () => { await resetSimulatorDefaults(); });
  teardown(async () => { await resetSimulatorDefaults(); });

  test('variableFormat has five values, default hex', () => {
    const p = pkg.contributes.configuration.properties['riscv-venus.variableFormat'];
    assert.deepStrictEqual(p.enum, ['hex', 'decimal', 'unsigned', 'binary', 'ascii']);
    assert.strictEqual(p.default, 'hex');
  });

  test('formatRegister shows -1, 65 and 0 in every format', () => {
    const shown = (f: string) => [-1, 65, 0].map(v => formatRegister(v, f));
    assert.deepStrictEqual(shown('hex'), ['0xFFFFFFFF', '0x00000041', '0x00000000']);
    assert.deepStrictEqual(shown('decimal'), ['-1', '65', '0']);
    assert.deepStrictEqual(shown('unsigned'), ['4294967295', '65', '0']);
    assert.deepStrictEqual(shown('binary'), ['1'.repeat(32), '1000001'.padStart(32, '0'), '0'.repeat(32)]);
    assert.deepStrictEqual(shown('ascii'), ['....', '...A', '....']);
    assert.strictEqual(formatRegister(0x48692141, 'ascii'), 'Hi!A');
    assert.strictEqual(formatRegister(0x7F200A7E, 'ascii'), '. .~');
    // an unsigned 32-bit value from the simulator is still shown signed in decimal
    assert.strictEqual(formatRegister(0xFFFFFFFF, 'decimal'), '-1');
  });

  test('parseRegister reads the current format and 0x in every format', () => {
    assert.strictEqual(parseRegister('41', 'hex'), 0x41);
    assert.strictEqual(parseRegister('-1', 'decimal'), -1);
    assert.strictEqual(parseRegister('4294967295', 'unsigned'), 4294967295);
    assert.strictEqual(parseRegister('65', 'unsigned'), 65);
    assert.strictEqual(parseRegister('101', 'binary'), 5);
    assert.strictEqual(parseRegister('A', 'ascii'), 65);
    assert.strictEqual(parseRegister('Hi!', 'ascii'), 0x486921);
    assert.strictEqual(parseRegister('ABCD', 'ascii'), 0x41424344);
    assert.strictEqual(parseRegister(' ', 'ascii'), 0x20);
    for (const v of [0x41424344, 0x20217E41, 0x41]) {
      // printable values round-trip; 0x41 shows as '...A', which reads back as the dots too
      const back = parseRegister(formatRegister(v, 'ascii'), 'ascii');
      assert.strictEqual(back, v === 0x41 ? 0x2E2E2E41 : v);
    }
    for (const f of ['hex', 'decimal', 'unsigned', 'binary', 'ascii']) {
      assert.strictEqual(parseRegister('0x41', f), 0x41, f);
    }
    for (const [text, f] of [['12abc', 'decimal'], ['2', 'binary'], ['xyz', 'hex'], ['', 'ascii'], ['ABCDE', 'ascii'], ['\u0100', 'ascii'], ['0x100000000', 'hex'], ['-2147483649', 'decimal']]) {
      assert.ok(Number.isNaN(parseRegister(text, f)), `${f} '${text}'`);
    }
  });

  test('only a variableFormat-only change avoids the settings stop', () => {
    const keys = ['variableFormat', 'maxSteps', 'memoryView'];
    const changed = (...sections: string[]) => (s: string) => sections.includes(s);
    assert.strictEqual(settingsChangeAction(changed('riscv-venus.variableFormat'), keys, false), undefined);
    assert.strictEqual(settingsChangeAction(changed('riscv-venus.variableFormat'), keys, true), 'refresh');
    assert.strictEqual(settingsChangeAction(changed('riscv-venus.maxSteps'), keys, false), 'stop');
    assert.strictEqual(settingsChangeAction(changed('riscv-venus.variableFormat', 'riscv-venus.memoryView'), keys, false), 'stop');
    assert.strictEqual(settingsChangeAction(changed('editor.fontSize'), keys, false), 'stop');
    // the adapter lists the keys from the configuration object, which must expose them
    const cfg = vscode.workspace.getConfiguration('riscv-venus');
    const listed = Object.keys(cfg).filter(k => typeof (cfg as any)[k] !== 'function');
    assert.ok(['variableFormat', 'maxSteps', 'memoryView'].every(k => listed.includes(k)), 'got: ' + listed.join(', '));
  });

  test('the status bar command cycles hex, decimal, unsigned, binary, ascii', async function () {
    this.timeout(60000);
    await vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`)!.activate();
    const seen: unknown[] = [];
    for (let i = 0; i < 5; i++) {
      await vscode.commands.executeCommand('riscv-venus.cycleVariableFormat');
      seen.push(cfg().get('variableFormat'));
    }
    assert.deepStrictEqual(seen, ['decimal', 'unsigned', 'binary', 'ascii', 'hex']);
  });

  test('the Variables context menu offers the five formats for venus sessions', async function () {
    this.timeout(60000);
    await vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`)!.activate();
    const entry = pkg.contributes.menus['debug/variables/context'].find((m: any) => m.submenu === 'riscv-venus.registerFormat');
    assert.ok(entry, 'submenu missing in debug/variables/context');
    assert.strictEqual(entry.when, 'debugType == venus');
    const items = pkg.contributes.menus['riscv-venus.registerFormat'].map((m: any) => m.command);
    assert.deepStrictEqual(items, ['hex', 'decimal', 'unsigned', 'binary', 'ascii'].map(f => 'riscv-venus.variableFormat.' + f));
    await vscode.commands.executeCommand('riscv-venus.variableFormat.unsigned');
    assert.strictEqual(cfg().get('variableFormat'), 'unsigned');
  });
});
