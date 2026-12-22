// Memory view (new layout): formats and scrolls the list the extension posts; all address logic lives in the extension.
const vscode = acquireVsCodeApi();

/** Gaps smaller than this can be opened (same limit as in memoryUI.ts). */
const SMALL_GAP = 100;
const SEGMENT_TITLES = { text: 'Text', data: 'Data', heap: 'Heap \u2191', stack: 'Stack \u2193' };

const hex = (n, digits = 8) => (n >>> 0).toString(16).toUpperCase().padStart(digits, '0');
const printable = b => b >= 0x20 && b <= 0x7e;

/** Value of a row: the unsigned number of its bytes, little-endian. */
const value = bytes => String(bytes.reduceRight((v, b) => v * 256 + b, 0));

/** ASCII column like hexdump -C: printable characters as themselves, everything else a dot. */
const ascii = bytes => bytes.map(b => printable(b) ? String.fromCharCode(b) : '.').join('');

const el = (tag, cls, text) => {
	const e = document.createElement(tag);
	if (cls) { e.className = cls; }
	if (text !== undefined) { e.textContent = text; }
	return e;
};

const address = document.getElementById('address');
const error = document.getElementById('error');
const widths = [...document.querySelectorAll('[data-width]')];
const labels = document.getElementById('labels');
const followSp = document.getElementById('followSp');
const wrap = document.getElementById('table-wrap');
const thead = document.querySelector('thead');
const tbody = document.querySelector('tbody');
const empty = document.getElementById('empty');

let state;
const saved = vscode.getState() ?? {};
address.value = saved.address ?? '';
/** Top row of the page before a reload (tab switch), restored at the first render. */
let restoreTop = saved.top;
const save = () => vscode.setState({ address: address.value, top: topVisible()?.addr });

address.addEventListener('keydown', e => {
	if (e.key !== 'Enter') { return; }
	save();
	vscode.postMessage({ command: 'goto', text: address.value });
});
widths.forEach(b => b.addEventListener('click', () => vscode.postMessage({ command: 'setWidth', width: Number(b.dataset.width) })));
labels.addEventListener('click', () => vscode.postMessage({ command: 'labels', on: !state?.list.labels }));
followSp.addEventListener('click', () => vscode.postMessage({ command: 'followSp', on: !state?.followSp }));
document.getElementById('layout').addEventListener('click', () => vscode.postMessage({ command: 'setLayout', layout: 'classic' }));

let saving = false;
wrap.addEventListener('scroll', () => {
	if (saving) { return; }
	saving = true;
	requestAnimationFrame(() => { saving = false; save(); });
}, { passive: true });

/** First row or gap below the sticky header, and its distance from the top of the scroll area. */
function topVisible() {
	const top = wrap.scrollTop + thead.offsetHeight;
	for (const tr of tbody.children) {
		if (tr.dataset.lo !== undefined && tr.offsetTop + tr.offsetHeight > top) { return { addr: Number(tr.dataset.lo), offset: tr.offsetTop - wrap.scrollTop }; }
	}
	return undefined;
}

/** The row or gap holding `addr`. */
function rowAt(addr) {
	for (const tr of tbody.children) {
		if (tr.dataset.lo !== undefined && Number(tr.dataset.lo) <= addr && addr <= Number(tr.dataset.hi)) { return tr; }
	}
	return undefined;
}

/** Folded memory; a gap of fewer than SMALL_GAP bytes is a button that opens it. */
function gapRow(from, to, segment, kind) {
	const tr = el('tr', 'gap seg-' + segment);
	tr.dataset.lo = from;
	tr.dataset.hi = to;
	const size = to - from + 1;
	const text = `\u2026 ${kind ?? (segment === 'free' ? 'free' : 'zero')}: 0x${hex(from)} \u2013 0x${hex(to)} (${size.toLocaleString('en-US')} bytes)`;
	const td = el('td', '', size < SMALL_GAP ? undefined : text);
	td.colSpan = columns;
	if (size < SMALL_GAP) {
		const button = el('button', '', text + ' ');
		button.type = 'button';
		button.setAttribute('aria-expanded', 'false');
		button.append(el('span', 'action', 'show'));
		button.addEventListener('click', () => vscode.postMessage({ command: 'unfold', gapFrom: from, gapTo: to }));
		td.append(button);
	}
	tr.append(td);
	return tr;
}

