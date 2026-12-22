import * as assert from 'assert';
import * as vscode from 'vscode';
import { register, resetSimulatorDefaults, startSession, writeProgram } from './helpers/session';

const pkg = require('../../../package.json');
const POLL_MS = 10000;
// longer than the 300 ms lint debounce: a lint that was going to happen has happened by then
const SETTLE_MS = 1500;

function sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }

/** Polls the diagnostics of `uri` until `pred` holds (up to 10 s) and returns them. */
async function diagnostics(uri: vscode.Uri, pred: (d: vscode.Diagnostic[]) => boolean): Promise<vscode.Diagnostic[]> {
	let d = vscode.languages.getDiagnostics(uri);
	for (let i = 0; i < POLL_MS / 100 && !pred(d); i++) {
		await sleep(100);
		d = vscode.languages.getDiagnostics(uri);
	}
	assert.ok(pred(d), 'unexpected diagnostics: ' + JSON.stringify(d.map(x => [x.range.start.line, x.message])));
	return d;
}

async function open(source: string, name = 'test.s'): Promise<vscode.TextDocument> {
	const doc = await vscode.workspace.openTextDocument(writeProgram(source, name));
	await vscode.window.showTextDocument(doc);
	assert.strictEqual(doc.languageId, 'riscv');
	return doc;
}

/** Opens `source` and returns its diagnostics once exactly one is reported. */
async function single(source: string): Promise<vscode.Diagnostic> {
	const doc = await open(source);
	const [d] = await diagnostics(doc.uri, x => x.length === 1);
	return d;
}

async function setEnabled(value: boolean | undefined) {
	await vscode.workspace.getConfiguration('riscv-venus').update('diagnostics.enabled', value, vscode.ConfigurationTarget.Global);
}

