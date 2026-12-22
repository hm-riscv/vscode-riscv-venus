import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { integerVariables, register, resetSimulatorDefaults, stackTop, startSession, TestSession, writeProgram } from './helpers/session';

const THREAD_ID = 1;
const EXAMPLES = path.resolve(__dirname, '../../../examples');
const cfg = () => vscode.workspace.getConfiguration('riscv-venus');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Sets an integer register through the DAP setVariable request, as the Variables view does. */
async function setRegister(s: TestSession, name: string, value: string) {
  const st = await s.session.customRequest('stackTrace', { threadId: THREAD_ID });
  const { scopes } = await s.session.customRequest('scopes', { frameId: st.stackFrames[0].id });
  const integer = scopes.find((x: any) => x.name === 'Integer');
  const { variables } = await s.session.customRequest('variables', { variablesReference: integer.variablesReference });
  const v = variables.find((x: any) => x.name.split(/[\s()]+/).includes(name));
  return s.session.customRequest('setVariable', { variablesReference: integer.variablesReference, name: v.name, value });
}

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

  test('a register format change while running does not pause the program', async function () {
    this.timeout(90000);
    current = await startSession(writeProgram('main:\n  j main\n'));
    await current.waitFor('initialized');
    await sleep(1000);                                    // let the run loop start
    const before = current.events.length;
    await cfg().update('variableFormat', 'decimal', vscode.ConfigurationTarget.Global);
    await sleep(2000);                                    // negative check: nothing may arrive
    const after = current.events.slice(before).map(e => e.event + ':' + (e.body?.reason ?? ''));
    assert.deepStrictEqual(after.filter(e => /^(stopped|invalidated|terminated)/.test(e)), [], 'got: ' + after.join(', '));
  });

  test('a register format change while stopped refreshes the variables in the new format', async function () {
    this.timeout(90000);
    current = await startSession(writeProgram('li a0, 65\nli a1, 10\necall\n'), { stopOnEntry: true });
    await stopped(current, 'entry');
    await step(current, 'next');
    assert.strictEqual(await register(current, 'a0'), '0x00000041');
    const stops = current.events.filter(e => e.event === 'stopped').length;
    const invalidated = current.waitFor('invalidated', b => (b.areas ?? []).includes('variables'), 20000);
    await cfg().update('variableFormat', 'binary', vscode.ConfigurationTarget.Global);
    await invalidated;
    assert.strictEqual(current.events.filter(e => e.event === 'stopped').length, stops, 'a format change must not send a stop');
    assert.strictEqual(await register(current, 'a0'), '1000001'.padStart(32, '0'));
  });

  test('setVariable parses the value in the current format', async function () {
    this.timeout(90000);
    current = await startSession(writeProgram('li a0, 65\nli a1, 10\necall\n'), { stopOnEntry: true });
    await stopped(current, 'entry');
    const cases: [string, string, string][] = [
      ['hex', '41', '0x00000041'],
      ['hex', '0x7f', '0x0000007F'],
      ['decimal', '-1', '-1'],
      ['unsigned', '4294967295', '4294967295'],
      ['binary', '101', '101'.padStart(32, '0')],
      ['binary', '0x3', '11'.padStart(32, '0')],
      ['ascii', 'A', '...A'],
      ['ascii', 'Hi!', '.Hi!'],
    ];
    const shown: string[] = [];
    for (const [format, input] of cases) {
      const invalidated = current.events.filter(e => e.event === 'invalidated').length;
      if (cfg().get('variableFormat') !== format) {
        await cfg().update('variableFormat', format, vscode.ConfigurationTarget.Global);
        await current.waitFor('invalidated', () => current!.events.filter(e => e.event === 'invalidated').length > invalidated, 20000);
      }
      await setRegister(current, 'a0', input);
      shown.push(await register(current, 'a0'));
    }
    assert.deepStrictEqual(shown, cases.map(c => c[2]));
    await assert.rejects(setRegister(current, 'a0', ''), /could not be interpreted/);   // empty input in ascii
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
  test('readMemory and writeMemory round trip; text and 0x80000000 up are refused or unreadable', async function () {
    this.timeout(90000);
    current = await startSession(writeProgram('.data\nv: .word 0x04030201\n.text\nla t0, v\nli a0, 10\necall\n'), { stopOnEntry: true });
    await stopped(current, 'entry');
    const read = (memoryReference: string, count: number, offset = 0) =>
      current!.session.customRequest('readMemory', { memoryReference, offset, count });

    const data = await read('0x10000000', 4);
    assert.deepStrictEqual([...Buffer.from(data.data, 'base64')], [1, 2, 3, 4]);
    const written = await current.session.customRequest('writeMemory', { memoryReference: '0x10000000', offset: 1, data: Buffer.from([0xaa, 0xbb]).toString('base64') });
    assert.strictEqual(written.bytesWritten, 2);
    await current.waitFor('memory', b => b.memoryReference === '0x10000001' && b.count === 2);
    assert.deepStrictEqual([...Buffer.from((await read('0x10000000', 4)).data, 'base64')], [1, 0xaa, 0xbb, 4]);

    await assert.rejects(Promise.resolve(current.session.customRequest('writeMemory', { memoryReference: '0x0', data: Buffer.from([0]).toString('base64') })), /text segment/);
    await assert.rejects(Promise.resolve(current.session.customRequest('writeMemory', { memoryReference: '0x7ffffffe', data: Buffer.from([0, 0, 0, 0]).toString('base64') })), /0x80000000/);

    const edge = await read('0x7ffffff0', 32);
    assert.strictEqual(Buffer.from(edge.data ?? '', 'base64').length, 16);
    assert.strictEqual(edge.unreadableBytes, 16);
    const above = await read('0x80000000', 8);
    assert.strictEqual(Buffer.from(above.data ?? '', 'base64').length, 0);
    assert.strictEqual(above.unreadableBytes, 8);

    const big = await read('0x10000000', 0x10001);
    assert.strictEqual(Buffer.from(big.data, 'base64').length, 0x10000, 'at most 64 KiB at once');
    assert.ok(!big.unreadableBytes, 'the rest is readable, the client asks again');
    for (const [ref, count] of [['', 4], ['0x10000000', -1], ['0x10000000', 1.5], ['nope', 4]] as const) {
      await assert.rejects(Promise.resolve(read(ref, count)), /Invalid/, `${ref} ${count}`);
    }
    await assert.rejects(Promise.resolve(current.session.customRequest('writeMemory', { memoryReference: '', data: 'AA==' })), /Invalid/);

    const sp = (await integerVariables(current)).find((v: any) => v.name.includes('(sp)')) as any;
    assert.strictEqual(sp.memoryReference, sp.value.toLowerCase(), 'the value as 0x%08x');
  });
});