let columns = 3;

function render(list, expanded) {
	const head = ['Address', ...(list.labels ? ['Label'] : []), 'Bytes', 'Value', 'ASCII'];
	const tr = el('tr');
	head.forEach(h => tr.append(el('th', 'col-' + h.toLowerCase(), h)));
	// fixed table layout (fast with many rows): the widths come from the content, as an automatic layout would size them
	const table = thead.parentElement;
	table.style.setProperty('--bytes', String(Math.max(5, 3 * list.width - 1)));
	table.style.setProperty('--value', String(Math.max(5, String(2 ** (8 * list.width) - 1).length)));
	table.style.setProperty('--label', String(list.rows.reduce((n, r) => Math.max(n, r.labels ? r.labels.join(', ').length : 0), 5)));
	thead.replaceChildren(tr);
	columns = head.length;
	const full = td => { td.colSpan = head.length; return td; };
	const shown = new Set();

	const out = [];
	let segment;
	for (const r of list.rows) {
		if (r.heading) {
			segment = r.heading;
			const h = el('tr', 'heading seg-' + segment);
			h.append(full(el('td', '', SEGMENT_TITLES[segment])));
			out.push(h);
		} else if (r.addr === undefined) {
			out.push(gapRow(r.gapFrom, r.gapTo, r.segment, r.unscanned ? 'not scanned' : undefined));
		} else {
			// the first row of an opened gap carries the button that folds it again
			const open = expanded.find(i => !shown.has(i) && r.addr <= i.to && r.addr + r.bytes.length - 1 >= i.from);
			if (open) { shown.add(open); }
			const row = el('tr', 'seg seg-' + r.segment + (r.changed ? ' changed' : ''));
			row.dataset.lo = r.addr;
			row.dataset.hi = r.addr + r.bytes.length - 1;
			const addr = el('td', 'addr', '0x' + hex(r.addr));
			if (r.sp) { addr.append(el('span', 'sp', 'sp')); }
			row.append(addr);
			if (list.labels) { row.append(el('td', 'label', r.labels.join(', '))); }
			const zero = r.bytes.every(b => b === 0) ? ' zero' : '';
			row.append(el('td', 'bytes' + zero, r.bytes.map(b => hex(b, 2)).join(' ')));
			if (r.disasm !== undefined) {
				const d = el('td', 'disasm', r.disasm);
				d.colSpan = 2;
				row.append(d);
			} else {
				row.append(el('td', 'value' + zero, value(r.bytes)), el('td', 'ascii' + zero, ascii(r.bytes)));
			}
			if (open) {
				const hide = el('button', 'hide', 'hide');
				hide.type = 'button';
				hide.title = `Fold 0x${hex(open.from)} \u2013 0x${hex(open.to)} again`;
				hide.setAttribute('aria-expanded', 'true');
				hide.addEventListener('click', () => vscode.postMessage({ command: 'unfold', gapFrom: open.from, gapTo: open.to }));
				row.lastChild.append(hide);
			}
			out.push(row);
		}
	}
	if (list.truncated) {
		const note = el('tr', 'note');
		note.append(full(el('td', '', 'List truncated at 20,000 rows \u2014 use the address field to jump.')));
		out.push(note);
	}
	tbody.replaceChildren(...out);
}

/** The open cell editor: its cell, the cell's content and the error line before, and the row address. */
let editor;

