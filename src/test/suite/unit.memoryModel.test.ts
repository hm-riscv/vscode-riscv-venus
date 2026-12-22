import * as assert from 'assert';
import { buildMemoryList, ListGap, ListRow, MemoryList, MemorySource, parseAddress, parseEditBytes, parseEditValue, programLabels, unfoldAround, writeError } from '../../memoryui/memoryModel';

suite('Memory address parser', () => {
  const regs = { zero: 0, sp: 0x7ffffff0, a0: 0x10000000 };
  const labels = { msg: 0x10000000, main: 0 };
  const addr = (text: string) => parseAddress(text, regs, labels);

  test('hex, decimal, registers and labels', () => {
    assert.deepStrictEqual(addr('0x10'), { addr: 16 });
    assert.deepStrictEqual(addr('16'), { addr: 16 });
    assert.deepStrictEqual(addr('sp'), { addr: 0x7ffffff0 });
    assert.deepStrictEqual(addr('x2'), { addr: 0x7ffffff0 });
    assert.deepStrictEqual(addr(' msg+4 '), { addr: 0x10000004 });
    assert.deepStrictEqual(addr('0x10-4'), { addr: 12 });
    assert.deepStrictEqual(addr('sp + 8'), { addr: 0x7ffffff8 });
  });

  test('invalid input gives an error and no address', () => {
    const unknown = addr('spp');
    assert.ok('error' in unknown && unknown.error.includes('spp'), JSON.stringify(unknown));
    assert.ok('error' in addr(''));
    assert.ok('error' in addr('0x10 +'));
    assert.ok('error' in addr('main-4'));
    assert.ok('error' in addr('0xFFFFFFFF+1'));
    assert.deepStrictEqual(addr('0xFFFFFFFF'), { addr: 0xFFFFFFFF });
    for (const inherited of ['toString', '__proto__', 'valueOf+4']) { assert.ok('error' in addr(inherited), inherited); }
  });
});

