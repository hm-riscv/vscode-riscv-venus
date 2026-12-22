import * as vscode from 'vscode';
import { VenusDebugSession } from '../venusDebug';
import { venusTerminal } from './venusTerminal';

/** Closes the Venus Terminal when a RISC-V file is edited while no Venus session exists. */
export function registerCloseTerminalOnEdit(): vscode.Disposable {
	return vscode.workspace.onDidChangeTextDocument(e => {
		if (e.document.languageId === 'riscv' && e.contentChanges.length > 0
			&& vscode.workspace.getConfiguration('riscv-venus').get<boolean>('closeTerminalOnEdit', true)
			&& !VenusDebugSession.running && venusTerminal.exists()) {
			venusTerminal.dispose();
		}
	});
}
