import * as assert from 'assert';
import * as vscode from 'vscode';
import { resetSimulatorDefaults, startSession, writeProgram } from './helpers/session';

const pkg = require('../../../package.json');
const WAIT_MS = 45000;

suite('Phase 3', () => {
  setup(async () => {
    await resetSimulatorDefaults();
    await vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`)!.activate();
  });
  teardown(async () => {
    if (vscode.debug.activeDebugSession) { await vscode.debug.stopDebugging(vscode.debug.activeDebugSession); }
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await resetSimulatorDefaults();
  });

  test('debugFile starts the active riscv file', async function () {
    this.timeout(WAIT_MS + 15000);
    const file = writeProgram('li a0, 10\necall\n');
    const doc = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(doc);
    assert.strictEqual(doc.languageId, 'riscv');

    // clear the timer when the raced promise settles, so no 45 s timers outlive the test
    const withTimeout = <T>(p: Promise<T>, what: string) => {
      let timer: NodeJS.Timeout;
      const t = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('timeout waiting for ' + what)), WAIT_MS); });
      return Promise.race([p, t]).finally(() => clearTimeout(timer));
    };
    // both listeners exist before the command runs, so no event can be missed
    const started = new Promise<vscode.DebugSession>(res => {
      const d = vscode.debug.onDidStartDebugSession(s => { d.dispose(); res(s); });
    });
    let sessionId = '';
    const terminated = new Promise<void>(res => {
      const d = vscode.debug.onDidTerminateDebugSession(t => { if (t.id === sessionId) { d.dispose(); res(); } });
    });
    const result = vscode.commands.executeCommand('riscv-venus.debugFile');
    const s = await withTimeout(started, 'session start');
    sessionId = s.id;
    assert.strictEqual(s.type, 'venus');
    assert.strictEqual(s.configuration.stopOnEntry, false);
    assert.strictEqual(vscode.Uri.file(s.configuration.program).fsPath, doc.uri.fsPath);
    assert.strictEqual(await result, true);
    await withTimeout(terminated, 'session end');
  });

  test('debugFile without riscv editor starts nothing', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    assert.strictEqual(await vscode.commands.executeCommand('riscv-venus.debugFile'), false);
    assert.strictEqual(vscode.debug.activeDebugSession, undefined);
  });

  test('debugFile refuses an untitled riscv document', async () => {
    const doc = await vscode.workspace.openTextDocument({ language: 'riscv', content: 'li a0, 10\necall\n' });
    await vscode.window.showTextDocument(doc);
    assert.strictEqual(await vscode.commands.executeCommand('riscv-venus.debugFile'), false);
    assert.strictEqual(vscode.debug.activeDebugSession, undefined);
  });

  test('debugFile is in the editor run menu', () => {
    const menus = vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`)!.packageJSON.contributes.menus;
    const hit = (menus['editor/title/run'] as any[]).find(m => m.command === 'riscv-venus.debugFile');
    assert.ok(hit, 'missing from editor/title/run');
    assert.strictEqual(hit.when, 'resourceLangId == riscv');
  });

  const LED = 'li a0, 0x100\nli a1, 0\nli a2, 1\necall\n';
  const EXIT = 'li a0, 10\necall\n';
  const tabOpen = (label: string) =>
    (vscode.window as any).tabGroups.all.flatMap((g: any) => g.tabs).some((t: any) => t.label === label) as boolean;
  async function pollTab(label: string, open = true) {
    for (let i = 0; i < 100 && tabOpen(label) !== open; i++) { await new Promise(r => setTimeout(r, 200)); }
  }

  suite('views on ecall', () => {
    setup(() => vscode.commands.executeCommand('workbench.action.closeAllEditors'));

    test('LED ecall opens the LED Matrix', async function () {
      this.timeout(WAIT_MS + 30000);
      const s = await startSession(writeProgram(LED + EXIT));
      await s.waitFor('terminated');
      await pollTab('LED Matrix');
      assert.ok(tabOpen('LED Matrix'));
    });

    test('robot and seven segment ecalls open their views', async function () {
      this.timeout(2 * WAIT_MS + 30000);
      for (const [id, label] of [['0x110', 'Robot'], ['0x120', 'Seven Segment Board']]) {
        const s = await startSession(writeProgram(`li a0, ${id}\necall\n` + EXIT));
        await s.waitFor('terminated');
        await pollTab(label);
        assert.ok(tabOpen(label), label);
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      }
    });

    test('openViewsOnEcall=false keeps views closed', async function () {
      this.timeout(WAIT_MS + 30000);
      try {
        await vscode.workspace.getConfiguration('riscv-venus').update('openViewsOnEcall', false, vscode.ConfigurationTarget.Global);
        const s = await startSession(writeProgram(LED + EXIT));
        await s.waitFor('terminated');
        await new Promise(r => setTimeout(r, 1500)); // short negative-check wait
        assert.ok(!tabOpen('LED Matrix'));
      } finally { await resetSimulatorDefaults(); }
    });

    test('a closed view stays closed in the same session', async function () {
      this.timeout(WAIT_MS + 60000);
      // line 5 (the second ecall setup) carries the breakpoint, after the first ecall
      const file = writeProgram(LED + 'li a1, 1\n' + LED + EXIT);
      vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.file(file), new vscode.Position(4, 0)))]);
      const s = await startSession(file, { stopOnEntry: false });
      try {
        await s.waitFor('stopped');
        await pollTab('LED Matrix');
        assert.ok(tabOpen('LED Matrix'), 'opened by the first ecall');
        const tab = (vscode.window as any).tabGroups.all.flatMap((g: any) => g.tabs).find((t: any) => t.label === 'LED Matrix');
        await (vscode.window as any).tabGroups.close(tab);
        await s.session.customRequest('continue', { threadId: 1 });
        await s.waitFor('terminated');
        await new Promise(r => setTimeout(r, 1500)); // short negative-check wait
        assert.ok(!tabOpen('LED Matrix'));
      } finally { vscode.debug.removeBreakpoints(vscode.debug.breakpoints); await s.stop(); }
    });

    test('openViews still opens at start', async function () {
      this.timeout(WAIT_MS + 30000);
      const s = await startSession(writeProgram(EXIT), { openViews: ['Robot'], stopOnEntry: true });
      await s.waitFor('stopped');
      await pollTab('Robot');
      assert.ok(tabOpen('Robot'));
      await s.stop();
    });
  });

  suite('close terminal on edit', () => {
    const terminalOpen = () => vscode.window.terminals.some(t => t.name === 'Venus Terminal');
    async function pollTerminal(open: boolean) {
      for (let i = 0; i < 100 && terminalOpen() !== open; i++) { await new Promise(r => setTimeout(r, 200)); }
    }
    async function typeInto(doc: vscode.TextDocument) {
      const edit = new vscode.WorkspaceEdit();
      edit.insert(doc.uri, new vscode.Position(0, 0), '# x\n');
      assert.ok(await vscode.workspace.applyEdit(edit));
    }
    /** Runs a program to its end; the finished session leaves the Venus Terminal open. */
    async function runToEnd(file = writeProgram(EXIT)) {
      const s = await startSession(file);
      await s.waitFor('terminated');
      await s.stop(); // waits until VS Code ended the session, so the session flag is cleared
      await pollTerminal(true);
      assert.ok(terminalOpen(), 'terminal open after the run');
      return file;
    }
    const open = async (file: string) => vscode.workspace.openTextDocument(file);

    test('edit without session closes the terminal', async function () {
      this.timeout(WAIT_MS + 30000);
      const doc = await open(await runToEnd());
      await typeInto(doc);
      await pollTerminal(false);
      assert.ok(!terminalOpen());
    });

    test('edit while paused keeps the terminal', async function () {
      this.timeout(WAIT_MS + 30000);
      const file = writeProgram(EXIT);
      const s = await startSession(file, { stopOnEntry: true });
      try {
        await s.waitFor('stopped');
        await pollTerminal(true);
        assert.ok(terminalOpen(), 'terminal open while paused');
        await typeInto(await open(file));
        await new Promise(r => setTimeout(r, 3000)); // short negative-check wait
        assert.ok(terminalOpen());
      } finally { await s.stop(); }
    });

    test('edit in a non-riscv file keeps the terminal', async function () {
      this.timeout(WAIT_MS + 30000);
      await runToEnd();
      await typeInto(await open(writeProgram('hello\n', 'note.md')));
      await new Promise(r => setTimeout(r, 3000)); // short negative-check wait
      assert.ok(terminalOpen());
    });

    test('closeTerminalOnEdit=false keeps the terminal', async function () {
      this.timeout(WAIT_MS + 30000);
      try {
        await vscode.workspace.getConfiguration('riscv-venus').update('closeTerminalOnEdit', false, vscode.ConfigurationTarget.Global);
        const doc = await open(await runToEnd());
        await typeInto(doc);
        await new Promise(r => setTimeout(r, 3000)); // short negative-check wait
        assert.ok(terminalOpen());
      } finally { await resetSimulatorDefaults(); }
    });

    test('next start reopens the terminal', async function () {
      this.timeout(2 * WAIT_MS + 30000);
      const file = await runToEnd();
      await typeInto(await open(file));
      await pollTerminal(false);
      assert.ok(!terminalOpen());
      await runToEnd(file);
    });
  });
});