suite('Memory edit parser', () => {
  const bytes = (r: { bytes: number[] } | { error: string }) => 'bytes' in r ? r.bytes : r.error;
  const fails = (r: { bytes: number[] } | { error: string }) => 'error' in r;

  test('decimal, negative, hex and a character, little endian at the row width', () => {
    assert.deepStrictEqual(bytes(parseEditValue('65', 1)), [65]);
    assert.deepStrictEqual(bytes(parseEditValue(' 65 ', 4)), [65, 0, 0, 0]);
    assert.deepStrictEqual(bytes(parseEditValue('-1', 1)), [0xff]);
    assert.deepStrictEqual(bytes(parseEditValue('-1', 2)), [0xff, 0xff]);
    assert.deepStrictEqual(bytes(parseEditValue('-1', 4)), [0xff, 0xff, 0xff, 0xff]);
    assert.deepStrictEqual(bytes(parseEditValue('0x41', 2)), [0x41, 0]);
    assert.deepStrictEqual(bytes(parseEditValue('0X12345678', 4)), [0x78, 0x56, 0x34, 0x12]);
    assert.deepStrictEqual(bytes(parseEditValue("'A'", 1)), [0x41]);
    assert.deepStrictEqual(bytes(parseEditValue("' '", 4)), [0x20, 0, 0, 0]);
    assert.deepStrictEqual(bytes(parseEditValue('4294967295', 4)), [0xff, 0xff, 0xff, 0xff]);
    assert.deepStrictEqual(bytes(parseEditValue('-2147483648', 4)), [0, 0, 0, 0x80]);
  });

  test('a value outside the width is refused, not truncated', () => {
    for (const [text, width] of [['256', 1], ['-129', 1], ['0x100', 1], ['65536', 2], ['-32769', 2], ['0x1_0000_0000', 4],
      ['0x100000000', 4], ['4294967296', 4], ['-2147483649', 4], ["'\u20ac'", 1]] as const) {
      const r = parseEditValue(text, width);
      assert.ok(fails(r), `${text} at ${width}: ${JSON.stringify(r)}`);
    }
    const r = parseEditValue('256', 1);
    assert.ok('error' in r && r.error.includes('256'), JSON.stringify(r));
  });

  test('bad value input gives an error', () => {
    for (const text of ['', ' ', 'abc', '0x', '-0x41', '1.5', '1e3', "'AB'", "''", "'A", '12a', '0b101']) {
      assert.ok(fails(parseEditValue(text, 4)), JSON.stringify(text));
    }
  });

  test('bytes: width hex bytes in memory order, with or without spaces', () => {
    assert.deepStrictEqual(bytes(parseEditBytes('48 69 21 0A', 4)), [0x48, 0x69, 0x21, 0x0a]);
    assert.deepStrictEqual(bytes(parseEditBytes('4869210A', 4)), [0x48, 0x69, 0x21, 0x0a]);
    assert.deepStrictEqual(bytes(parseEditBytes(' 4869 210a ', 4)), [0x48, 0x69, 0x21, 0x0a]);
    assert.deepStrictEqual(bytes(parseEditBytes('ff', 1)), [0xff]);
    assert.deepStrictEqual(bytes(parseEditBytes('00 80', 2)), [0, 0x80]);
  });

  test('bytes: a wrong count or bad hex gives an error', () => {
    for (const [text, width] of [['48 69 21', 4], ['48 69 21 0A 00', 4], ['4869210', 4], ['48 6 9', 2], ['', 1], ['GG', 1], ['0x48', 1], ['48 69', 1]] as const) {
      assert.ok(fails(parseEditBytes(text, width)), `${text} at ${width}`);
    }
    const r = parseEditBytes('48 69 21', 4);
    assert.ok('error' in r && r.error.includes('4'), JSON.stringify(r));
  });

  test('writeError refuses the text segment and 0x80000000 up', () => {
    const seg = { textBegin: 0, textEnd: 16, dataBegin: 0x10000000, dataEnd: 0x10000004, heapBegin: 0x10008000, heapEnd: 0x10008000, stackBegin: 0x7ffffff0 };
    assert.strictEqual(writeError(0x10000000, 4, seg), undefined);
    assert.strictEqual(writeError(16, 4, seg), undefined, 'right after the text');
    assert.strictEqual(writeError(0x7ffffffc, 4, seg), undefined);
    assert.ok(writeError(12, 4, seg)?.includes('text'));
    assert.ok(writeError(14, 4, seg)?.includes('text'), 'overlaps the end of the text');
    assert.ok(writeError(0x7ffffffe, 4, seg));
    assert.ok(writeError(0x80000000, 1, seg));
    assert.ok(writeError(-1, 1, seg));
    assert.ok(writeError(1.5, 1, seg));
  });
});

suite('Memory labels', () => {
  test('labels come from assembling the file again and are dropped when it no longer matches', () => {
    const text = '.data\nmsg: .asciiz "hi"\n.text\nmain:\n  la a0, msg\nloop:\n  j loop\n';
    const sizes = { textSize: 12, dataSize: 3 };
    assert.deepStrictEqual(programLabels(text, sizes), { msg: 0x10000000, main: 0, loop: 8 });
    assert.deepStrictEqual(programLabels(text + '  nop\n', sizes), {}, 'text size changed');
    assert.deepStrictEqual(programLabels(text + '  bogus a0\n', sizes), {}, 'assembler error');
  });

  test('labels are found in CRLF files', () => {
    const text = '.data\r\nmsg: .asciiz "hi"\r\n.text\r\nmain:\r\n  la a0, msg\r\nloop:\r\n  j loop\r\n';
    assert.deepStrictEqual(programLabels(text, { textSize: 12, dataSize: 3 }), { msg: 0x10000000, main: 0, loop: 8 });
  });
});

