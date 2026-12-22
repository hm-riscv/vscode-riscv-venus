import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { VenusRuntime, VenusSettings as VenusSettingsType } from '../../venusRuntime';
import { toPosixPath } from '../../venusHelpers';

// Loaded in suiteSetup, see loadVenus().
let simulator: typeof import('../../runtime/riscvSimulator');
let venusSettingsCtor: typeof import('../../venusRuntime').VenusSettings;
let instructionsPerSlice: typeof import('../../venusRuntime').instructionsPerSlice;
let sliceShouldStop: typeof import('../../venusRuntime').sliceShouldStop;
let venusRuntimeCtor: typeof import('../../venusRuntime').VenusRuntime;

// The Venus driver schedules an init timer (5 ms) when first loaded and that timer throws a
// ClassCastException (no real DOM here). Left alone it fires during the test run and mocha reports
// "Uncaught error outside test suite". Absorb exactly that one error while we load it.
async function loadVenus() {
  const listeners = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  const seen: Error[] = [];
  const swallow = (e: Error) => { seen.push(e); };
  process.on('uncaughtException', swallow);
  try {
    simulator = require('../../runtime/riscvSimulator');
    ({ VenusSettings: venusSettingsCtor, VenusRuntime: venusRuntimeCtor, instructionsPerSlice, sliceShouldStop } = require('../../venusRuntime'));
    // wait for the init-timer error (up to ~1 s); this Pi can be slow
    for (let i = 0; i < 40 && seen.length === 0; i++) { await new Promise(r => setTimeout(r, 25)); }
  } finally {
    process.removeListener('uncaughtException', swallow);
    listeners.forEach(l => process.on('uncaughtException', l));
  }
  const unexpected = seen.filter(e => !/ClassCastException/.test(String(e && (e as any).message || e) + String(e && e.constructor && e.constructor.name)));
  assert.deepStrictEqual(unexpected, []);
}

// Inline instead of a data file: loadProgram writes a temp file anyway, and src/test stays out of the .vsix.
const CALLS = [
  'main:',              // 1
  '    jal ra, f',      // 2
  '    la t0, h',       // 3 (two instructions)
  '    jalr ra, 0(t0)', // 4
  '    li a0, 10',      // 5
  '    ecall',          // 6
  'f:',                 // 7
  '    addi sp, sp, -4',// 8
  '    sw ra, 0(sp)',   // 9
  '    jal ra, g',      // 10
  '    lw ra, 0(sp)',   // 11
  '    addi sp, sp, 4', // 12
  '    ret',            // 13
  'g:',                 // 14
  '    ret',            // 15
  'h:',                 // 16
  '    ret',            // 17
  ''].join('\n');

let lastFile = '';

async function loadProgram(source: string, settings: Partial<VenusSettingsType> = {}): Promise<VenusRuntime> {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'venus-')), 'test.s');
  fs.writeFileSync(file, source);
  lastFile = file;
  const rt = new venusRuntimeCtor();
  // the simulator settings are global, so always set mutableText explicitly
  rt.assemble(file, 'test.s', Object.assign(new venusSettingsCtor(), { mutableText: false }, settings));
  return rt;
}

function nextEvent(rt: VenusRuntime, ...names: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timeout waiting for ' + names)); }, 25000);
    const handlers = names.map(n => [n, () => { off(); resolve(n); }] as const);
    const off = () => { clearTimeout(timer); handlers.forEach(([n, h]) => rt.removeListener(n, h)); };
    handlers.forEach(([n, h]) => rt.once(n, h));
  });
}

const LOOP = ['main:', '    li t0, 20000', 'loop:', '    addi t0, t0, -1', '    bne t0, x0, loop', '    li a0, 10', '    ecall', ''].join('\n');
const ENDLESS = 'main:\n    j main\n';

const topLine = (rt: VenusRuntime) => rt.stack(0, 0).frames[0].line;

