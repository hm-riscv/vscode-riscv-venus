import * as vscode from 'vscode'
import fs from 'fs'
import { ThrottledUpdate } from '../throttledUpdate'

/**
 * Manages a LED Matrix
 */
export class VenusLedMatrixUI {
	/**
	 * Track the currently panel. Only allow a single panel to exist at a time.
	 */
	public static instance: VenusLedMatrixUI | undefined;

	public static readonly viewType = 'VenusLedMatrixUI';
	private _panel: vscode.WebviewPanel;
	private static _extensionUri: vscode.Uri;
	private _disposables: vscode.Disposable[] = [];
	private static _uiState: UIState;
	private _throttle = new ThrottledUpdate(() => this._update());


	public static getInstance(): VenusLedMatrixUI {
		if (VenusLedMatrixUI.instance) {
			return VenusLedMatrixUI.instance
		} else {
			VenusLedMatrixUI.instance = new VenusLedMatrixUI(undefined, VenusLedMatrixUI._uiState)
			return VenusLedMatrixUI.instance
		}
	}

	/** Closes the old instance if available and opens a new one */
	public static createNewInstance(extensionUri?: vscode.Uri, uiState?: UIState): VenusLedMatrixUI {
		if (VenusLedMatrixUI.instance) {
			VenusLedMatrixUI.instance.dispose();
			VenusLedMatrixUI.instance = new VenusLedMatrixUI(extensionUri, uiState)
		} else {
			VenusLedMatrixUI.instance = new VenusLedMatrixUI(extensionUri, uiState)
		}
		return VenusLedMatrixUI.instance
	}

	private constructor(extensionUri?: vscode.Uri, uiState?: UIState) {
		if (extensionUri)
			VenusLedMatrixUI._extensionUri = extensionUri
		if (uiState) {
			VenusLedMatrixUI._uiState = uiState;
		} else {
			VenusLedMatrixUI._uiState = new UIState(new LedMatrix(10, 10))
		}
	}

	public dispose() {
		this._throttle.dispose();
		VenusLedMatrixUI.instance = undefined;

		// Clean up our resources
		if (this._panel != null) {
			this._panel.dispose();
		}

		while (this._disposables.length) {
			const x = this._disposables.pop();
			if (x) {
				x.dispose();
			}
		}
	}

	public show(column? : vscode.ViewColumn) {
		// If we already have a panel, show it.
		if (VenusLedMatrixUI.instance?._panel) {
			VenusLedMatrixUI.instance._panel.reveal();
		} else {
			this._addPanel(column);
		}
	}

	private _addPanel(column? : vscode.ViewColumn) {

		// Otherwise, create a new panel.
		const panel = vscode.window.createWebviewPanel(
			VenusLedMatrixUI.viewType,
			'LED Matrix',
			column ? column : vscode.ViewColumn.Beside,
			{
				// Enable javascript in the webview
				enableScripts: true,

				// And restrict the webview to only loading content from our extension's `ledmatrix` directory.
				localResourceRoots: [vscode.Uri.joinPath(VenusLedMatrixUI._extensionUri, 'src', 'ledmatrix')]
			}
		);

		this._panel = panel;

		// Set the webview's initial html content
		const webview = this._panel.webview;
		this._panel.webview.html = this._getHtmlForWebview(webview);

		// Listen for when the panel is disposed
		// This happens when the user closes the panel or when the panel is closed programatically
		this._panel.onDidDispose(() => this.dispose(), null, this._disposables);

		// Update the content based on view changes
		this._panel.onDidChangeViewState(
			e => {
				if (this._panel.visible) {
					this._update();
				}
			},
			null,
			this._disposables
		);

		// Handle messages from the webview
		this._panel.webview.onDidReceiveMessage(
			message => {
				switch (message.command) {
					case 'alert':
						vscode.window.showErrorMessage(message.text);
						return;
				}
			},
			null,
			this._disposables
		);
	}

	private _update() {
		this._panel?.webview.postMessage({command: "loadState", uiState: VenusLedMatrixUI._uiState})
	}

	private _getHtmlForWebview(webview: vscode.Webview, ) {

		const htmlPathOnDisk = vscode.Uri.joinPath(VenusLedMatrixUI._extensionUri, '/src/ledmatrix/venusLedMatrixUI.html');
		var htmlpath = htmlPathOnDisk.fsPath;
		var html = fs.readFileSync(htmlpath).toString();

		const onDiskPath = vscode.Uri.joinPath(VenusLedMatrixUI._extensionUri, '/src/ledmatrix/venusLedMatrixUI.js');
		const scriptSrc = webview.asWebviewUri(onDiskPath);
		html = html.replace('${scriptSrc}', scriptSrc.toString());

		const stylePath = vscode.Uri.joinPath(VenusLedMatrixUI._extensionUri, '/src/ledmatrix/venusLedMatrixUI.css');
		const styleSrc = webview.asWebviewUri(stylePath);
		html = html.replace('${styleSrc}', styleSrc.toString());

		return html;
	}

	public ecall(id: number, params: any) : object {
		if (id == 0x100) {
			let x = (params.a1 >>> 16) & 0xFFFF
			let y = params.a1 & 0xFFFF
			VenusLedMatrixUI._uiState.getLedMatrix().setLed(x, y, params.a2 & 0xFFFFFF)
		} else if (id == 0x101) {
			VenusLedMatrixUI._uiState.getLedMatrix().setAllLed(params.a1 & 0xFFFFFF)
		}

		this._throttle.schedule()

		return {}
	}

	/** Sends the pending state now. */
	public flush() {
		this._throttle.flush();
	}

	public resetLedMatrix() {
		VenusLedMatrixUI._uiState.getLedMatrix().resetMatrix();
		this._throttle.schedule();
		this._throttle.flush();
	}
}

export class UIState {
	private ledMatrix: LedMatrix

	constructor(ledMatrix: LedMatrix){
		this.ledMatrix = ledMatrix;
	};

	public getLedMatrix(): LedMatrix {
		return this.ledMatrix
	}
}

export class LedMatrix {
	/** Packed colors, 0xRRGGBB */
	private ledState: number[]
	readonly xCount: number
	readonly yCount: number

	setLed(x: number, y: number, color: number) {
		if (x < this.xCount && y < this.yCount) {
			this.ledState[x + y*this.xCount] = color
		}
	}

	getLed(x: number, y: number): number {
		return this.ledState[x + y*this.xCount]
	}

	setAllLed(color: number) {
		this.ledState = Array<number>(this.xCount * this.yCount).fill(color)
	}

	resetMatrix() {
		this.setAllLed(0)
	}

	/** The length of the led state needs to be xSize * ySize.
	 * Otherwise the leds are initialized as all off/black.
	 */
	constructor(xSize: number, ySize: number, ledState?: number[]){
		this.xCount = xSize;
		this.yCount = ySize;
		if (ledState == null || ledState.length != (xSize * ySize)) {
			this.resetMatrix();
		} else {
			this.ledState = ledState;
		}
	};
}