suite('Memory list', () => {
  const seg = { textBegin: 0, textEnd: 16, dataBegin: 0x10000000, dataEnd: 0x10000008, heapBegin: 0x10008000, heapEnd: 0x10008000, stackBegin: 0x7ffffff0 };
  const opts = { width: 4 as const, labels: true, unfolded: [] as { from: number; to: number }[] };

  function fakeSource(words: Record<number, number>, regs: Record<string, number> = {}, segments = seg): MemorySource {
    return {
      loadWord: a => words[a] ?? 0,
      regs: { zero: 0, sp: 0x7ffffff4, gp: 0x10008000, ...regs },
      pc: 0,
      labels: { main: 0, msg: 0x10000000 },
      segments,
      disasm: a => (a < seg.textEnd ? `inst@${a}` : undefined),
    };
  }
  const isRow = (r: MemoryList['rows'][number]): r is ListRow => 'addr' in r;
  const isGap = (r: MemoryList['rows'][number]): r is ListGap => 'gapFrom' in r;
  const rowsOf = (m: MemoryList) => m.rows.filter(isRow);
  /** Lowest address of a row or gap; headings have none. */
  const lowOf = (r: MemoryList['rows'][number]) => isRow(r) ? r.addr : isGap(r) ? r.gapFrom : undefined;
  const assertDescending = (m: MemoryList) => {
    const items = m.rows.filter(r => !('heading' in r));
    for (let i = 1; i < items.length; i++) {
      const top = isRow(items[i]) ? (items[i] as ListRow).addr + m.width - 1 : (items[i] as ListGap).gapTo;
      assert.ok(top < lowOf(items[i - 1])!, `item ${i} at ${top.toString(16)} is not below ${lowOf(items[i - 1])!.toString(16)}`);
    }
  };

  test('lists everything below 0x80000000 in descending order down to 0x0', () => {
    const m = buildMemoryList(fakeSource({ 0x7ffffff8: 9, 0x10000000: 1 }), opts);
    assertDescending(m);
    const items = m.rows.filter(r => !('heading' in r));
    assert.ok(isRow(items[0]) && items[0].addr < 0x80000000 && items[0].addr === 0x7ffffffc);
    assert.strictEqual(lowOf(items[items.length - 1]), 0);
    assert.ok(!m.truncated);
  });

  test('a heading comes before the first row of each segment, none for free space', () => {
    const m = buildMemoryList(fakeSource({ 0x10000000: 1 }), opts);
    const headings = m.rows.flatMap((r, i) => 'heading' in r ? [[r.heading, i] as const] : []);
    assert.deepStrictEqual(headings.map(h => h[0]), ['stack', 'data', 'text']);
    for (const [name, i] of headings) {
      const next = m.rows[i + 1];
      assert.ok(!('heading' in next) && next.segment === name, name);
      const prev = m.rows[i - 1];
      assert.ok(!prev || ('segment' in prev && prev.segment !== name), name);
    }
  });

  test('width 1, 2 and 4 give rows of that many bytes, aligned to the width', () => {
    const src = fakeSource({ 0x10000000: 0x64636261, 0x10000004: 0x01020304 });
    for (const width of [1, 2, 4] as const) {
      const rows = rowsOf(buildMemoryList(src, { ...opts, width }));
      assert.ok(rows.length > 0);
      for (const r of rows) {
        assert.strictEqual(r.bytes.length, width, `${width}`);
        assert.strictEqual(r.addr % width, 0, `${width}`);
      }
      const at = (a: number) => rows.find(r => r.addr === a)!;
      if (width === 1) { assert.deepStrictEqual([0, 1, 2, 3].map(i => at(0x10000000 + i).bytes[0]), [0x61, 0x62, 0x63, 0x64]); }
      if (width === 2) { assert.deepStrictEqual(at(0x10000002).bytes, [0x63, 0x64]); }
    }
    // an unaligned sp is in the row that contains it
    const odd = rowsOf(buildMemoryList(fakeSource({}, { sp: 0x7ffffff5 }), { ...opts, width: 2 })).filter(r => r.sp);
    assert.deepStrictEqual(odd.map(r => r.addr), [0x7ffffff4]);
  });

  test('disassembly only in text at width 4', () => {
    const src = fakeSource({ 0x10000000: 1 });
    const words = rowsOf(buildMemoryList(src, opts));
    assert.ok(words.filter(r => r.segment === 'text').every(r => r.disasm === `inst@${r.addr}`));
    assert.ok(words.filter(r => r.segment !== 'text').every(r => r.disasm === undefined));
    for (const width of [1, 2] as const) {
      assert.ok(rowsOf(buildMemoryList(src, { ...opts, width })).every(r => r.disasm === undefined), `${width}`);
    }
  });

  test('labels are empty when the label column is off', () => {
    const src = fakeSource({ 0x10000000: 1 });
    assert.deepStrictEqual(rowsOf(buildMemoryList(src, opts)).find(r => r.addr === 0x10000000)!.labels, ['msg']);
    assert.ok(rowsOf(buildMemoryList(src, { ...opts, labels: false })).every(r => r.labels.length === 0));
  });

  test('exactly one row is marked as sp and it contains sp', () => {
    for (const sp of [0x7ffffff4, 0x7ffffff6, 0x10000100, 0x40000000, 0]) {
      const marked = rowsOf(buildMemoryList(fakeSource({}, { sp }), opts)).filter(r => r.sp);
      assert.strictEqual(marked.length, 1, sp.toString(16));
      assert.ok(marked[0].addr <= sp && sp < marked[0].addr + 4, sp.toString(16));
    }
  });

  test('zero runs in data are data gaps, the space up to the stack is free', () => {
    const m = buildMemoryList(fakeSource({ 0x10000000: 7 }), opts);
    const gaps = m.rows.filter(isGap);
    assert.deepStrictEqual(gaps.find(g => g.segment === 'free' && g.gapTo === 0x7fffffef), { gapFrom: 0x10008000, gapTo: 0x7fffffef, segment: 'free' });
    assert.deepStrictEqual(gaps.find(g => g.segment === 'data'), { gapFrom: 0x10000004, gapTo: 0x10007fff, segment: 'data' });
  });

  test('a whole gap as unfolded interval lists all its rows', () => {
    const src = fakeSource({ 0x10000000: 7, 0x10000018: 9 }, {}, { ...seg, dataEnd: 0x1000001c });
    const gap = buildMemoryList(src, opts).rows.filter(isGap).find(g => g.segment === 'data' && g.gapTo < 0x10000018)!;
    assert.deepStrictEqual(gap, { gapFrom: 0x10000004, gapTo: 0x10000017, segment: 'data' });
    const m = buildMemoryList(src, { ...opts, unfolded: [{ from: gap.gapFrom, to: gap.gapTo }] });
    assertDescending(m);
    assert.deepStrictEqual(rowsOf(m).filter(r => r.addr > 0x10000000 && r.addr < 0x10000018).map(r => r.addr),
      [0x10000014, 0x10000010, 0x1000000c, 0x10000008, 0x10000004]);
    assert.ok(!m.rows.filter(isGap).some(g => g.gapFrom <= 0x10000017 && g.gapTo >= 0x10000004));
  });

  test('unfoldAround in the free gap shows 50 rows with a gap on each side', () => {
    assert.deepStrictEqual(unfoldAround(0x40000000, 4), { from: 0x40000000 - 100, to: 0x40000000 + 99 });
    assert.deepStrictEqual(unfoldAround(2, 4), { from: 0, to: 199 });
    assert.deepStrictEqual(unfoldAround(0x7fffffff, 4), { from: 0x80000000 - 200, to: 0x7fffffff });
    const m = buildMemoryList(fakeSource({}), { ...opts, unfolded: [unfoldAround(0x40000000, 4)] });
    assertDescending(m);
    const free = m.rows.filter(r => 'segment' in r && r.segment === 'free' && lowOf(r)! >= 0x10008000);
    assert.strictEqual(free.filter(isRow).length, 50);
    assert.deepStrictEqual(free.filter(isGap), [
      { gapFrom: 0x40000064, gapTo: 0x7fffffef, segment: 'free' },
      { gapFrom: 0x10008000, gapTo: 0x3fffff9b, segment: 'free' },
    ]);
    assert.ok(m.rows.length < 200, `${m.rows.length}`);
  });

  test('overlapping and duplicate intervals give no duplicate rows', () => {
    const a = unfoldAround(0x40000000, 4);
    const unfolded = [a, a, { from: a.from + 40, to: a.to + 400 }, { from: 0x10007f00, to: 0x10008100 }, { from: 0x7ffffff0, to: 0xffffffff }];
    for (const width of [1, 2, 4] as const) {
      const m = buildMemoryList(fakeSource({ 0x10000000: 7 }), { ...opts, width, unfolded });
      assertDescending(m);
      const addrs = rowsOf(m).map(r => r.addr);
      assert.strictEqual(new Set(addrs).size, addrs.length);
      assert.ok(addrs.every(x => x < 0x80000000));
    }
  });

  test('the walk reads a bounded number of words, the unscanned rest is a gap', () => {
    const cases: [string, Record<string, number>, typeof seg][] = [
      ['sp = 0', { sp: 0 }, seg],
      ['sp in .data', { sp: 0x10000100 }, seg],
      ['64 MB zero heap', {}, { ...seg, heapEnd: 0x10008000 + 0x4000000 }],
    ];
    for (const [name, regs, segments] of cases) {
      let calls = 0;
      const src = { ...fakeSource({}, regs, segments), loadWord: () => { calls++; return 0; } };
      const m = buildMemoryList(src, opts);
      // MAX_SCAN = 262144 words per segment (memoryModel.ts), plus the listed rows
      const bound = 262144 * 4 + 8193 * m.rows.length;
      assert.ok(calls <= bound, `${name}: ${calls} loadWord calls > ${bound}`);
      assertDescending(m);
      if (name.startsWith('64 MB')) {
        const rest = m.rows.filter(isGap).filter(g => g.unscanned);
        assert.deepStrictEqual(rest, [{ gapFrom: 0x10008000, gapTo: 0x10008000 + 0x4000000 - 0x100000 - 1, segment: 'heap', unscanned: true }]);
        assert.strictEqual(m.rows.filter(isGap).filter(g => g.segment === 'heap' && !g.unscanned).length, 1, 'the scanned zero part is one gap');
      }
    }
  });

  test('the list stops at 20,000 rows and says so', () => {
    const src = { ...fakeSource({}, {}, { ...seg, dataEnd: 0x10100000, heapBegin: 0x10100000, heapEnd: 0x10100000 }), loadWord: () => 1 };
    const m = buildMemoryList(src, opts);
    assert.ok(m.truncated);
    // past the cap only headings, gaps and always-shown rows follow
    assert.ok(m.rows.length <= 20010, String(m.rows.length));
  });

  test('changed compares the containing word with the last stop, seen records the listed words', () => {
    const src = fakeSource({ 0x10000000: 1, 0x10000004: 0x0201 });
    const prev = new Map([[0x10000000, 1], [0x10000004, 3]]);
    const seen = new Map<number, number>();
    const rows = rowsOf(buildMemoryList(src, { ...opts, width: 1 }, prev, seen));
    const at = (a: number) => rows.find(r => r.addr === a)!;
    assert.deepStrictEqual([0x10000000, 0x10000004, 0x10000005].map(a => at(a).changed), [false, true, true]);
    assert.strictEqual(seen.get(0x10000004), 0x0201);
    assert.strictEqual(seen.get(0x10000000), 1);
  });

  test('a store into a folded zero run is listed as changed at the next stop', () => {
    const seen = new Map<number, number>();
    const first = buildMemoryList(fakeSource({ 0x10000000: 7 }), opts, undefined, seen);
    assert.ok(!rowsOf(first).some(r => r.addr === 0x10000008), 'arr+4 folded at the first stop');
    const rows = rowsOf(buildMemoryList(fakeSource({ 0x10000000: 7, 0x10000008: 7 }), opts, seen));
    assert.deepStrictEqual(rows.filter(r => r.segment === 'data').map(r => [r.addr, r.changed]), [[0x10000008, true], [0x10000004, false], [0x10000000, false]]);
  });

  test('a word cleared to zero stays listed as changed instead of folding', () => {
    const seen = new Map<number, number>();
    buildMemoryList(fakeSource({ 0x10000000: 7, 0x10000010: 5 }), opts, undefined, seen);
    assert.strictEqual(seen.get(0x10000010), 5);
    const m = buildMemoryList(fakeSource({ 0x10000000: 7 }), opts, seen);
    const cleared = rowsOf(m).find(r => r.addr === 0x10000010);
    assert.ok(cleared && cleared.changed && cleared.bytes.every(b => b === 0));
    assertDescending(m);
  });

  test('after the 20,000 cap headings, sp, labels and jump targets are still listed', () => {
    // a full stack of nonzero words down to sp fills the list on its own
    const src = { ...fakeSource({}, { sp: 0x7ff00000 }), loadWord: () => 1 };
    let calls = 0;
    const counted = { ...src, loadWord: () => { calls++; return 1; } };
    const m = buildMemoryList(counted, { ...opts, unfolded: [unfoldAround(8, 4)] });
    assert.ok(m.truncated);
    assertDescending(m);
    assert.ok(m.rows.length <= 20000 + 100, String(m.rows.length));
    assert.ok(rowsOf(m).some(r => r.sp && r.addr === 0x7ff00000), 'sp row');
    assert.ok(rowsOf(m).some(r => r.addr === 0x10000000 && r.labels.includes('msg')), 'label row');
    assert.ok(rowsOf(m).some(r => r.addr === 8), 'jump target in text');
    assert.deepStrictEqual(m.rows.filter(r => 'heading' in r).map(r => (r as { heading: string }).heading), ['stack', 'data', 'text']);
    m.rows.forEach((r, i) => { if ('heading' in r) { assert.ok(m.rows[i + 1] && !('heading' in m.rows[i + 1]), `heading ${i} has an item`); } });
    assert.ok(calls < 20000 + 1000, `${calls} loadWord calls after the cap`);
  });

  test('one zero gap per run at every width, however long the run', () => {
    // the default data tail: the zero bytes after the 7 up to the heap
    for (const width of [1, 2, 4] as const) {
      const m = buildMemoryList(fakeSource({ 0x10000000: 7 }), { ...opts, width });
      assert.deepStrictEqual(m.rows.filter(isGap).filter(g => g.segment === 'data'), [{ gapFrom: 0x10000000 + width, gapTo: 0x10007fff, segment: 'data' }], `width ${width}`);
    }
    // a 1 MB .space: one gap, not 32 stacked ones
    const big = { ...seg, dataEnd: 0x10100004, heapBegin: 0x10100004, heapEnd: 0x10100004 };
    const m = buildMemoryList(fakeSource({ 0x10000000: 7 }, {}, big), { ...opts, width: 1 });
    assert.strictEqual(m.rows.filter(isGap).filter(g => g.segment === 'data' && !g.unscanned).length, 1);
    assertDescending(m);
  });

  test('other widths are rejected', () => {
    assert.throws(() => buildMemoryList(fakeSource({}), { ...opts, width: 8 as unknown as 4 }));
  });
});
