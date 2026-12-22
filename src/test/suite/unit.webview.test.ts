import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { makeNonce, renderWebviewHtml } from '../../webview/venusWebviewPanel';
import { startSession, writeProgram } from './helpers/session';

const values = { scriptSrc: 's.js', styleSrc: 's.css', cspSource: 'vscode-resource:', nonce: 'abc' };
const root = path.resolve(__dirname, '../../..');

suite('Unit: webview', () => {
  test('renderWebviewHtml adds CSP with nonce', () => {
    const html = renderWebviewHtml('<html><head><title>X</title></head><body><script src="${scriptSrc}"></script></body></html>', values);
    assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src vscode-resource: data:; style-src vscode-resource: 'unsafe-inline'; script-src 'nonce-abc';">`));
    assert.ok(html.includes('<script nonce="abc" src="s.js">'));
    assert.ok(!html.includes('${'));
    assert.ok(html.indexOf('<meta http-equiv') < html.indexOf('<title>'), 'CSP comes first in head');
  });

  test('every script gets the nonce', () => {
    const html = renderWebviewHtml('<html><head></head><body><script src="a.js"></script><script>1</script></body></html>', values);
    assert.strictEqual(html.match(/<script nonce="abc"/g)?.length, 2);
  });

  test('makeNonce', () => {
    const a = makeNonce(), b = makeNonce();
    assert.notStrictEqual(a, b);
    assert.match(a, /^[A-Za-z0-9]{32}$/);
    assert.match(b, /^[A-Za-z0-9]{32}$/);
  });

  test('LED matrix template is titled LED Matrix', () => {
    const html = fs.readFileSync(path.join(root, 'src/ledmatrix/venusLedMatrixUI.html'), 'utf8');
    assert.ok(html.includes('<title>LED Matrix</title>'));
    assert.ok(!html.includes('Cat Coding'));
  });

  test('views use theme variables', () => {
    for (const f of ['ledmatrix/venusLedMatrixUI.css', 'robot/venusRobotUI.css', 'sevensegboard/venusSevenSegBoardUI.css', 'memoryui/memoryNew.css', 'memoryui/memoryClassic.css']) {
      const css = fs.readFileSync(path.join(root, 'src', f), 'utf8');
      assert.match(css, /background[^;]*var\(--vscode-/, f);
      assert.match(css, /[^-]color:\s*var\(--vscode-/, f);
    }
  });

  test('LED off colour is not black', () => {
    const js = fs.readFileSync(path.join(root, 'src/ledmatrix/venusLedMatrixUI.js'), 'utf8');
    const offColor = js.match(/static offColor\s*=\s*`([^`]+)`/)![1];
    const body = js.match(/function ledFill[\s\S]*?\r?\n}\r?\n/)![0];
    const ledFill = new Function('LedMatrix', `${body}; return ledFill;`)({ offColor });
    assert.notStrictEqual(ledFill(0), '#000000');
    assert.strictEqual(ledFill(0), offColor);
    assert.strictEqual(ledFill(0xff0000), '#ff0000');
    const robot = fs.readFileSync(path.join(root, 'src/robot/venusRobotUI.js'), 'utf8');
    assert.doesNotMatch(robot, /offColor\s*=\s*"(#0+|black)"/i);
    const html = fs.readFileSync(path.join(root, 'src/robot/venusRobotUI.html'), 'utf8');
    assert.ok(!/fill:\s*#000000/.test(html.match(/<rect[^>]*id="bg"[^>]*>/)![0]), 'robot #bg is not black');
  });

  test('views use no inline event handlers (blocked by CSP)', () => {
    const scanned: string[] = [];
    for (const dir of ['ledmatrix', 'robot', 'sevensegboard', 'memoryui']) {
      for (const f of fs.readdirSync(path.join(root, 'src', dir)).filter(n => /\.(js|html|svg)$/.test(n))) {
        const text = fs.readFileSync(path.join(root, 'src', dir, f), 'utf8');
        assert.doesNotMatch(text, /\son[a-z]+\s*=\s*["']|setAttribute\(\s*["']on/i, `${dir}/${f}`);
        scanned.push(`${dir}/${f}`);
      }
    }
    for (const f of ['memoryNew.html', 'memoryNew.js', 'memoryClassic.html', 'memoryClassic.js']) { assert.ok(scanned.includes(`memoryui/${f}`), scanned.join()); }
  });

  test('LED matrix reopens with its state', async function () {
    this.timeout(90000);
    const tabs = () => (vscode.window as any).tabGroups.all.flatMap((g: any) => g.tabs).filter((t: any) => t.label === 'LED Matrix');
    const until = async (n: number) => { for (let i = 0; i < 100 && tabs().length !== n; i++) { await new Promise(r => setTimeout(r, 200)); } };
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const s = await startSession(writeProgram('li a0, 0x100\nli a1, 0\nli a2, 1\necall\nli a0, 10\necall\n'));
    await s.waitFor('terminated');
    await s.stop();
    await until(1);
    await (vscode.window as any).tabGroups.close(tabs());
    await until(0);
    assert.strictEqual(tabs().length, 0);
    await vscode.commands.executeCommand('riscv-venus.openLedMatrixUI');
    await vscode.commands.executeCommand('riscv-venus.openLedMatrixUI');
    await until(1);
    assert.strictEqual(tabs().length, 1);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('memory value and ASCII columns: unsigned number and hexdump -C characters', () => {
    const js = fs.readFileSync(path.join(root, 'src/memoryui/memoryNew.js'), 'utf8');
    const pick = (name: string) => js.match(new RegExp(`const ${name} = .*`))![0];
    const { value, ascii } = new Function(`${pick('printable')}\n${pick('value')}\n${pick('ascii')}; return { value, ascii };`)();
    assert.strictEqual(value([0x48, 0x69, 0x21, 0x0a]), '169961800');
    assert.strictEqual(ascii([0x48, 0x69, 0x21, 0x0a]), 'Hi!.');
    assert.strictEqual(value([0x41, 0, 0, 0]), '65', '.word 65 is a number');
    assert.strictEqual(ascii([0x41, 0, 0, 0]), 'A...');
    assert.strictEqual(value([0xff, 0xff, 0xff, 0xff]), '4294967295', 'no signed suffix');
    assert.strictEqual(ascii([0xff, 0xff, 0xff, 0xff]), '....');
    assert.strictEqual(value([0xfe, 0xff]), '65534');
    assert.strictEqual(ascii([0x41]), 'A');
    assert.strictEqual(value([0x80]), '128');
  });

  test('extra template values are substituted', () => {
    const html = renderWebviewHtml('<html><head></head><body>${svgSource}<script src="${scriptSrc}"></script></body></html>', values, { svgSource: '<svg></svg>' });
    assert.ok(html.includes('<svg></svg>'));
    assert.ok(!html.includes('${'));
  });

  test('robot, seven segment and memory templates render with CSP', () => {
    for (const f of ['robot/venusRobotUI.html', 'sevensegboard/venusSevenSegBoardUI.html', 'memoryui/memoryNew.html', 'memoryui/memoryClassic.html']) {
      const html = renderWebviewHtml(fs.readFileSync(path.join(root, 'src', f), 'utf8'), values, { svgSource: '<svg></svg>' });
      assert.ok(html.includes('Content-Security-Policy'), f);
      const scripts = html.match(/<script[\s>]/g)?.length ?? 0;
      assert.ok(scripts > 0 && html.match(/<script nonce="abc"/g)?.length === scripts, f);
      assert.ok(!html.includes('${'), f);
    }
  });

  for (const [label, command] of [['Robot', 'riscv-venus.openRobotUI'], ['Seven Segment Board', 'riscv-venus.openSevenSegBoardUI']]) {
    test(`${label} reopens as one tab`, async function () {
      const tabs = () => (vscode.window as any).tabGroups.all.flatMap((g: any) => g.tabs).filter((t: any) => t.label === label);
      const until = async (n: number) => { for (let i = 0; i < 100 && tabs().length !== n; i++) { await new Promise(r => setTimeout(r, 200)); } };
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      await vscode.commands.executeCommand(command);
      await until(1);
      await (vscode.window as any).tabGroups.close(tabs());
      await until(0);
      assert.strictEqual(tabs().length, 0);
      await vscode.commands.executeCommand(command);
      await vscode.commands.executeCommand(command);
      await until(1);
      assert.strictEqual(tabs().length, 1);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    });
  }
});
