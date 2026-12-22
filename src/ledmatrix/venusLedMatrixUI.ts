import * as vscode from 'vscode'
import { VenusWebviewPanel } from '../webview/venusWebviewPanel';

/**
 * Manages a LED Matrix
 */
export class VenusLedMatrixUI extends VenusWebviewPanel {
	/**
	 * Track the currently panel. Only allow a single panel to exist at a time.
	 */
	public static instance: VenusLedMatrixUI | undefined;

	public static readonly viewType = 'VenusLedMatrixUI';
	private static _extensionUri: vscode.Uri;
	private static _uiState: UIState;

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
		VenusLedMatrixUI.instance?.dispose();
		VenusLedMatrixUI.instance = new VenusLedMatrixUI(extensionUri, uiState);
		return VenusLedMatrixUI.instance
	}

	private constructor(extensionUri?: vscode.Uri, uiState?: UIState) {
		super({
			viewType: VenusLedMatrixUI.viewType,
			title: 'LED Matrix',
			extensionUri: extensionUri ?? VenusLedMatrixUI._extensionUri,
			dir: 'ledmatrix',
			name: 'venusLedMatrixUI'
		})
		if (extensionUri)
			VenusLedMatrixUI._extensionUri = extensionUri
		if (uiState) {
			VenusLedMatrixUI._uiState = uiState;
		} else {
			VenusLedMatrixUI._uiState = new UIState(new LedMatrix(10, 10))
		}
	}

	public dispose() {
		VenusLedMatrixUI.instance = undefined;
		super.dispose();
	}

	protected postState() {
		this.post({command: "loadState", uiState: VenusLedMatrixUI._uiState});
	}

	public ecall(id: number, params: any) : object {
		if (id == 0x100) {
			let x = (params.a1 >>> 16) & 0xFFFF
			let y = params.a1 & 0xFFFF
			VenusLedMatrixUI._uiState.getLedMatrix().setLed(x, y, params.a2 & 0xFFFFFF)
		} else if (id == 0x101) {
			VenusLedMatrixUI._uiState.getLedMatrix().setAllLed(params.a1 & 0xFFFFFF)
		}

		this.schedule();

		return {}
	}

	public resetLedMatrix() {
		VenusLedMatrixUI._uiState.getLedMatrix().resetMatrix();
		this.schedule();
		this.flush();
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