suite('VenusRuntime call stack', () => {
  suiteSetup(async function () { this.timeout(30000); await loadVenus(); });

  test('table basicCode equals disassembly for every instruction', async () => {
    const rt = await loadProgram(CALLS);
    const table = rt.getPcToAssemblyLine();
    let checked = 0;
    for (let i = 0; i < 200 && !simulator.driver.isFinished(); i++) {
      const pc = simulator.driver.sim.getPC();
      const entry = table.get(pc);
      assert.ok(entry, 'pc ' + pc + ' missing from table');
      assert.strictEqual(entry!.basicCode, simulator.driver.getCurrentInstruction().basicCode);
      checked++;
      rt.step();
    }
    assert.ok(checked === 14, 'only checked ' + checked);
  });

  test('stack frames match reference', async () => {
    const rt = await loadProgram(CALLS);
    rt.start(true);
    const seen: any[] = [];
    for (let i = 0; i < 200 && !simulator.driver.isFinished(); i++) {
      rt.step();
      seen.push(rt.stack(0, 0).frames.map(f => [f.name, f.line]));
    }
    assert.deepStrictEqual(seen, EXPECTED);
  });

  test('stepOver a jal stops after the call returns', async () => {
    const rt = await loadProgram(CALLS);
    rt.start(true);
    assert.strictEqual(topLine(rt), 2);
    const done = nextEvent(rt, 'stopOnStep', 'end');
    rt.stepOver();
    assert.strictEqual(await done, 'stopOnStep');
    assert.strictEqual(topLine(rt), 3);
  });

  test('stepOut returns to caller', async () => {
    const rt = await loadProgram(CALLS);
    rt.start(true);
    for (let i = 0; i < 4; i++) { rt.step(); }
    assert.strictEqual(topLine(rt), 15); // inside g
    const done = nextEvent(rt, 'stopOnStep', 'end');
    rt.stepOut();
    assert.strictEqual(await done, 'stopOnStep');
    assert.strictEqual(topLine(rt), 11); // after jal ra, g in f
  });

  test('falls back to disassembly when mutableText is on', async () => {
    const count = async (mutableText: boolean) => {
      const rt = await loadProgram(CALLS, { mutableText });
      rt.start(true);
      const driver: any = simulator.driver;
      const orig = driver.getCurrentInstruction;
      let n = 0;
      driver.getCurrentInstruction = function (this: any, ...a: any[]) { n++; return orig.apply(this, a); };
      try { rt.step(); } finally { driver.getCurrentInstruction = orig; }
      return n;
    };
    assert.ok(await count(true) >= 1);
    assert.strictEqual(await count(false), 0);
  });
});
const EXPECTED: any[] = [[["addi x2 x2 -4",8],["jal x1 24",2]],[["sw x1 0(x2)",9],["jal x1 24",2]],[["jal x1 16",10],["jal x1 24",2]],[["jalr x0 x1 0",15],["jal x1 16",10],["jal x1 24",2]],[["lw x1 0(x2)",11],["jal x1 24",2]],[["addi x2 x2 4",12],["jal x1 24",2]],[["jalr x0 x1 0",13],["jal x1 24",2]],[["auipc x5 0",3]],[["addi x5 x5 48",3]],[["jalr x1 x5 0",4]],[["jalr x0 x1 0",17],["jalr x1 x5 0",4]],[["addi x10 x0 10",5]],[["ecall",6]],[["error",0]]];

suite('VenusRuntime run loop', () => {
  suiteSetup(async function () { this.timeout(30000); await loadVenus(); });

  test('instructionsPerSlice', () => {
    assert.strictEqual(instructionsPerSlice(0), Infinity);
    assert.strictEqual(instructionsPerSlice(-5), Infinity);
    assert.strictEqual(instructionsPerSlice(10000), 100);
    assert.strictEqual(instructionsPerSlice(50), 1);
    assert.strictEqual(instructionsPerSlice(250000), 2500);
  });

  test('limited mode is not cut by the time budget', () => {
    assert.strictEqual(sliceShouldStop(50, 30, 10000), false);
    assert.strictEqual(sliceShouldStop(100, 1, 10000), true);
    assert.strictEqual(sliceShouldStop(64, 9, 0), true);
    assert.strictEqual(sliceShouldStop(64, 2, 0), false);
    assert.strictEqual(sliceShouldStop(65, 100, 0), false);
  });

  test('unlimited run reaches end', async function () {
    this.timeout(30000);
    const rt = await loadProgram(LOOP, { maxInstructionsPerSecond: 0, maxSteps: -1 });
    const done = nextEvent(rt, 'end');
    rt.start(false);
    assert.strictEqual(await done, 'end');
  });

  test('limited run reaches end', async function () {
    this.timeout(30000);
    const rt = await loadProgram(LOOP, { maxInstructionsPerSecond: 10000, maxSteps: -1 });
    const done = nextEvent(rt, 'end');
    rt.start(false);
    assert.strictEqual(await done, 'end');
  });

  test('pause stops an unlimited run', async () => {
    const rt = await loadProgram(ENDLESS, { maxInstructionsPerSecond: 0, maxSteps: -1 });
    rt.start(false);
    await new Promise(r => setTimeout(r, 200));
    const paused = nextEvent(rt, 'stopOnStep');
    rt.run();
    assert.strictEqual(await paused, 'stopOnStep');
  });

  test('breakpoint in loop stops at it', async () => {
    const rt = await loadProgram(LOOP, { maxInstructionsPerSecond: 0, maxSteps: -1 });
    // the runtime keys breakpoints by POSIX path, like setBreakPointsRequest in venusDebug.ts
    rt.setBreakPoint(toPosixPath(lastFile), 4);
    const hit = nextEvent(rt, 'stopOnBreakpoint', 'end');
    rt.start(false);
    assert.strictEqual(await hit, 'stopOnBreakpoint');
    assert.strictEqual(topLine(rt), 4);
  });

  test('maxSteps still stops an endless loop', async function () {
    this.timeout(30000);
    const rt = await loadProgram(ENDLESS, { maxInstructionsPerSecond: 0, maxSteps: 5000 });
    try {
      const done = nextEvent(rt, 'end', 'stopOnStep');
      rt.start(false);
      // the step-limit error ends the run via runEnd(), which reports a stop, as before
      assert.strictEqual(await done, 'stopOnStep');
    } finally {
      await loadProgram(ENDLESS, { maxSteps: -1 }); // simulator settings are global
    }
  });
});
