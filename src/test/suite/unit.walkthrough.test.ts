import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

const pkg = require('../../../package.json');
const root = path.resolve(__dirname, '../../..');
const steps: { id: string, description: string, media: { markdown: string } }[] = (pkg.contributes.walkthroughs || [])[0]?.steps || [];

suite('Walkthrough', () => {
  test('walkthrough has five steps with existing files', () => {
    assert.strictEqual(pkg.contributes.walkthroughs.length, 1);
    assert.strictEqual(pkg.contributes.walkthroughs[0].id, 'gettingStarted');
    assert.strictEqual(steps.length, 5);
    for (const s of steps) {
      assert.ok(fs.existsSync(path.join(root, s.media.markdown)), `missing ${s.media.markdown}`);
    }
  });

  test('every command link points to a known command', async () => {
    const known = await vscode.commands.getCommands(true);
    const ids = steps.flatMap(s => [...s.description.matchAll(/command:([\w.-]+)/g)].map(m => m[1]));
    assert.ok(ids.length > 0);
    for (const id of ids) {
      assert.ok(known.includes(id), `unknown command ${id}`);
    }
  });

  test('walkthrough files ship with the extension', () => {
    for (const s of steps) {
      assert.ok(s.media.markdown.startsWith('src/documentation/'), s.media.markdown);
    }
  });
});