function closeEditor() {
	if (!editor) { return; }
	const { td, old, message } = editor;
	editor = undefined;
	td.replaceChildren(...old);
	error.textContent = message;
}

/** Why the cell cannot be edited now, or undefined. */
function editBlocked(tr) {
	if (tr.classList.contains('seg-text')) { return 'The text segment is read-only'; }
	if (!state?.editable) { return 'Pause the program to edit memory'; }
	return undefined;
}

// the hint is set when the pointer reaches a cell, so it follows the run state without a new render
tbody.addEventListener('mouseover', e => {
	const td = e.target.closest?.('td.value, td.bytes');
	if (td && td !== editor?.td) { td.title = editBlocked(td.parentElement) ?? 'Double-click to edit'; }
});

tbody.addEventListener('dblclick', e => {
	const td = e.target.closest?.('td.value, td.bytes');
	if (!td || td === editor?.td || editBlocked(td.parentElement)) { return; }
	closeEditor();
	const kind = td.classList.contains('value') ? 'value' : 'bytes';
	const addr = Number(td.parentElement.dataset.lo);
	const input = el('input', 'edit');
	input.type = 'text';
	input.spellcheck = false;
	input.value = td.textContent;
	input.setAttribute('aria-label', `${kind === 'value' ? 'Value' : 'Bytes'} at 0x${hex(addr)}`);
	input.setAttribute('aria-describedby', 'error');
	input.title = kind === 'value' ? "Decimal, -1, 0x41 or 'A'. Enter writes, Esc cancels." : 'Hex bytes in memory order. Enter writes, Esc cancels.';
	editor = { td, old: [...td.childNodes], addr, message: error.textContent };
	td.replaceChildren(input);
	input.addEventListener('keydown', k => {
		if (k.key === 'Enter') { vscode.postMessage({ command: 'edit', addr, kind, text: input.value }); }
		if (k.key === 'Escape') { closeEditor(); }
	});
	input.addEventListener('blur', closeEditor);
	input.focus();
	input.select();
});

window.addEventListener('message', e => {
	if (e.data?.command === 'editable') {
		if (state) { state.editable = e.data.on; }
		if (!e.data.on) { closeEditor(); }
		return;
	}
	if (e.data?.command === 'editError') {
		const input = editor?.addr === e.data.addr ? editor.td.firstChild : undefined;
		if (input) {
			input.classList.add('invalid');
			input.setAttribute('aria-invalid', 'true');
		}
		error.textContent = e.data.error;
		return;
	}
	if (e.data?.command !== 'loadState') { return; }
	// the list is rebuilt: an open editor (written or not) goes with it
	editor = undefined;
	state = e.data;
	const { list } = state;
	widths.forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.width) === list.width)));
	labels.setAttribute('aria-pressed', String(list.labels));
	followSp.setAttribute('aria-pressed', String(state.followSp));
	error.textContent = state.error ?? '';
	address.classList.toggle('invalid', !!state.error);
	address.setAttribute('aria-invalid', String(!!state.error));
	empty.hidden = list.rows.length > 0;
	thead.parentElement.hidden = list.rows.length === 0;

	const keep = topVisible();
	render(list, state.expanded ?? []);
	const target = state.scrollTo !== undefined ? rowAt(state.scrollTo) : undefined;
	if (target) {
		target.scrollIntoView({ block: 'center' });
		target.classList.remove('flash');
		void target.offsetWidth; // restart the animation
		target.classList.add('flash');
	} else if (keep) {
		const tr = rowAt(keep.addr);
		if (tr) { wrap.scrollTop = tr.offsetTop - keep.offset; }
	} else if (restoreTop !== undefined) {
		const tr = rowAt(restoreTop);
		if (tr) { wrap.scrollTop = tr.offsetTop - thead.offsetHeight; }
	}
	if (list.rows.length) { restoreTop = undefined; }
});

vscode.postMessage({ command: 'ready', top: restoreTop });
