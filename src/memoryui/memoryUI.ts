import * as vscode from 'vscode';
import { VenusWebviewPanel } from '../webview/venusWebviewPanel';
import { buildMemoryList, parseAddress, parseEditBytes, parseEditValue, simulatorSource, unfoldAround, writeError, writeMemory, LIST_END, MemoryList, MemoryListOptions, MemorySource } from './memoryModel';

/**
 * Manages the Memory view: the extension builds the list (memoryModel.ts), the webview only formats and scrolls it.
 */
export class MemoryUI extends VenusWebviewPanel {
	/**
	 * Track the current panel. Only allow a single panel to exist at a time.
	 */
	public static instance: MemoryUI | undefined;

	public static readonly viewType = 'venusUI';
	/** Whether a debug session is stopped, so memory may be edited (set by the debug adapter). */
	public static sessionStopped: () => boolean = () => false;
	/** Memory written by an edit (set by the debug adapter, which tells the client). */
	public static memoryWritten: (addr: number, count: number) => void = () => {};
	private static _extensionUri: vscode.Uri;

	/** `unfolded`: 50 rows around each goto target inside a gap. */
	private opts: MemoryListOptions = { width: 4, labels: false, unfolded: [] };
	/** Small gaps the user opened, whole. */
	private expanded: Interval[] = [];
	private followSp = false;
	/** Word values at the previous stop, and the ones read since the current stop (for `changed`). */
	private prevStop = new Map<number, number>();
	private seen = new Map<number, number>();
	/** Scroll `sp` to the centre at the next build (set by a stop or by switching follow on). */
	private followPending = false;
	/** Row to scroll to at the next build, sent once. */
	private scrollTo: number | undefined;
	/** Parse error of the last `goto`, sent once. */
	private error: string | undefined;
	private lastState: LoadState | undefined;
	/** The list last posted, while memory has not changed since (cleared at a stop or a new session). */
	private lastList: MemoryList | undefined;
	/** A jump made while the page reloads (template switch): its `ready` must scroll there, not to its stored position. */
	private jumpPending = false;
	/** Template of the open panel; the setting picks it when the panel opens, the button in the view switches it. */
	private layout: 'new' | 'classic' = 'new';
	private classic = new ClassicState();
	private lastClassic: any;
	/** Last address jumped to (goto, follow sp or the classic view): kept across layout switches. */
	private keep: number | undefined;
	/** Refusal of the last edit, for the test hook. */
	private editError: string | undefined;

	public static getInstance(): MemoryUI {
		if (!MemoryUI.instance) {
			MemoryUI.instance = new MemoryUI();
		}
		return MemoryUI.instance;
	}

	/** Closes the old instance if available and opens a new one */
	public static createNewInstance(extensionUri: vscode.Uri): MemoryUI {
		MemoryUI.instance?.dispose();
		MemoryUI._extensionUri = extensionUri;
		MemoryUI.instance = new MemoryUI();
		return MemoryUI.instance;
	}

	private constructor() {
		super({
			viewType: MemoryUI.viewType,
			title: 'Memory',
			extensionUri: MemoryUI._extensionUri,
			dir: 'memoryui',
			name: 'memoryNew'
		});
	}

	public dispose() {
		MemoryUI.instance = undefined;
		super.dispose();
	}

	public show(column?: vscode.ViewColumn, preserveFocus?: boolean) {
		if (!this.panel) {
			this.layout = vscode.workspace.getConfiguration('riscv-venus').get('memoryView.layout') === 'classic' ? 'classic' : 'new';
			this.setTemplate(TEMPLATES[this.layout]);
		}
		super.show(column, preserveFocus);
	}

	/** Called on every stop. */
	public update() {
		// a hidden panel read nothing since the last stop: keep comparing against the stop it last showed
		if (this.seen.size) {
			this.prevStop = this.seen;
			this.seen = new Map();
		}
		this.followPending = this.followSp;
		this.lastList = undefined;
		if (this.panel?.visible) { this.postState(); }
	}

	/** A new session starts: nothing counts as changed against the old one, unfolded gaps fold again. */
	public resetMemory() {
		this.prevStop = new Map();
		this.seen = new Map();
		this.opts.unfolded = [];
		this.expanded = [];
		this.keep = undefined;
		this.lastList = undefined;
		// the old scroll position means nothing in the new program
		this.followPending = true;
		// a stop on entry posts no update: show the new program now (called after it is assembled); also when hidden,
		// since the panel may not count as visible while the debugger opens the source
		if (this.panel) { this.schedule(); }
	}

	/** Memory changed outside a stop (a debugger write): show it now. */
	public refresh() {
		this.lastList = undefined;
		if (this.panel?.visible) { this.postState(); }
	}

	/** A run started or the session ended: the page stops offering edits. */
	public runStateChanged() {
		this.post({ command: 'editable', on: MemoryUI.sessionStopped() });
	}

