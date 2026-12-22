import * as assert from 'assert';
import * as vscode from 'vscode';
import { VenusMenuProvider } from '../../menu/venusMenu';

suite('VenusMenuProvider', () => {
  test('root items have icons and Views is expanded', async () => {
    const p = new VenusMenuProvider();
    const root = await p.getChildren();
    const views = root.find(i => i.label === 'Views')!;
    assert.strictEqual(views.collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
    root.forEach(i => assert.ok(i.iconPath instanceof vscode.ThemeIcon, i.label));
  });

  test('Views lists Terminal and every view has an icon', async () => {
    const p = new VenusMenuProvider();
    const views = (await p.getChildren()).find(i => i.label === 'Views')!;
    const children = await p.getChildren(views);
    assert.ok(children.some(c => c.label === 'Terminal' && c.command?.command === 'riscv-venus.openTerminal'));
    children.forEach(c => assert.ok(c.iconPath instanceof vscode.ThemeIcon, c.label));
  });
});
