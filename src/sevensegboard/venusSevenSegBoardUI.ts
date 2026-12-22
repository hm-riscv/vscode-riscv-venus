import * as vscode from 'vscode'
import fs from 'fs'
import { VenusWebviewPanel } from '../webview/venusWebviewPanel';

/**
 * Manages the Seven Segment Board view
 */
export class VenusSevenSegBoardUI extends VenusWebviewPanel {
	/**
	 * Track the currently panel. Only allow a single panel to exist at a time.
	 */
	public static instance: VenusSevenSegBoardUI | undefined;

	public static readonly viewType = 'VenusSevenSegBoardUI';
	private static _extensionUri: vscode.Uri;
	private static _uiState: UIState;

	public static getInstance(): VenusSevenSegBoardUI {
		if (VenusSevenSegBoardUI.instance) {
			return VenusSevenSegBoardUI.instance
		} else {
			VenusSevenSegBoardUI.instance = new VenusSevenSegBoardUI(undefined, VenusSevenSegBoardUI._uiState)
			return VenusSevenSegBoardUI.instance
		}
	}

	/** Closes the old instance if available and opens a new one */
	public static createNewInstance(extensionUri: vscode.Uri, uiState?: UIState): VenusSevenSegBoardUI {
		VenusSevenSegBoardUI.instance?.dispose();
		VenusSevenSegBoardUI.instance = new VenusSevenSegBoardUI(extensionUri, uiState)
		return VenusSevenSegBoardUI.instance
	}

	private constructor(extensionUri?: vscode.Uri, uiState?: UIState) {
		super({
			viewType: VenusSevenSegBoardUI.viewType,
			title: 'Seven Segment Board',
			extensionUri: extensionUri ?? VenusSevenSegBoardUI._extensionUri,
			dir: 'sevensegboard',
			name: 'venusSevenSegBoardUI'
		})
		if (extensionUri) {
			VenusSevenSegBoardUI._extensionUri = extensionUri;
		}
		if (uiState) {
			VenusSevenSegBoardUI._uiState = uiState;
		} else {
			VenusSevenSegBoardUI._uiState = new UIState();
		}
	}

	public dispose() {
		VenusSevenSegBoardUI.instance = undefined;
		super.dispose();
	}

	public show(column? : vscode.ViewColumn, preserveFocus? : boolean) {
		VenusSevenSegBoardUI._uiState.reset()
		super.show(column, preserveFocus);
	}

	protected postState() {
		this.post({command: "loadState", uiState: VenusSevenSegBoardUI._uiState});
	}

	protected onMessage(message: any) {
		if (message.command === 'button_pressed') {
			VenusSevenSegBoardUI._uiState.setButtonPressed(message.which);
			this.postState();
		}
	}

	protected extraTemplateValues() {
		const svg = vscode.Uri.joinPath(VenusSevenSegBoardUI._extensionUri, 'src', 'sevensegboard', 'board.svg');
		return { svgSource: fs.readFileSync(svg.fsPath).toString() };
	}

	public ecall(id: number, params: any) : object {
		var result = {}
		if (id == 0x120) {
			VenusSevenSegBoardUI._uiState.setSegments(params.a1, params.a2)
		} else if (id == 0x121) {
			VenusSevenSegBoardUI._uiState.setLed(params.a1)
		} else if (id == 0x122) {
			var pressed : number = 0
			if (VenusSevenSegBoardUI._uiState.getAndResetButtonPressed(0))
				pressed |= 1
			if (VenusSevenSegBoardUI._uiState.getAndResetButtonPressed(1))
				pressed |= 2
			result = { "a0": pressed }
		}

		this.schedule();
		return result
	}
}

export class UIState {
	private led : boolean[]
	private sevenSegment0 : boolean[]
	private sevenSegment1 : boolean[]
	private buttonPressed : boolean[]

	constructor(){
		this.reset();
	}

	setLed(values: number) {
		this.led[0] = (values & 0x1) == 0x1
		this.led[1] = (values & 0x2) == 0x2
	}

	setSegments(values: number, mask: number) {
		for (let i = 0; i < 8; i++) {
			let seg0 = (values >> i) & 0x1
			let seg0_mask = (mask >> i) & 0x1
			let seg1 = (values >> (i+8)) & 0x1
			let seg1_mask = (mask >> (i+8)) & 0x1

			this.sevenSegment0[i] = ((seg0 & seg0_mask) == 1)
			this.sevenSegment1[i] = ((seg1 & seg1_mask) == 1)
		}
	}

	setButtonPressed(value: number) {
		this.buttonPressed[value] = true;
	}

	getAndResetButtonPressed(value: number) : boolean {
		var pressed : boolean = this.buttonPressed[value]
		this.buttonPressed[value] = false
		return pressed
	}

	reset() {
		this.led = Array<boolean>(2).fill(false)
		this.sevenSegment0 = Array<boolean>(8).fill(false)
		this.sevenSegment1 = Array<boolean>(8).fill(false)
		this.buttonPressed = Array<boolean>(2).fill(false)
	}

}