	/** Test hook (e2e tests reach the bundled view only through a command): handles `message`, returns the last state posted. */
	public testMessage(message?: any): any {
		this.editError = undefined;
		if (message) { this.onMessage(message); }
		this.flush();
		return { layout: this.layout, ...(this.layout === 'classic' ? this.lastClassic : this.lastState), editError: this.editError };
	}

	protected postState() {
		if (this.layout === 'classic') {
			this.lastClassic = this.classic.message();
			this.post(this.lastClassic);
			return;
		}
		const src = this.source();
		const list: MemoryList = src
			? buildMemoryList(src, this.listOptions(), this.prevStop, this.seen)
			: { segments: { textBegin: 0, textEnd: 0, dataBegin: 0, dataEnd: 0, heapBegin: 0, heapEnd: 0, stackBegin: 0, sp: 0 }, rows: [], width: this.opts.width, labels: this.opts.labels };
		// an explicit jump wins over following sp
		if (src && this.followPending && this.scrollTo === undefined && list.segments.sp < LIST_END) { this.keep = this.scrollTo = this.rowOf(list.segments.sp); }
		this.followPending = false;
		this.lastList = src ? list : undefined;
		this.lastState = { command: 'loadState', list, expanded: [...this.expanded], followSp: this.followSp, scrollTo: this.scrollTo, error: this.error, editable: MemoryUI.sessionStopped() };
		this.scrollTo = this.error = undefined;
		this.post(this.lastState);
	}

	protected onMessage(m: any) {
		switch (m?.command) {
			case 'goto': {
				const src = this.source();
				const r = src ? parseAddress(String(m.text ?? ''), src.regs, src.labels) : { error: 'No program loaded.' };
				if ('error' in r) {
					this.error = r.error;
				} else if (r.addr >= LIST_END) {
					this.error = 'Addresses from 0x80000000 up are not shown.';
				} else {
					this.jump(src!, r.addr);
				}
				break;
			}
			case 'setWidth': {
				const width = Number(m.width);
				if (width === 1 || width === 2 || width === 4) { this.opts.width = width; }
				break;
			}
			case 'labels':
				this.opts.labels = !!m.on;
				break;
			case 'followSp':
				this.followSp = this.followPending = !!m.on;
				break;
			case 'unfold': {
				// opens a gap of fewer than SMALL_GAP bytes whole, or closes it again
				const from = Number(m.gapFrom), to = Number(m.gapTo);
				if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from > to || to - from + 1 >= SMALL_GAP) { return; }
				const open = this.expanded.findIndex(i => i.from === from && i.to === to);
				if (open >= 0) { this.expanded.splice(open, 1); } else { this.expanded.push({ from, to }); }
				break;
			}
			case 'edit': {
				if (m.kind !== 'value' && m.kind !== 'bytes') { return; }
				const error = this.editError = this.edit(m.addr, m.kind, String(m.text ?? ''));
				if (error) {
					this.post({ command: 'editError', addr: m.addr, error });
					return;
				}
				this.lastList = undefined;
				break;
			}
			case 'setLayout':
				if ((m.layout === 'new' || m.layout === 'classic') && m.layout !== this.layout) { this.switchLayout(m.layout); }
				break;
			case 'ready':
				// a freshly loaded page (new panel, template switch) may have missed the last jump; a reloaded one
				// (tab switch) sends the top row it showed and restores it itself
				if (this.layout === 'new' && (m.top === undefined || this.jumpPending)) { this.scrollTo = this.keep; }
				this.jumpPending = false;
				break;
			// classic view
			case 'moveMemoryJump':
				this.classic.address = SEGMENT_STARTS.get(m.segment) ?? 0;
				break;
			case 'moveMemoryLocation':
				this.classic.address = parseInt(m.memAddress, 16) || 0; // TODO parse with utils.kt's userStringToInt()
				break;
			case 'moveMemoryUp':
			case 'moveMemoryDown': {
				const bytes = this.classic.bytesPerRow * CLASSIC_CONTEXT * (m.command === 'moveMemoryUp' ? 1 : -1);
				if (this.classic.address + bytes < 0) { return; }
				this.classic.address += bytes;
				break;
			}
			case 'updateDisplayType':
				if (FORMATTERS.has(m.displayType)) { this.classic.displayType = m.displayType; }
				break;
			case 'updateBytesPerRow':
				if ([1, 2, 4].includes(Number(m.bytesPerRow))) { this.classic.bytesPerRow = Number(m.bytesPerRow); }
				break;
			default:
				return;
		}
		this.postState();
	}

	/** Checks and writes one cell edit from the (untrusted) page; returns why it was refused. */
	private edit(addr: unknown, kind: 'value' | 'bytes', text: string): string | undefined {
		const src = this.source();
		if (!src || !MemoryUI.sessionStopped()) { return 'Pause the program to edit memory.'; }
		const width = this.opts.width;
		const refused = writeError(addr as number, width, src.segments);
		if (refused) { return refused; }
		if ((addr as number) % width) { return `The address is not aligned to ${width} bytes.`; }
		const parsed = kind === 'value' ? parseEditValue(text, width) : parseEditBytes(text, width);
		if ('error' in parsed) { return parsed.error; }
		writeMemory(addr as number, parsed.bytes);
		MemoryUI.memoryWritten(addr as number, width);
		return undefined;
	}

	private rowOf(addr: number) { return addr - (addr % this.opts.width); }

	private listOptions(): MemoryListOptions { return { ...this.opts, unfolded: [...this.opts.unfolded, ...this.expanded] }; }

	/** Scrolls to `addr` at the next build; a target inside a folded gap unfolds 50 rows around it first. */
	private jump(src: MemorySource, addr: number) {
		const row = this.rowOf(addr);
		// the list on screen tells whether the target is folded; build one only if memory changed since
		const list = this.lastList?.width === this.opts.width ? this.lastList : buildMemoryList(src, this.listOptions(), this.prevStop);
		if (!list.rows.some(r => 'addr' in r && r.addr === row)) {
			this.opts.unfolded.push(unfoldAround(addr, this.opts.width));
			// keep the list bounded: the oldest jump targets fold again
			if (this.opts.unfolded.length > MAX_JUMPS) { this.opts.unfolded.shift(); }
		}
		this.keep = this.scrollTo = row;
	}

	private source(): MemorySource | undefined {
		try {
			const src = simulatorSource();
			// the driver keeps an empty program until the first session loads one
			return src.segments.textEnd > src.segments.textBegin ? src : undefined;
		} catch {
			// no session yet or no program loaded: the view stays empty
			return undefined;
		}
	}

	/** Switches the open panel's template; the last jump target stays in view. Never writes the setting. */
	private switchLayout(layout: 'new' | 'classic') {
		const src = this.source();
		if (layout === 'classic') {
			this.classic.address = this.keep ?? src?.regs.sp ?? 0;
		} else {
			const addr = this.keep = this.classic.address >>> 0;
			this.jumpPending = true;
			if (src && addr < LIST_END) { this.jump(src, addr); }
		}
		this.layout = layout;
		this.setTemplate(TEMPLATES[layout]);
	}
}

