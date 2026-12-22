const vscode = acquireVsCodeApi();

const byId = id => document.getElementById(id);
const post = message => vscode.postMessage(message);

byId('layout').addEventListener('click', () => post({ command: 'setLayout', layout: 'new' }));
byId('mem-move').addEventListener('change', e => {
	if (e.target.value !== '') {
		post({ command: 'moveMemoryLocation', memAddress: e.target.value });
		e.target.value = '';
	}
});
byId('mem-up').addEventListener('click', () => post({ command: 'moveMemoryUp' }));
byId('mem-down').addEventListener('click', () => post({ command: 'moveMemoryDown' }));
byId('address-jump').addEventListener('change', e => {
	const segment = e.target.value;
	e.target.selectedIndex = 0;
	post({ command: 'moveMemoryJump', segment });
});
byId('display-settings').addEventListener('change', e => post({ command: 'updateDisplayType', displayType: e.target.value }));
byId('display-rows').addEventListener('change', e => post({ command: 'updateBytesPerRow', bytesPerRow: e.target.value }));

/**
 * Handle communciation from debug extension to web view
 */
window.addEventListener('message', event => {
	const message = event.data; // The JSON data our extension sent
	if (message.command === 'updateMemory') {
		// the extension keeps the settings; a reloaded view shows them again
		byId('display-settings').value = message.displayType;
		byId('display-rows').value = String(message.bytesPerRow);
		for (const { rowIdx, rowAddr, bytes } of message.lines) {
			renderMemoryRow(rowIdx, rowAddr, bytes);
		}
	}
});

post({ command: 'ready' });

/**
 * Source: RendererOriginal.kt
 */
function cleanTableRow(row) {
	for (const n of row.childNodes) {
		if (!(n instanceof HTMLTableCellElement)) {
			row.removeChild(n);
		}
	}
	return row;
}

function getDisplayType() {
	return document.getElementById('display-settings').value;
}

/**
 * Source: RendererOriginal.kt
 * slightly modified due to language differences (kt => js)
 * @param {number} rowIdx
 * @param {number} rowAddr
 * @param {Array<string>} bytes in hex, bin, dec, ascii or unsigned encoding
 */
function renderMemoryRow(rowIdx, rowAddr, bytes) {
	// Main row triggers change of visibility of columns
	if (rowIdx == 0) {
		formatMemTable(bytes.length);
	} 
	// Update table cells according to sent data
	let row = document.getElementById("mem-row-" + rowIdx);
	row = cleanTableRow(row);
	const tdAddress = row.childNodes[0];
	if (rowAddr >= 0) {
		tdAddress.textContent = "0x" + rowAddr.toString(16).toUpperCase().padStart(8, "0");
		for (let i = 0; i < bytes.length; i++) {
			const byte = bytes[i];
			const tdByte = row.childNodes[i + 1];
			tdByte.textContent = byte;
		}
	} else {
		tdAddress.textContent = "----------";
		for (let i = 0; i < 4; i++) {
			const tdByte = row.childNodes[i + 1];
			tdByte.textContent = "--";
		}
	}
}

/**
 * formatMemTable: formats the HTML memory table according to the lines per
 * row that shall be shown by hiding superfluous columns and adjusting headers
 * @param {number} colPerRow  number of columns to show per row
 *     (the only valid numbers are 1, 2, and 4 [and the unused 3])
 */
function formatMemTable(colPerRow) {
	// Set column header text
	document.getElementById('memcolumn0-hdr').textContent = (colPerRow == 1) ? "Value" : "+0";
	// Hide superfluous columns
	for (var colIndex = 1; colIndex < 4; colIndex++) { // 1..3 since 0 does not need to be processed
		var colElems = document.getElementsByClassName("memcolumn" + colIndex + "-cell");
		var newStyle = (colIndex < colPerRow) ? "table-cell" : "none"; // "none" for hiding an element
		for (var i = 0; i < colElems.length; i++) {
			colElems[i].style.display = newStyle;
		}			
	}
}
