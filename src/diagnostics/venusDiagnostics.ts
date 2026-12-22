import * as vscode from 'vscode';
import simulator = require('../runtime/riscvSimulator');
import { VenusDebugSession } from '../venusDebug';

const kotlin = require('kotlin');

const DEBOUNCE_MS = 300;
// Assembling 20 000 lines takes ~0.5 s and blocks the extension host, so large files are linted on open/save only.
const LARGE_FILE_LINES = 5000;

/**
 * Instructions Venus accepts but the course's RV32IM does not: F/D, C, A, RV64-only, CSR and privileged ones.
 * Pseudo-instructions and fence/fence.i/ecall/ebreak stay allowed.
 */
const NOT_RV32IM = new RegExp('^(' + [
	'f(?!ence)[a-z0-9]*\\.[a-z0-9.]+', 'f[ls][whdq]', 'f(rcsr|scsr|rrm|srmi?|rflags|sflagsi?)',
	'c\\.[a-z0-9.]+',
	'(lr|sc)\\.[wd][a-z.]*', 'amo[a-z]+\\.[wd][a-z.]*',
	'(addi|slli|srli|srai|add|sub|sll|srl|sra|mul|div|divu|rem|remu)w', 'ld', 'sd', 'lwu',
	'csr[rwsc][a-z]*', 'mret', 'uret', 'sret', 'wfi', 'sfence\\.vma',
	'rd(cycle|time|instret)h?',
].join('|') + ')$');

interface Problem { line: number; message: string; isError: boolean; }

let failureLogged = false;

/** Strips Venus' `main.S:N: ` prefix and the echoed source line. */
function cleanMessage(raw: string): string {
	return raw.replace(/^[^:\n]*:-?\d+:\s*/, '').split('\n')[0];
}

