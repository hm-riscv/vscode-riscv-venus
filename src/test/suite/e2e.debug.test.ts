import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { register, resetSimulatorDefaults, stackTop, startSession, TestSession, writeProgram } from './helpers/session';

const THREAD_ID = 1;
const EXAMPLES = path.resolve(__dirname, '../../../examples');
const cfg = () => vscode.workspace.getConfiguration('riscv-venus');

/** The adapter prints program output and errors via console.log/warn/error; the terminal itself is not readable. */
function captureOutput() {
  const lines: string[] = [];
  const names = ['log', 'warn', 'error'] as const;
  const saved = names.map(n => Object.getOwnPropertyDescriptor(console, n)!);
  names.forEach(n => {
    const orig = (console as any)[n];
    // the extension host defines these as accessors, so plain assignment is ignored
    Object.defineProperty(console, n, {
      configurable: true, enumerable: true, writable: true,
      value: (...args: any[]) => {
        if (lines.length < 500) { lines.push(...args.map(String).join(' ').split('\n')); }
        orig.apply(console, args);
      },
    });
  });
  return { lines, restore() { names.forEach((n, i) => Object.defineProperty(console, n, saved[i])); } };
}

suite('E2E: debugging', () => {
  let current: TestSession | undefined;
  let capture: ReturnType<typeof captureOutput> | undefined;

  setup(async () => {
    await resetSimulatorDefaults();
    capture = captureOutput();
  });
  teardown(async () => {
    capture?.restore(); capture = undefined;
    vscode.debug.removeBreakpoints(vscode.debug.breakpoints);
    try { await current?.stop(); } finally {
      current = undefined;
      await resetSimulatorDefaults();
    }
  });

  async function stopped(s: TestSession, reason: string) {
    return s.waitFor('stopped', b => b.reason === reason);
  }
  async function step(s: TestSession, request: 'next' | 'stepIn' | 'stepOut') {
    const seen = s.events.filter(e => e.event === 'stopped' && e.body.reason === 'step').length;
    await s.session.customRequest(request, { threadId: THREAD_ID });
    for (let i = 0; i < 600; i++) {
      if (s.events.filter(e => e.event === 'stopped' && e.body.reason === 'step').length > seen) { return; }
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`no step stop after ${request}; saw: ` + s.events.map(e => e.event + ':' + (e.body?.reason ?? '')).join(', '));
  }

  const CALL = [
    'li a0, 1',        // 1
    'jal ra, f',       // 2
    'li a1, 2',        // 3
    'li a0, 10',       // 4
    'ecall',           // 5
    'f:',              // 6
    'li t0, 5',        // 7
    'li t1, 6',        // 8
    'ret',             // 9
  ].join('\n') + '\n';

  test('examples that end on their own reach terminated', async function () {
    this.timeout(300000);
    const files = ['robot/robot.s', 'basicTrap/undefined_ecall.S', 'basicTrap/test_csr_insts.S'];
    for (const f of files) {
      const file = path.join(EXAMPLES, f);
      assert.ok(fs.existsSync(file), file);
      current = await startSession(file);
      await current.waitFor('terminated', undefined, 60000);
      await current.stop();
      current = undefined;
    }
  });

  test('print ecall writes its text', async function () {
    this.timeout(90000);
    // the example (clean-terminate) counts forever and starves the host, so its first lines run as a program that exits
    const source = fs.readFileSync(path.join(EXAMPLES, 'clean-terminate/test-clean-terminate.S'), 'utf8').split('\n').slice(0, 9).join('\n');
    assert.ok(source.includes('Hello World!'));
    current = await startSession(writeProgram(source + '\n    li a0, 10\n    ecall\n'));
    await current.waitFor('terminated');
    assert.ok(capture!.lines.some(l => l.includes('Hello World!')), 'got: ' + capture!.lines.join('|'));
  });

  test('breakpoint stops on its line', async function () {
    this.timeout(90000);
    const file = writeProgram(CALL);
    vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.file(file), new vscode.Position(2, 0)))]);
    current = await startSession(file);
    await stopped(current, 'breakpoint');
    assert.strictEqual((await stackTop(current)).line, 3);
  });

  test('next steps over a call', async function () {
    this.timeout(90000);
    current = await startSession(writeProgram(CALL), { stopOnEntry: true });
    await stopped(current, 'entry');
    await step(current, 'next');                          // li a0, 1
    assert.strictEqual((await stackTop(current)).line, 2);
    await step(current, 'next');                          // jal ra, f
    assert.strictEqual((await stackTop(current)).line, 3);
  });

  test('stepOut leaves the callee after the call', async function () {
    this.timeout(90000);
    current = await startSession(writeProgram(CALL), { stopOnEntry: true });
    await stopped(current, 'entry');
    await step(current, 'next');
    await step(current, 'stepIn');                        // into f
    assert.strictEqual((await stackTop(current)).line, 7);
    await step(current, 'stepOut');
    assert.strictEqual((await stackTop(current)).line, 3);
  });

  test('register shows the loaded value in decimal', async function () {
    this.timeout(90000);
    await cfg().update('variableFormat', 'decimal', vscode.ConfigurationTarget.Global);
    current = await startSession(writeProgram('li a0, 42\nli a1, 10\necall\n'), { stopOnEntry: true });
    await stopped(current, 'entry');
    await step(current, 'next');
    assert.strictEqual(await register(current, 'a0'), '42');
  });

  test('exit ecall with code 3 ends the session', async function () {
    this.timeout(90000);
    current = await startSession(writeProgram('li a0, 17\nli a1, 3\necall\n'));
    await current.waitFor('terminated');
    assert.ok(capture!.lines.includes('Exited with error code 3'), 'got: ' + capture!.lines.join('|'));
  });

  test('syntax error ends the session', async function () {
    this.timeout(90000);
    current = await startSession(writeProgram('this is not valid\n'));
    await current.waitFor('terminated');
    const lines = capture!.lines;
    assert.ok(lines.some(l => l.includes('AssemblerError: test.s:1: instruction with name this not found')), 'got: ' + lines.join('|'));
    assert.ok(!current.events.some(e => e.event === 'stopped'));
  });

  test('a program still terminates after the maxSteps limit hit', async function () {
    this.timeout(180000);
    await cfg().update('maxSteps', 50, vscode.ConfigurationTarget.Global);
    current = await startSession(writeProgram('main:\n  j main\n'));
    await current.waitFor('stopped', b => b.reason === 'step');
    await current.stop();
    current = undefined;
    await resetSimulatorDefaults();
    current = await startSession(writeProgram('li a0, 10\necall\n'));
    await current.waitFor('terminated');
  });
});