suite('Diagnostics', () => {
	setup(async () => {
		await resetSimulatorDefaults();
		await vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`)!.activate();
	});
	teardown(async () => {
		if (vscode.debug.activeDebugSession) { await vscode.debug.stopDebugging(vscode.debug.activeDebugSession); }
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		await resetSimulatorDefaults();
	});

	test('setting is contributed with default true', () => {
		const p = pkg.contributes.configuration.properties['riscv-venus.diagnostics.enabled'];
		assert.strictEqual(p.type, 'boolean');
		assert.strictEqual(p.default, true);
	});

	test('valid program has no diagnostics', async () => {
		const doc = await open('main:\n  li a0, 10\n  jal x0, end\nend:\n  ecall\n');
		await sleep(SETTLE_MS);
		assert.deepStrictEqual(vscode.languages.getDiagnostics(doc.uri), []);
	});

	test('unknown instruction is an error on its line', async () => {
		const d = await single('main:\n  foo x1, x2\n');
		assert.strictEqual(d.range.start.line, 1);
		assert.strictEqual(d.severity, vscode.DiagnosticSeverity.Error);
		assert.strictEqual(d.source, 'venus');
		assert.match(d.message, /foo/);
		assert.doesNotMatch(d.message, /main\.S|\n/);
	});

	test('wrong operand count is an error', async () => {
		const d = await single('main:\n  add x1, x2\n');
		assert.strictEqual(d.range.start.line, 1);
		assert.match(d.message, /arguments/);
	});

	test('invalid register is an error', async () => {
		const d = await single('main:\n  addi x1, x99, 1\n');
		assert.strictEqual(d.range.start.line, 1);
		assert.match(d.message, /x99/);
	});

	test('addi immediate out of 12 bit range is an error', async () => {
		const d = await single('main:\n  addi x1, x0, 5000\n');
		assert.strictEqual(d.range.start.line, 1);
		assert.match(d.message, /5000/);
	});

	test('branch to an undefined label is an error', async () => {
		const d = await single('main:\n  beq x0, x0, nowhere\n');
		assert.strictEqual(d.range.start.line, 1);
		assert.match(d.message, /nowhere/);
	});

	test('jal to an undefined label is an error on the using line', async () => {
		const d = await single('main:\n  li a0, 1\n  jal x0, nowhere\n  ecall\n');
		assert.strictEqual(d.range.start.line, 2);
		assert.strictEqual(d.severity, vscode.DiagnosticSeverity.Error);
		assert.match(d.message, /nowhere/);
	});

	test('la of an undefined label is an error on the using line', async () => {
		const d = await single('main:\n  la a0, nowhere\n  ecall\n');
		assert.strictEqual(d.range.start.line, 1);
		assert.match(d.message, /nowhere/);
	});

	test('every line using the undefined label is marked', async () => {
		const doc = await open('main:\n  la a0, nowhere\n  jal ra, nowhere # nowhere again\n  ecall\n');
		const d = await diagnostics(doc.uri, x => x.length === 2);
		assert.deepStrictEqual(d.map(x => x.range.start.line).sort(), [1, 2]);
	});

	test('file with .import skips the label check', async () => {
		const doc = await open('.import "lib.s"\nmain:\n  jal ra, libfunc\n  ecall\n');
		await sleep(SETTLE_MS);
		assert.deepStrictEqual(vscode.languages.getDiagnostics(doc.uri), []);
	});

	for (const [mnemonic, line] of [
		['fadd.s', 'fadd.s f0, f1, f2'], ['flw', 'flw f0, 0(sp)'], ['c.addi', 'c.addi x1, 1'],
		['amoadd.w', 'amoadd.w x1, x2, (x3)'], ['addiw', 'addiw x1, x2, 1'], ['csrrw', 'csrrw x1, 0x300, x2'],
	]) {
		test(`${mnemonic} is reported as not supported (RV32IM only)`, async () => {
			const d = await single(`main:\n  ${line}\n`);
			assert.strictEqual(d.range.start.line, 1);
			assert.strictEqual(d.severity, vscode.DiagnosticSeverity.Error);
			assert.strictEqual(d.message, `${mnemonic}: Not supported by Venus (RV32IM)`);
		});
	}

	test('RV32IM instructions and pseudo-instructions are not flagged', async () => {
		const doc = await open('main:\n  li a0, 3\n  mul a1, a0, a0\n  fence\n  li a0, 10\n  ecall\n');
		await sleep(SETTLE_MS);
		assert.deepStrictEqual(vscode.languages.getDiagnostics(doc.uri), []);
	});

	test('a typo keeps the Venus message', async () => {
		const d = await single('main:\n  addd x1, x2, x3\n');
		assert.strictEqual(d.message, 'instruction with name addd not found');
	});

	test('every error is reported, not just the first', async () => {
		const doc = await open('.data\nmsg: .asciz "Hi!\\n"\n.text\nmain:\n    la a0, msg\n    jal x0, ende\n    fadd.s f0, f1, f2\n    addd a0, a0, a0\n');
		const d = await diagnostics(doc.uri, x => x.length === 4);
		assert.deepStrictEqual(d.map(x => [x.range.start.line, x.message]).sort(), [
			[1, 'unknown assembler directive .asciz'],
			[5, 'label ende used but not defined'],
			[6, 'fadd.s: Not supported by Venus (RV32IM)'],
			[7, 'instruction with name addd not found'],
		]);
	});

	test('a duplicate label is reported once', async () => {
		const doc = await open('main:\n  li a0, 1\nmain: addi a0, a0, 1\n  ecall\n');
		await diagnostics(doc.uri, x => x.length > 0);
		await sleep(SETTLE_MS);
		const d = vscode.languages.getDiagnostics(doc.uri);
		assert.deepStrictEqual(d.map(x => [x.range.start.line, x.message]), [[2, 'label main defined twice']]);
	});

	test('many bad lines stop at the cap', async () => {
		const doc = await open('main:\n' + '  foo x1\n'.repeat(60));
		const d = await diagnostics(doc.uri, x => x.length > 0);
		assert.strictEqual(d.length, 50);
	});

	test('error on line 5 is reported on line 5', async () => {
		const d = await single('main:\n  li a0, 1\n  li a1, 2\n  add a2, a0, a1\n  sub a3, a0\n  ecall\n');
		assert.strictEqual(d.range.start.line, 4);
	});

	test('fixing the text removes the diagnostic', async () => {
		const doc = await open('main:\n  foo x1, x2\n');
		await diagnostics(doc.uri, x => x.length === 1);
		const edit = new vscode.WorkspaceEdit();
		edit.replace(doc.uri, doc.lineAt(1).range, '  add x1, x2, x3');
		assert.ok(await vscode.workspace.applyEdit(edit));
		await diagnostics(doc.uri, x => x.length === 0);
	});

	test('setting off clears diagnostics, on brings them back', async () => {
		const doc = await open('main:\n  foo x1, x2\n');
		await diagnostics(doc.uri, x => x.length === 1);
		try {
			await setEnabled(false);
			await diagnostics(doc.uri, x => x.length === 0);
			await setEnabled(true);
			await diagnostics(doc.uri, x => x.length === 1);
		} finally {
			await resetSimulatorDefaults();
		}
	});

	test('linting .data_start does not break the next debug start or lint', async function () {
		this.timeout(120000);
		await vscode.workspace.getConfiguration('riscv-venus').update('variableFormat', 'decimal', vscode.ConfigurationTarget.Global);
		await open('.data_start 0x1\n', 'datastart.s');
		await sleep(SETTLE_MS);
		const s = await startSession(writeProgram('.data\nx: .word 5\n.text\nli a1, 1234\nli a0, 10\necall\n'), { stopOnEntry: true });
		try {
			// a failed assembly still stops on entry, so check that the program really runs
			await s.waitFor('stopped', b => b.reason === 'entry');
			await s.session.customRequest('next', { threadId: 1 });
			await s.waitFor('stopped', b => b.reason === 'step', 20000);
			assert.strictEqual(await register(s, 'a1'), '1234');
		} finally {
			await s.stop();
		}
		// needs assembler pass two, which a broken STATIC_BEGIN makes throw (a throwing lint reports nothing)
		const d = await single('main:\n  jal x0, nowhere\n');
		assert.strictEqual(d.range.start.line, 1);
	});

	test('the disassembly document of a session is not linted', async function () {
		this.timeout(120000);
		const s = await startSession(writeProgram('li a0, 1\nli a0, 10\necall\n'));
		try {
			await s.waitFor('terminated');
		} finally {
			await s.stop();
		}
		await sleep(SETTLE_MS);
		const asm = vscode.languages.getDiagnostics().filter(([uri, d]) => uri.scheme === 'venus_asm' && d.length > 0);
		assert.deepStrictEqual(asm.map(([uri]) => uri.toString()), []);
	});

	test('a label named like an RV64 instruction is not flagged', async () => {
		const doc = await open('.data\nld:\n.word 5\nsd: .word 6\n.text\nmain:\n  li a0, 10\n  ecall\n');
		await sleep(SETTLE_MS);
		assert.deepStrictEqual(vscode.languages.getDiagnostics(doc.uri).map(d => d.message), []);
	});

	test('rdcycle is reported as not supported (RV32IM only)', async () => {
		const d = await single('main:\n  rdcycle a0\n');
		assert.strictEqual(d.message, 'rdcycle: Not supported by Venus (RV32IM)');
	});

	test('no lint while a Venus session runs, lint again after it ends', async function () {
		this.timeout(120000);
		const doc = await open('main:\n  li a0, 10\n  ecall\n');
		await sleep(SETTLE_MS);
		assert.deepStrictEqual(vscode.languages.getDiagnostics(doc.uri), []);
		const s = await startSession(doc.uri.fsPath, { stopOnEntry: true });
		try {
			await s.waitFor('stopped');
			const edit = new vscode.WorkspaceEdit();
			edit.insert(doc.uri, new vscode.Position(1, 0), '  foo x1, x2\n');
			assert.ok(await vscode.workspace.applyEdit(edit));
			await sleep(SETTLE_MS);
			assert.deepStrictEqual(vscode.languages.getDiagnostics(doc.uri), [], 'linted during the session');
		} finally {
			await s.stop();
		}
		const [d] = await diagnostics(doc.uri, x => x.length === 1);
		assert.strictEqual(d.range.start.line, 1);
	});

	test('a failed start keeps every assembler error in Problems', async function () {
		this.timeout(120000);
		const doc = await open('.data\nmsg: .string "Hi!\\n"\n.text\nmain:\n    la a1, msg\n    li a0, 4\n    ecall\n    addd a0, a0, a0\n    jal x0, ende\n    li a0, 10\n    ecall\n');
		await setEnabled(true);
		const s = await startSession(doc.uri.fsPath);
		try {
			await s.waitFor('terminated');
		} finally {
			await s.stop();
		}
		await diagnostics(doc.uri, x => x.length > 0);
		await sleep(SETTLE_MS);
		const d = vscode.languages.getDiagnostics(doc.uri);
		assert.deepStrictEqual(d.map(x => [x.range.start.line, x.message]).sort(), [
			[7, 'instruction with name addd not found'],
			[8, 'label ende used but not defined'],
		]);
	});
});
