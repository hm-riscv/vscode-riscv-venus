import * as assert from 'assert';
import * as vscode from 'vscode';
import { register, resetSimulatorDefaults, startSession, writeProgram, TestSession } from './helpers/session';

const pkg = require('../../../package.json');
// Venus knows .asciiz, not .asciz
const PROGRAM = '.data\nmsg: .asciiz "Hi!\\n"\n.text\nmain:\nla a0, msg\nli a0, 10\necall\n';

/** Sends `message` to the open Memory view (bundled extension) and returns the state it posted last. */
const hook = (message?: any): Thenable<any> => vscode.commands.executeCommand('riscv-venus.memoryTestHook', message);

suite('E2E: Memory view', () => {
  let s: TestSession | undefined;
  setup(async () => {
    await resetSimulatorDefaults();
    await vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`)!.activate();
  });
  teardown(async () => {
    await s?.stop();
    s = undefined;
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await resetSimulatorDefaults();
  });

  const rows = (m: any) => m.list.rows.filter((r: any) => r.addr !== undefined);
  const gaps = (m: any) => m.list.rows.filter((r: any) => r.gapFrom !== undefined);
  /** The free gap between the heap and the stack. */
  const freeGap = (m: any) => gaps(m).filter((g: any) => g.segment === 'free').sort((x: any, y: any) => y.gapTo - x.gapTo)[0];

  /** The first state a freshly opened view posts: after its page sent `ready`, without any message from the test. */
  async function firstState() {
    for (let i = 0; i < 100; i++) {
      const state = await hook();
      if (state.list) { return state; }
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('the Memory view posted no state');
  }

  async function step(s: TestSession) {
    const seen = s.events.filter(e => e.event === 'stopped' && e.body.reason === 'step').length;
    await s.session.customRequest('next', { threadId: 1 });
    for (let i = 0; i < 600 && s.events.filter(e => e.event === 'stopped' && e.body.reason === 'step').length === seen; i++) {
      await new Promise(r => setTimeout(r, 50));
    }
  }

  test('the list: width, labels, goto and the address range', async function () {
    this.timeout(90000);
    s = await startSession(writeProgram(PROGRAM), { stopOnEntry: true });
    await s.waitFor('stopped');
    await vscode.commands.executeCommand('riscv-venus.openMemory');

    const first = await firstState();
    assert.strictEqual(first.layout, 'new');
    assert.strictEqual(first.list.width, 4);
    assert.strictEqual(first.list.labels, false);
    assert.strictEqual(first.followSp, false);
    assert.ok(rows(first).every((r: any) => r.addr < 0x80000000 && r.labels.length === 0));
    assert.ok(gaps(first).every((g: any) => g.gapTo < 0x80000000));
    const msg = rows(first).find((r: any) => r.addr === 0x10000000);
    assert.deepStrictEqual(msg.bytes, [0x48, 0x69, 0x21, 0x0a]);
    assert.strictEqual(rows(first).filter((r: any) => r.sp).length, 1, 'one sp row');

    const one = await hook({ command: 'setWidth', width: 1 });
    assert.strictEqual(one.list.width, 1);
    assert.ok(rows(one).every((r: any) => r.bytes.length === 1));
    const three = await hook({ command: 'setWidth', width: 3 });
    assert.strictEqual(three.list.width, 1, 'width 3 is rejected');
    assert.deepStrictEqual(three.list, one.list);
    await hook({ command: 'setWidth', width: 4 });

    const labels = await hook({ command: 'labels', on: true });
    assert.strictEqual(labels.list.labels, true);
    assert.ok(rows(labels).find((r: any) => r.addr === 0x10000000).labels.includes('msg'));

    const go = await hook({ command: 'goto', text: 'msg' });
    assert.strictEqual(go.scrollTo, 0x10000000);
    assert.strictEqual(go.error, undefined);
    const bad = await hook({ command: 'goto', text: 'spp' });
    assert.match(bad.error, /spp/);
    assert.strictEqual(bad.scrollTo, undefined, 'an error does not jump');
    const high = await hook({ command: 'goto', text: '0x90000000' });
    assert.match(high.error, /0x80000000/);
    assert.strictEqual(high.scrollTo, undefined);

    const far = await hook({ command: 'goto', text: '0x40000000' });
    assert.strictEqual(far.scrollTo, 0x40000000);
    assert.ok(rows(far).some((r: any) => r.addr === 0x40000000), 'the target row is unfolded');
    assert.strictEqual(far.list.rows.length, labels.list.rows.length + 50 + 1, '50 rows around the target, the gap split in two');

    // at most 20 jump targets stay unfolded: the oldest fold again
    const target = (i: number) => 0x20000000 + i * 0x1000000;
    let last: any;
    for (let i = 0; i <= 20; i++) { last = await hook({ command: 'goto', text: '0x' + target(i).toString(16) }); }
    assert.ok(rows(last).some((r: any) => r.addr === target(20)));
    assert.ok(rows(last).some((r: any) => r.addr === target(1)), 'the 20 latest stay');
    assert.ok(!rows(last).some((r: any) => r.addr === target(0)), 'the oldest folded');
    assert.ok(!rows(last).some((r: any) => r.addr === 0x40000000), 'older ones folded');
  });

  test('only gaps under 100 bytes open, whole, and fold again; follow sp scrolls to sp at every stop', async function () {
    this.timeout(90000);
    // five zero words between a and b: a 20 byte zero gap in .data
    s = await startSession(writeProgram('.data\na: .word 1\n.word 0, 0, 0, 0, 0\nb: .word 2\n.text\nmain:\nli a0, 10\necall\n'), { stopOnEntry: true });
    await s.waitFor('stopped');
    await vscode.commands.executeCommand('riscv-venus.openMemory');

    const base = await firstState();
    const big = freeGap(base);
    const same = await hook({ command: 'unfold', gapFrom: big.gapFrom, gapTo: big.gapTo });
    assert.strictEqual(same.list.rows.length, base.list.rows.length, 'a large gap does not open');
    assert.deepStrictEqual(same.expanded, []);

    const small = gaps(base).find((g: any) => g.gapFrom === 0x10000004);
    assert.deepStrictEqual(small, { gapFrom: 0x10000004, gapTo: 0x10000017, segment: 'data' });
    const open = await hook({ command: 'unfold', gapFrom: small.gapFrom, gapTo: small.gapTo });
    assert.strictEqual(open.list.rows.length, base.list.rows.length + 4, 'the gap row becomes its 5 rows');
    assert.deepStrictEqual(rows(open).map((r: any) => r.addr).filter((a: number) => a > 0x10000000 && a < 0x10000018),
      [0x10000014, 0x10000010, 0x1000000c, 0x10000008, 0x10000004]);
    assert.deepStrictEqual(open.expanded, [{ from: 0x10000004, to: 0x10000017 }]);
    const closed = await hook({ command: 'unfold', gapFrom: small.gapFrom, gapTo: small.gapTo });
    assert.deepStrictEqual(closed.list.rows, base.list.rows, 'the second click folds it again');
    assert.deepStrictEqual(closed.expanded, []);

    const follow = await hook({ command: 'followSp', on: true });
    assert.strictEqual(follow.followSp, true);
    const sp = base.list.segments.sp;
    assert.strictEqual(follow.scrollTo, sp);
    await step(s);
    assert.strictEqual((await hook()).scrollTo, sp, 'a stop scrolls to sp');
  });

  test('a new session refreshes the open view at stop on entry and folds the gaps again', async function () {
    this.timeout(120000);
    s = await startSession(writeProgram(PROGRAM), { stopOnEntry: true });
    await s.waitFor('stopped');
    await vscode.commands.executeCommand('riscv-venus.openMemory');
    await hook({ command: 'labels', on: true });
    const first = await hook({ command: 'goto', text: '0x40000000' });
    assert.ok(rows(first).some((r: any) => r.labels.includes('msg')));
    assert.ok(rows(first).some((r: any) => r.segment === 'free'));
    await s.stop();
    s = await startSession(writeProgram('.data\nother: .word 7\n.text\nstart:\nli a0, 10\necall\n'), { stopOnEntry: true });
    await s.waitFor('stopped');
    const next = await hook();
    const labels = rows(next).flatMap((r: any) => r.labels);
    assert.ok(!labels.includes('msg'), 'no label of the previous program: ' + labels.join());
    assert.ok(labels.includes('other') || labels.includes('start'), 'labels of the new program: ' + labels.join());
    assert.ok(!rows(next).some((r: any) => r.segment === 'free'), 'unfolded intervals are cleared');
    assert.ok(!rows(next).some((r: any) => r.addr === 0x40000000), 'the goto interval is cleared');
  });

  test('the setting opens the classic view; the switch keeps the address and never writes the setting', async function () {
    this.timeout(90000);
    const cfg = () => vscode.workspace.getConfiguration('riscv-venus');
    // before the session: a configuration change stops a running session
    await cfg().update('memoryView.layout', 'classic', vscode.ConfigurationTarget.Global);
    s = await startSession(writeProgram(PROGRAM), { stopOnEntry: true });
    await s.waitFor('stopped');
    await vscode.commands.executeCommand('riscv-venus.openMemory');
    const before = cfg().inspect('memoryView.layout');

    const classic = await hook({ command: 'moveMemoryLocation', memAddress: '10000000' });
    assert.strictEqual(classic.layout, 'classic');
    assert.strictEqual(classic.lines[6].rowAddr, 0x10000000, 'hex without 0x jumps as before');
    assert.deepStrictEqual(classic.lines[6].bytes, ['48', '69', '21', '0A']);

    const model = await hook({ command: 'setLayout', layout: 'new' });
    assert.strictEqual(model.layout, 'new');
    assert.strictEqual(model.scrollTo, 0x10000000, 'address kept in the new view');
    // the page loads after the switch: its `ready` gets the jump again
    assert.strictEqual((await hook({ command: 'ready' })).scrollTo, 0x10000000);
    assert.ok(rows(model).some((r: any) => r.addr === 0x10000000));

    const back = await hook({ command: 'setLayout', layout: 'classic' });
    assert.strictEqual(back.layout, 'classic');
    assert.strictEqual(back.lines[6].rowAddr, 0x10000000, 'address kept back in the classic view');
    assert.deepStrictEqual(cfg().inspect('memoryView.layout'), before, 'the switch does not write the setting');
  });
  test('an edited data word is what the program loads; text stays read-only', async function () {
    this.timeout(90000);
    s = await startSession(writeProgram('.data\nv: .word 7\n.text\nmain:\nla t0, v\nlw a1, 0(t0)\nli a0, 10\necall\n'), { stopOnEntry: true });
    await s.waitFor('stopped');
    await vscode.commands.executeCommand('riscv-venus.openMemory');
    const first = await firstState();
    assert.strictEqual(first.editable, true, 'stopped on entry');

    const edited = await hook({ command: 'edit', addr: 0x10000000, kind: 'value', text: '0x12345678' });
    assert.deepStrictEqual(rows(edited).find((r: any) => r.addr === 0x10000000).bytes, [0x78, 0x56, 0x34, 0x12]);
    assert.strictEqual(edited.editError, undefined);
    await s.waitFor('memory', b => b.memoryReference === '0x10000000' && b.count === 4);
    const text = await hook({ command: 'edit', addr: 0, kind: 'bytes', text: '00 00 00 00' });
    assert.strictEqual(text.editError, 'The text segment is read-only.');
    assert.notDeepStrictEqual(rows(text).find((r: any) => r.addr === 0).bytes, [0, 0, 0, 0], 'the text segment is not written');

    for (let i = 0; i < 3; i++) { await step(s); } // auipc, addi, lw
    assert.match(await register(s, 'a1'), /12345678/i);
  });
});
