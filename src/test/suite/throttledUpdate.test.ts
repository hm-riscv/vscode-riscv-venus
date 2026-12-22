import * as assert from 'assert';
import { ThrottledUpdate } from '../../throttledUpdate';

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

suite('ThrottledUpdate', () => {
  test('coalesces many schedules into one send', async () => {
    let calls = 0;
    const t = new ThrottledUpdate(() => { calls++; });
    for (let i = 0; i < 1000; i++) { t.schedule(); }
    await wait(40);
    assert.strictEqual(calls, 1);
    t.dispose();
  });

  test('flush sends immediately and only once', async () => {
    let calls = 0;
    const t = new ThrottledUpdate(() => { calls++; });
    t.schedule();
    t.flush();
    assert.strictEqual(calls, 1);
    await wait(40);
    assert.strictEqual(calls, 1);
    t.dispose();
  });

  test('flush without schedule sends nothing', () => {
    let calls = 0;
    const t = new ThrottledUpdate(() => { calls++; });
    t.flush();
    assert.strictEqual(calls, 0);
    t.dispose();
  });

  test('schedule after a send schedules again', async () => {
    let calls = 0;
    const t = new ThrottledUpdate(() => { calls++; });
    t.schedule();
    await wait(40);
    t.schedule();
    await wait(40);
    assert.strictEqual(calls, 2);
    t.dispose();
  });

  test('dispose cancels pending send', async () => {
    let calls = 0;
    const t = new ThrottledUpdate(() => { calls++; });
    t.schedule();
    t.dispose();
    await wait(40);
    t.flush();
    assert.strictEqual(calls, 0);
  });
});
