import * as vscode from 'vscode';
import fs from 'fs';
import { randomInt } from 'crypto';
import { ThrottledUpdate } from '../throttledUpdate';

const NONCE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** 32 random characters from [A-Za-z0-9]. */
export function makeNonce(): string {
	let nonce = '';
	for (let i = 0; i < 32; i++) { nonce += NONCE_CHARS[randomInt(NONCE_CHARS.length)]; }
	return nonce;
}

/** Fills the placeholders of a view template, adds the Content Security Policy and the nonce on every script tag. */
export function renderWebviewHtml(
	template: string,
	values: { scriptSrc: string; styleSrc: string; cspSource: string; nonce: string },
	extra: Record<string, string> = {}
): string {
	const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${values.cspSource} data:; style-src ${values.cspSource} 'unsafe-inline'; script-src 'nonce-${values.nonce}';">`;
	let html = template
		.replace(/<head[^>]*>/i, head => `${head}\n\t${csp}`)
		.replace(/<script(?=[\s>])/gi, `<script nonce="${values.nonce}"`)
		.split('${scriptSrc}').join(values.scriptSrc)
		.split('${styleSrc}').join(values.styleSrc);
	// after the CSP/nonce pass, so inserted content is not rewritten
	for (const [k, v] of Object.entries(extra)) { html = html.split('${' + k + '}').join(v); }
	return html;
}

export interface WebviewPanelOptions {
	viewType: string
	title: string
	extensionUri: vscode.Uri
	/** Directory below `<extensionUri>/src` holding the view files. */
	dir: string
	/** File name without extension; `<name>.html`, `.js` and `.css` are loaded. */
	name: string
}

/** Shared lifecycle of the Venus views: one panel, throttled state updates, CSP html. */
export abstract class VenusWebviewPanel {
	protected panel: vscode.WebviewPanel | undefined;
	protected disposables: vscode.Disposable[] = [];
	private throttle = new ThrottledUpdate(() => this.postState());

	protected constructor(private options: WebviewPanelOptions) {}

	/** Sends the current state to the webview. */
	protected abstract postState(): void;

	/** Handles messages from the webview other than `alert`. */
	protected onMessage(_message: any) {}

	/** Extra `${name}` template values, filled in when the html is built. */
	protected extraTemplateValues(): Record<string, string> { return {}; }

	protected schedule() { this.throttle.schedule(); }

	/** Loads the template `name` (same dir) into the open panel, or into the next one shown. */
	protected setTemplate(name: string) {
		this.options = { ...this.options, name };
		if (this.panel) { this.panel.webview.html = this.getHtml(this.panel.webview); }
	}

	/** Sends the pending state now. */
	public flush() { this.throttle.flush(); }

	public show(column?: vscode.ViewColumn, preserveFocus?: boolean) {
		if (this.panel) {
			this.panel.reveal(undefined, preserveFocus);
			return;
		}
		const o = this.options;
		const panel = vscode.window.createWebviewPanel(
			o.viewType,
			o.title,
			{ viewColumn: column ? column : vscode.ViewColumn.Beside, preserveFocus: !!preserveFocus },
			{
				enableScripts: true,
				// only load content from the view's own directory
				localResourceRoots: [vscode.Uri.joinPath(o.extensionUri, 'src', o.dir)]
			}
		);
		this.panel = panel;
		panel.webview.html = this.getHtml(panel.webview);
		panel.onDidDispose(() => this.dispose(), null, this.disposables);
		panel.onDidChangeViewState(() => { if (panel.visible) { this.postState(); } }, null, this.disposables);
		panel.webview.onDidReceiveMessage(m => {
			if (m?.command === 'alert') { vscode.window.showErrorMessage(m.text); return; }
			this.onMessage(m);
		}, null, this.disposables);
	}

	public dispose() {
		this.throttle.dispose();
		this.panel?.dispose();
		this.panel = undefined;
		while (this.disposables.length) { this.disposables.pop()?.dispose(); }
	}

	private getHtml(webview: vscode.Webview): string {
		const o = this.options;
		const file = (ext: string) => vscode.Uri.joinPath(o.extensionUri, 'src', o.dir, `${o.name}.${ext}`);
		return renderWebviewHtml(fs.readFileSync(file('html').fsPath).toString(), {
			scriptSrc: webview.asWebviewUri(file('js')).toString(),
			styleSrc: webview.asWebviewUri(file('css')).toString(),
			cspSource: webview.cspSource,
			nonce: makeNonce()
		}, this.extraTemplateValues());
	}

	/** Posts a message to the webview if it is open. */
	protected post(message: any) { this.panel?.webview.postMessage(message); }
}