type Interval = { from: number; to: number };
/** Message the new view renders. */
interface LoadState { command: 'loadState'; list: MemoryList; expanded: Interval[]; followSp: boolean; scrollTo?: number; error?: string; editable: boolean; }
/** Most goto intervals kept unfolded. */
const MAX_JUMPS = 20;
/** Gaps smaller than this many bytes can be opened. */
const SMALL_GAP = 100;

const TEMPLATES = { new: 'memoryNew', classic: 'memoryClassic' };

/** Start addresses of the classic view's "Jump to" choices. */
const SEGMENT_STARTS = new Map([['Text', 0x0000_0000], ['Data', 0x1000_0000], ['Heap', 0x1000_8000], ['Stack', 0x7fff_fff0]]);

const toHex = (b: number) => (b >>> 0).toString(16).toUpperCase().padStart(2, '0');
/** Byte formatters of the classic view's "Display Format" choices. */
const FORMATTERS = new Map<string, (byte: number) => string>([
	['Hex', toHex],
	['Binary', b => (b >>> 0).toString(2).padStart(8, '0')],
	['Decimal', b => Int8Array.of(b)[0].toString(10)],
	['Unsigned', b => (b >>> 0).toString(10)],
	['ASCII', b => b < 32 || 126 < b ? '0x' + toHex(b) : String.fromCharCode(b >>> 0)],
]);
/** Rows above and below the classic view's address. */
const CLASSIC_CONTEXT = 6;

/** Classic view: 13 rows around `address`, read byte by byte from the simulator. */
class ClassicState {
	public address = 0;
	public displayType = 'Hex';
	public bytesPerRow = 4;

	public message() {
		const simulator = require('../runtime/riscvSimulator');
		this.address = this.address >>> 2 << 2;
		const format = FORMATTERS.get(this.displayType)!;
		const lines: { rowIdx: number; rowAddr: number; bytes: string[] }[] = [];
		for (let rowIdx = -CLASSIC_CONTEXT; rowIdx <= CLASSIC_CONTEXT; rowIdx++) {
			const rowAddr = this.address + this.bytesPerRow * rowIdx;
			const bytes = Array.from({ length: this.bytesPerRow }, (_, i) => format(simulator.driver.loadByte(rowAddr + i)));
			lines.push({ rowIdx, rowAddr, bytes });
		}
		return { command: 'updateMemory', lines, displayType: this.displayType, bytesPerRow: this.bytesPerRow };
	}
}
