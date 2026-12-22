import * as fs from 'fs';

/** Pure data layer of the Memory view: the extension builds this model, the webview only formats it. */

export type Segment = 'text' | 'data' | 'heap' | 'stack' | 'free';

export interface Segments { textBegin: number; textEnd: number; dataBegin: number; dataEnd: number; heapBegin: number; heapEnd: number; stackBegin: number; }

export interface MemorySource {
	/** 32-bit word at `addr` (any sign; the model reads it as unsigned little endian). */
	loadWord(addr: number): number;
	regs: Record<string, number>;
	pc: number;
	labels: Record<string, number>;
	segments: Segments;
	disasm(addr: number): string | undefined;
}

export const ABI_NAMES = ['zero', 'ra', 'sp', 'gp', 'tp', 't0', 't1', 't2', 's0', 's1', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5',
	'a6', 'a7', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10', 's11', 't3', 't4', 't5', 't6'];

const MAX_ADDR = 0xFFFFFFFF;
/** Most empty words of data, heap or stack read in one run; a longer run continues into the same gap row. */
const MAX_RUN = 8192;
const NUM = '0[xX][0-9a-fA-F]+|\\d+';
const ADDRESS = new RegExp(`^\\s*([A-Za-z_.$][\\w.$]*|${NUM})\\s*(?:([+-])\\s*(${NUM}))?\\s*$`);

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** Parses `0x…`, decimal, a register (`sp`, `x2`, `fp`), a label, each optionally followed by `+`/`-` a number. */
export function parseAddress(text: string, regs: Record<string, number>, labels: Record<string, number>): { addr: number } | { error: string } {
	if (!text.trim()) { return { error: 'Enter an address, a register or a label.' }; }
	const m = ADDRESS.exec(text);
	if (!m) { return { error: `Invalid address: ${text.trim()}` }; }
	const [, base, sign, offset] = m;
	let value: number | undefined;
	if (/^\d|^0[xX]/.test(base)) {
		value = Number(base);
	} else {
		const xReg = /^x(\d+)$/.exec(base);
		const reg = xReg ? ABI_NAMES[Number(xReg[1])] : base === 'fp' ? 's0' : base;
		value = reg !== undefined && own(regs, reg) ? regs[reg] >>> 0
			: own(labels, base) ? labels[base] : undefined;
		if (value === undefined) { return { error: `Unknown register or label: ${base}` }; }
	}
	if (sign) { value += (sign === '+' ? 1 : -1) * Number(offset); }
	if (!Number.isFinite(value) || value < 0 || value > MAX_ADDR) { return { error: `Address out of range: ${text.trim()}` }; }
	return { addr: value };
}

type Parsed = { bytes: number[] } | { error: string };
const WIDTH_NAMES: Record<number, string> = { 1: 'a byte', 2: 'a halfword', 4: 'a word' };
/** Little-endian bytes of `value`, which fits `width` bytes (negative: two's complement). */
const littleEndian = (value: number, width: number) =>
	Array.from({ length: width }, (_, i) => Math.floor((value < 0 ? value + 2 ** (8 * width) : value) / 2 ** (8 * i)) % 256);

/** Value cell input: decimal (negative is two's complement), `0x…` or a character in single quotes; must fit `width` bytes. */
export function parseEditValue(text: string, width: number): Parsed {
	const t = text.trim();
	const char = /^'(.)'$/u.exec(t);
	if (!char && !/^(-?\d+|0[xX][0-9a-fA-F]+)$/.test(t)) { return { error: `Enter a number (65, -1, 0x41) or a character ('A'), not ${t || 'nothing'}.` }; }
	const value = char ? char[1].codePointAt(0)! : Number(t);
	const min = -(2 ** (8 * width - 1)), max = 2 ** (8 * width) - 1;
	if (value < min || value > max) { return { error: `${t} does not fit in ${WIDTH_NAMES[width]} (${min} to ${max}).` }; }
	return { bytes: littleEndian(value, width) };
}

/** Bytes cell input: exactly `width` hex bytes in memory order, with or without spaces between them. */
export function parseEditBytes(text: string, width: number): Parsed {
	const tokens = text.trim().split(/\s+/);
	const hex = tokens.join('');
	if (!tokens.every(t => /^([0-9a-fA-F]{2})+$/.test(t)) || hex.length !== 2 * width) {
		return { error: `Enter exactly ${width} hex byte${width > 1 ? 's' : ''}, for example ${'48 69 21 0A'.slice(0, 3 * width - 1)}.` };
	}
	return { bytes: Array.from({ length: width }, (_, i) => parseInt(hex.slice(2 * i, 2 * i + 2), 16)) };
}

/** Why `length` bytes at `addr` must not be written (text segment, outside [0, 0x80000000)), or undefined. */
export function writeError(addr: number, length: number, segments: Segments): string | undefined {
	if (!Number.isInteger(addr) || addr < 0 || addr + length > LIST_END) { return 'Only addresses below 0x80000000 can be edited.'; }
	if (addr < segments.textEnd && addr + length > segments.textBegin) { return 'The text segment is read-only.'; }
	return undefined;
}

/** `length` bytes from `addr` of simulator memory. */
export function readMemory(addr: number, length: number): Uint8Array {
	const driver = require('../runtime/riscvSimulator').driver;
	return Uint8Array.from({ length }, (_, i) => driver.loadByte(addr + i));
}

/** Writes `bytes` from `addr` straight into simulator memory (no access checks, no program-visible store). */
export function writeMemory(addr: number, bytes: ArrayLike<number>) {
	const driver = require('../runtime/riscvSimulator').driver;
	for (let i = 0; i < bytes.length; i++) { driver.storeByte(addr + i, bytes[i]); }
}

/** Segment bounds as the views show them, from the simulator's segments and sp. */
function layout(src: MemorySource) {
	const s = src.segments;
	const sp = (src.regs.sp ?? s.stackBegin) >>> 0;
	// an sp outside [heap end, 0x80000000) (sp = 0, sp moved into .data) does not stretch the stack down to it
	const stackLow = sp >= s.heapEnd && sp < 0x80000000 ? Math.min(sp, s.stackBegin) : s.stackBegin;
	// `.data_start` can move the data above the heap; below the heap the data segment reaches up to it
	const dataEnd = s.dataBegin < s.heapBegin ? Math.max(s.dataEnd, s.heapBegin) : s.dataEnd;
	const segmentOf = (a: number): Segment =>
		a >= s.textBegin && a < s.textEnd ? 'text'
			: a >= s.dataBegin && a < dataEnd ? 'data'
				: a >= s.heapBegin && a < s.heapEnd ? 'heap'
					: a >= stackLow && a < 0x80000000 ? 'stack' : 'free';
	return { sp, stackLow, dataEnd, segmentOf, bounds: [s.textBegin, s.textEnd, s.dataBegin, dataEnd, s.heapBegin, s.heapEnd, stackLow] };
}

export interface MemoryListOptions { width: 1 | 2 | 4; labels: boolean; unfolded: Array<{ from: number; to: number }>; }

export interface ListRow { addr: number; bytes: number[]; segment: Segment; labels: string[]; sp: boolean; changed: boolean; disasm?: string; }

/** Folded run of empty rows; `gapTo` is the last byte (inclusive). `unscanned`: past the per-segment scan limit, not read. */
export interface ListGap { gapFrom: number; gapTo: number; segment: Segment; unscanned?: boolean; }

export interface MemoryList {
	segments: Segments & { sp: number };
	rows: (ListRow | ListGap | { heading: Segment })[];
	width: 1 | 2 | 4;
	labels: boolean;
	truncated?: boolean;
}

/** First address not listed. */
export const LIST_END = 0x80000000;
/** Most words of one segment read per list (about 130 ms); the rest is an unscanned gap. */
const MAX_SCAN = 262144;
const MAX_ITEMS = 20000;
const UNFOLD_ROWS = 50;

/**
 * The whole list from below 0x80000000 down to 0x0. A heading starts each segment. Four or more empty rows (free
 * space, or zero in data, heap and stack, not sp, no shown label, not changed) fold into one gap unless inside `opts.unfolded`.
 * Free space and the unscanned rest of a segment are never read, only the unfolded rows in them.
 * `prev` holds the listed words of the last stop; once there was a stop, a word missing from it was folded, so it was 0.
 * `seen` receives every word of a listed row.
 */
export function buildMemoryList(src: MemorySource, opts: MemoryListOptions, prev?: Map<number, number>, seen?: Map<number, number>): MemoryList {
	const w = opts.width;
	if (w !== 1 && w !== 2 && w !== 4) { throw new RangeError(`Invalid row width: ${w}`); }
	const { sp, segmentOf, bounds } = layout(src);
	const rowOf = (a: number) => a - (a % w);

	// rows that never fold: sp and, when shown, labels
	const stops = new Set<number>(sp < LIST_END ? [rowOf(sp)] : []);
	const labelsAt = new Map<number, string[]>();
	if (opts.labels) {
		for (const [name, addr] of Object.entries(src.labels)) {
			const r = rowOf(addr >>> 0);
			labelsAt.set(r, [...(labelsAt.get(r) ?? []), name]);
			stops.add(r);
		}
	}
	const unfolded = opts.unfolded.map(i => ({ from: Math.max(0, i.from), to: Math.min(LIST_END - 1, i.to) })).filter(i => i.from <= i.to);
	const shown = (a: number) => stops.has(a) || unfolded.some(i => a <= i.to && a + w - 1 >= i.from);
	/** Highest shown row in [lo, a], or -1. */
	const nextShown = (a: number, lo: number) => {
		let best = -1;
		for (const i of unfolded) {
			const r = Math.min(rowOf(i.to), a);
			if (r >= lo && r + w - 1 >= i.from) { best = Math.max(best, r); }
		}
		for (const r of stops) { if (r >= lo && r <= a) { best = Math.max(best, r); } }
		return best;
	};

	let cachedAt = -1;
	let cachedWord = 0;
	// at width 1 and 2 consecutive rows share a word: read it once
	const wordAt = (at: number) => {
		if (at !== cachedAt) { cachedAt = at; cachedWord = src.loadWord(at) >>> 0; }
		return cachedWord;
	};
	const bytesAt = (a: number) => {
		const word = wordAt(a - (a % 4));
		return Array.from({ length: w }, (_, i) => (word >>> (8 * ((a % 4) + i))) & 0xff);
	};
	const changedAt = (a: number) => !!prev?.size && wordAt(a - (a % 4)) !== (prev.get(a - (a % 4)) ?? 0) >>> 0;
	const row = (a: number, segment: Segment): ListRow => {
		const at = a - (a % 4);
		const word = wordAt(at);
		seen?.set(at, word);
		const r: ListRow = { addr: a, bytes: bytesAt(a), segment, labels: labelsAt.get(a) ?? [], sp: sp >= a && sp < a + w, changed: changedAt(a) };
		if (segment === 'text' && w === 4) { r.disasm = src.disasm(a); }
		return r;
	};

	// pieces [lo, hi) of one segment, top first; a row belongs to the segment of its first byte
	const edges = [...new Set([0, LIST_END, ...bounds.filter(b => b > 0 && b < LIST_END).map(b => rowOf(b + w - 1))])].sort((x, y) => y - x);
	const pieces: { lo: number; hi: number; segment: Segment }[] = [];
	for (let i = 1; i < edges.length; i++) {
		const segment = segmentOf(edges[i]);
		const last = pieces[pieces.length - 1];
		if (last?.segment === segment) { last.lo = edges[i]; } else { pieces.push({ lo: edges[i], hi: edges[i - 1], segment }); }
	}

	const rows: MemoryList['rows'] = [];
	/** Adds a gap, merged into the gap right above it if that one is of the same kind. */
	const pushGap = (gap: ListGap) => {
		const last = rows[rows.length - 1];
		if (last && 'gapFrom' in last && last.gapFrom === gap.gapTo + 1 && last.segment === gap.segment && !last.unscanned === !gap.unscanned) {
			last.gapFrom = gap.gapFrom;
		} else {
			rows.push(gap);
		}
	};
	// past MAX_ITEMS nothing more is read: only gaps and the rows that are always shown (sp, labels, unfolded)
	let truncated = false;
	for (const { lo, hi, segment } of pieces) {
		if (segment !== 'free') { rows.push({ heading: segment }); }
		let a = hi - w;
		while (a >= lo) {
			if (rows.length >= MAX_ITEMS) { truncated = true; }
			const scanned = (x: number) => !truncated && segment !== 'free' && hi - x <= 4 * MAX_SCAN;
			if (!scanned(a)) {
				const r = nextShown(a, lo);
				const gapFrom = r < 0 ? lo : r + w;
				if (a + w - gapFrom >= 4 * w) {
					pushGap({ gapFrom, gapTo: a + w - 1, segment, ...(segment !== 'free' ? { unscanned: true } : {}) });
					a = gapFrom - w;
				} else {
					rows.push(row(a, segment));
					a -= w;
				}
				continue;
			}
			let b = a;
			let run = 0;
			while (segment !== 'text' && b >= lo && run * w < 4 * MAX_RUN && scanned(b) && !shown(b) && !changedAt(b) && bytesAt(b).every(x => x === 0)) {
				b -= w;
				run++;
			}
			const last = rows[rows.length - 1];
			// a short zero tail right below a gap (its run hit MAX_RUN) joins that gap
			const joins = last !== undefined && 'gapFrom' in last && last.gapFrom === a + w && last.segment === segment && !last.unscanned;
			if (run >= 4 || (run > 0 && joins)) {
				pushGap({ gapFrom: b + w, gapTo: a + w - 1, segment });
				a = b;
			} else {
				rows.push(row(a, segment));
				a -= w;
			}
		}
	}

	return { segments: { ...src.segments, sp }, rows, width: w, labels: opts.labels, ...(truncated ? { truncated } : {}) };
}

/** 50 rows centred on `addr`, aligned to `width`, inside [0, 0x7FFFFFFF]. */
export function unfoldAround(addr: number, width: number): { from: number; to: number } {
	const size = UNFOLD_ROWS * width;
	const from = Math.min(Math.max(addr - (addr % width) - (UNFOLD_ROWS / 2) * width, 0), LIST_END - size);
	return { from, to: from + size - 1 };
}

interface Cached { sim: unknown; labels: Record<string, number>; disasm: Map<number, string>; }
let cache: Cached | undefined;

/**
 * Labels (global and local) of `text`, assembled again like the diagnostics do, because the linked program keeps only
 * `.globl` labels. Empty when the text does not assemble or, without `.import`, its text or data size differs from
 * `linked` (the file changed since the debug start). Imported files contribute no labels.
 */
export function programLabels(text: string, linked: { textSize: number; dataSize: number }): Record<string, number> {
	const simulator = require('../runtime/riscvSimulator');
	const labels: Record<string, number> = {};
	const seg = simulator.venus_main.venusbackend.riscv.MemorySegments;
	const { STATIC_BEGIN, TEXT_BEGIN } = seg;
	try {
		const out = simulator.venus_main.venusbackend.assembler.Assembler.assemble_6hosri$(text);
		const stale = !/^\s*\.import\b/m.test(text) && (out.prog.textSize !== linked.textSize || out.prog.dataSize !== linked.dataSize);
		if (!out.errors.isEmpty() || stale) { return labels; }
		const it = out.prog.labels.entries.iterator();
		while (it.hasNext()) {
			const e = it.next();
			if (e.key.startsWith('Venus_Internal_Label-')) { continue; }
			// text labels are offsets from the text start, data labels absolute
			labels[e.key] = e.value >= seg.STATIC_BEGIN ? e.value : e.value + TEXT_BEGIN;
		}
	} catch {
		// no labels rather than no Memory view
	} finally {
		seg.STATIC_BEGIN = STATIC_BEGIN;
		seg.TEXT_BEGIN = TEXT_BEGIN;
	}
	return labels;
}

function fileLabels(file: string | undefined, linked: { textSize: number; dataSize: number }): Record<string, number> {
	try {
		// shortcut: the file is read at the first view update of a session, not at the debug start; a saved edit in
		// between that keeps text and data size (e.g. renamed label) gives wrong labels; hand the started text over if that matters
		return file ? programLabels(fs.readFileSync(file).toString(), linked) : {};
	} catch {
		return {};
	}
}

/** Reads the running simulator. Labels and disassembly are computed once per simulator instance. */
export function simulatorSource(): MemorySource {
	const simulator = require('../runtime/riscvSimulator');
	const driver = simulator.driver;
	const sim = driver.sim;
	const ms = simulator.venus_main.venusbackend.riscv.MemorySegments;
	if (!cache || cache.sim !== sim) {
		const instructions: { pc: number; basicCode: string; sourceFile: string }[] = driver.getInstructions();
		cache = {
			sim,
			labels: fileLabels(instructions[0]?.sourceFile, sim.linkedProgram.prog),
			disasm: new Map(instructions.map(i => [i.pc, i.basicCode])),
		};
	}
	const { labels, disasm } = cache;
	const regs: Record<string, number> = {};
	ABI_NAMES.forEach((name, id) => { regs[name] = Number(driver.getRegister(id)) >>> 0; });
	return {
		loadWord: addr => driver.loadWord(addr),
		regs,
		pc: sim.getPC() >>> 0,
		labels,
		segments: {
			textBegin: ms.TEXT_BEGIN,
			textEnd: ms.TEXT_BEGIN + sim.linkedProgram.prog.textSize,
			dataBegin: ms.STATIC_BEGIN,
			dataEnd: ms.STATIC_BEGIN + sim.linkedProgram.prog.dataSize,
			heapBegin: ms.HEAP_BEGIN,
			heapEnd: Number(sim.getHeapEnd()),
			stackBegin: ms.STACK_BEGIN,
		},
		disasm: addr => disasm.get(addr),
	};
}
