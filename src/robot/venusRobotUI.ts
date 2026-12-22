import * as vscode from 'vscode'
import { VenusWebviewPanel } from '../webview/venusWebviewPanel';

/**
 * Manages the Robot view
 */
export class VenusRobotUI extends VenusWebviewPanel {
	/**
	 * Track the currently panel. Only allow a single panel to exist at a time.
	 */
	public static instance: VenusRobotUI | undefined;

	public static readonly viewType = 'VenusRobotUI';
	private static _extensionUri: vscode.Uri;
	private static _uiState: UIState;

	public static getInstance(): VenusRobotUI {
		if (VenusRobotUI.instance) {
			return VenusRobotUI.instance
		} else {
			VenusRobotUI.instance = new VenusRobotUI(undefined, VenusRobotUI._uiState)
			return VenusRobotUI.instance
		}
	}

	/** Closes the old instance if available and opens a new one */
	public static createNewInstance(extensionUri: vscode.Uri, uiState?: UIState): VenusRobotUI {
		VenusRobotUI.instance?.dispose();
		VenusRobotUI.instance = new VenusRobotUI(extensionUri, uiState)
		return VenusRobotUI.instance
	}

	private constructor(extensionUri?: vscode.Uri, uiState?: UIState) {
		super({
			viewType: VenusRobotUI.viewType,
			title: 'Robot',
			extensionUri: extensionUri ?? VenusRobotUI._extensionUri,
			dir: 'robot',
			name: 'venusRobotUI'
		})
		if (extensionUri)
			VenusRobotUI._extensionUri = extensionUri
		if (uiState) {
			VenusRobotUI._uiState = uiState;
		} else {
			VenusRobotUI._uiState = new UIState(new LedMatrix())
		}
	}

	public dispose() {
		VenusRobotUI.instance = undefined;
		super.dispose();
	}

	protected postState() {
		this.post({command: "loadState", uiState: VenusRobotUI._uiState});
	}

	public ecall(id : number, params : any) : object {
		if (id != 0x110) return {};
		let row : number = params.a1;
		let values : number = params.a2;
		VenusRobotUI._uiState.getLedMatrix().setLedRow(row, values)
		this.schedule();
		return {}
	}

	public resetLedMatrix() {
		VenusRobotUI._uiState.getLedMatrix().resetMatrix()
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
	private ledState : number[]
	private rows : number = 12

	setLedRow(row: number, values: number) {
		if (row < this.rows){
			this.ledState[row] = values
		}
	}

	resetMatrix() {
		this.ledState = Array<number>(this.rows).fill(0)
	}

	constructor(ledState?: number[]){
		if (ledState == null || ledState.length == this.rows) {
			this.resetMatrix();
		} else {
			this.ledState = ledState;
		}
	};
}
