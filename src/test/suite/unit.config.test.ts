import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { toPosixPath } from '../../venusHelpers';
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
    for (const format of ['hex', 'binary', 'decimal', 'ascii']) {
      const s = await run('variableFormat', format, program, { stopOnEntry: true });
      await s.waitFor('stopped', b => b.reason === 'entry');
      await stepOnce(s);
      shown[format] = await register(s, 'a0');
      await s.stop();
      current = undefined;
    }
    assert.deepStrictEqual(shown, {
      hex: '0x00000041',
      binary: '00000000000000000000000001000001',
      decimal: '65',
      ascii: '\u0000\u0000\u0000A',
    });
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