/** One error per line whose instruction is outside RV32IM; it replaces Venus' own errors on that line. */
function flagNotRV32IM(text: string, problems: Problem[]): Problem[] {
	const flagged = new Map<number, string>();
	text.split('\n').forEach((l, i) => {
		// mnemonic after any labels; directives start with '.' and do not match
		const m = /^\s*(?:[\w.$]+:\s*)*([A-Za-z][\w.]*)(?![\w.]*:)/.exec(l.replace(/#.*/, ''))?.[1];
		if (m && NOT_RV32IM.test(m.toLowerCase())) { flagged.set(i + 1, m); }
	});
	return problems.filter(p => !flagged.has(p.line)).concat(
		[...flagged].map(([line, m]) => ({ line, message: `${m}: Not supported by Venus (RV32IM)`, isError: true })));
}

/** 1-based lines whose operands use `label` (comments and the definition `label:` ignored). */
function linesUsing(text: string, label: string): number[] {
	const lines: number[] = [];
	text.split('\n').forEach((l, i) => {
		const tokens = l.replace(/#.*/, '').replace(/^\s*[\w.$]+:/, '').trim().split(/[\s,()]+/);
		if (tokens.slice(1).includes(label)) { lines.push(i + 1); }
	});
	return lines;
}

/**
 * Assembles `text` like a debug start does, without creating a simulator: assembler errors and warnings, and if
 * there are none, the linker's "label X used but not defined" (single file only; `.import` files are skipped).
 */
function lint(text: string): Problem[] {
	// `.data_start` and a text overflow rewrite these globals, and no debug start resets them
	const seg = simulator.venus_main.venusbackend.riscv.MemorySegments;
	const { STATIC_BEGIN, TEXT_BEGIN } = seg;
	try {
		return flagNotRV32IM(text, assembleAndLink(text));
	} finally {
		seg.STATIC_BEGIN = STATIC_BEGIN;
		seg.TEXT_BEGIN = TEXT_BEGIN;
	}
}

// Venus stops after the first failing pass (pass one, then pass two), so errors of later passes need another round.
const MAX_ROUNDS = 50;
const MAX_ERRORS = 50;
// each round re-assembles the whole file (~130 ms per 5000 lines)
const TIME_BUDGET_MS = 250;

/**
 * Collects every error: after each failing round the lines with errors are blanked (keeping their label
 * definitions, so later uses still resolve) and the text is assembled again, until it is clean or a cap is hit.
 */
function assembleAndLink(text: string): Problem[] {
	const vb = simulator.venus_main.venusbackend;
	const lines = text.split('\n');
	const touched = new Set<number>();
	const problems: Problem[] = [];
	let warnings: Problem[] = []; // of the last round that assembled
	/** Blanks 1-based line n; false if there is nothing left to remove (no progress possible). */
	const blank = (n: number, message: string): boolean => {
		const old = lines[n - 1];
		if (old === undefined || old.trim() === '') { return false; }
		const labels = /^\s*(?:[\w.$]+:\s*)*/.exec(old)![0];
		// a duplicate label would fail again if kept
		const keepLabels = !touched.has(n) && labels !== old && !/label \S+ defined twice/.test(message);
		lines[n - 1] = keepLabels ? labels : '';
		touched.add(n);
		return true;
	};
	const checkLabels = !/^\s*\.import\b/m.test(text);
	const start = Date.now();
	for (let round = 0; round < MAX_ROUNDS && problems.length < MAX_ERRORS && (round === 0 || Date.now() - start < TIME_BUDGET_MS); round++) {
		const out = vb.assembler.Assembler.assemble_6hosri$(lines.join('\n'));
		const errors = out.errors.toArray();
		if (errors.length > 0) {
			let progress = false;
			for (const e of errors) {
				problems.push({ line: e.line ?? -1, message: e.message ?? '', isError: true });
				progress = blank(e.line ?? -1, e.message ?? '') || progress;
			}
			if (!progress) { break; }
			continue;
		}
		warnings = out.warnings.toArray().map((w: any) => ({ line: w.line ?? -1, message: w.message ?? '', isError: false }));
		if (!checkLabels) { break; }
		// what the linker would report one at a time: every used label the (single) program does not define
		let undefinedLabels = new Map<string, number>();
		try {
			const defined = new Set<string>(out.prog.labels.keys.toArray());
			for (const r of [...out.prog.relocationTable.toArray(), ...out.prog.dataRelocationTable.toArray()]) {
				if (r.label !== '' && !defined.has(r.label) && !undefinedLabels.has(r.label)) { undefinedLabels.set(r.label, r.dbg.lineNo); }
			}
		} catch {
			undefinedLabels = new Map(); // Venus internals changed: the linker below still reports the first one
		}
		const assembled = lines.join('\n');
		for (const [label, fallback] of undefinedLabels) {
			const used = linesUsing(assembled, label);
			for (const line of used.length ? used : [fallback]) {
				problems.push({ line, message: `label ${label} used but not defined`, isError: true });
			}
		}
		if (undefinedLabels.size === 0) {
			try {
				vb.linker.Linker.link_lpgfe$(new vb.linker.ProgramAndLibraries(kotlin.kotlin.collections.listOf_mh5how$(out.prog), simulator.driver.VFS));
			} catch (e: any) {
				if (!(e instanceof vb.assembler.AssemblerError)) { throw e; }
				const label = /label (\S+) used but not defined/.exec(String(e.message))?.[1];
				const used = label ? linesUsing(assembled, label) : [];
				for (const line of used.length ? used : [e.dbg?.lineNo ?? -1]) {
					problems.push({ line, message: label ? `label ${label} used but not defined` : String(e.message), isError: true });
				}
			}
		}
		break;
	}
	const seen = new Set<string>();
	const unique = problems.filter(p => { const k = p.line + '\n' + p.message; return !seen.has(k) && !!seen.add(k); });
	return unique.slice(0, MAX_ERRORS).concat(warnings);
}

/** Shows Venus assembler and linker errors of open RISC-V documents as diagnostics while you type. */
export function registerVenusDiagnostics(): vscode.Disposable {
	const collection = vscode.languages.createDiagnosticCollection('venus');
	const timers = new Map<string, NodeJS.Timeout>();
	const enabled = () => vscode.workspace.getConfiguration('riscv-venus').get<boolean>('diagnostics.enabled', true);

	const update = (doc: vscode.TextDocument) => {
		timers.delete(doc.uri.toString());
		// lint shares the simulator's global state with a running session
		if (doc.languageId !== 'riscv' || doc.isClosed || !enabled() || VenusDebugSession.running) { return; }
		let problems: Problem[];
		try {
			problems = lint(doc.getText());
		} catch (e) {
			if (!failureLogged) { failureLogged = true; console.error('Venus diagnostics failed:', e); }
			problems = [];
		}
		collection.set(doc.uri, problems.map(p => {
			const line = Math.min(Math.max(p.line, 1) - 1, doc.lineCount - 1);
			const d = new vscode.Diagnostic(doc.lineAt(line).range, cleanMessage(p.message),
				p.isError ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
			d.source = 'venus';
			return d;
		}));
	};
	const schedule = (doc: vscode.TextDocument) => {
		if (doc.languageId !== 'riscv') { return; }
		// only files the user edits: not the disassembly view (venus_asm), git or diff documents
		if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') { collection.delete(doc.uri); return; }
		const key = doc.uri.toString();
		clearTimeout(timers.get(key));
		timers.set(key, setTimeout(() => update(doc), DEBOUNCE_MS));
	};
	const lintAll = () => vscode.workspace.textDocuments.forEach(schedule);

	lintAll();
	return vscode.Disposable.from(
		collection,
		vscode.workspace.onDidOpenTextDocument(schedule),
		vscode.workspace.onDidSaveTextDocument(schedule),
		vscode.workspace.onDidChangeTextDocument(e => {
			if (e.contentChanges.length > 0 && e.document.lineCount <= LARGE_FILE_LINES) { schedule(e.document); }
		}),
		vscode.workspace.onDidCloseTextDocument(doc => {
			clearTimeout(timers.get(doc.uri.toString()));
			timers.delete(doc.uri.toString());
			collection.delete(doc.uri);
		}),
		vscode.workspace.onDidChangeConfiguration(e => {
			if (!e.affectsConfiguration('riscv-venus.diagnostics.enabled')) { return; }
			if (enabled()) { lintAll(); } else { collection.clear(); }
		}),
		vscode.debug.onDidTerminateDebugSession(s => { if (s.type === 'venus') { lintAll(); } }),
		{ dispose: () => timers.forEach(t => clearTimeout(t)) },
	);
}
