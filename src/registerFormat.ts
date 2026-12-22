/** Values of `riscv-venus.variableFormat`, in the order the status bar cycles through them. */
export const REGISTER_FORMATS = ['hex', 'decimal', 'unsigned', 'binary', 'ascii'] as const;
export const REGISTER_FORMAT_LABELS: Record<string, string> = { hex: 'Hex', decimal: 'Dec', unsigned: 'UDec', binary: 'Bin', ascii: 'ASCII' };

/** Formats a 32-bit integer register value. Unknown formats fall back to hex. */
export function formatRegister(value: number, format: string): string {
	const u = value >>> 0;
	switch (format) {
		case 'binary': return u.toString(2).padStart(32, '0');
		case 'decimal': return (value | 0).toString(10);
		case 'unsigned': return u.toString(10);
		case 'ascii': return [24, 16, 8, 0].map(shift => (u >>> shift) & 0xFF).map(b => b >= 0x20 && b <= 0x7E ? String.fromCharCode(b) : '.').join('');
		default: return '0x' + u.toString(16).toUpperCase().padStart(8, '0');
	}
}

/** Parses user input in the given format; `0x…` works in every format. Returns NaN if the input is not a 32-bit value. */
export function parseRegister(text: string, format: string): number {
	const t = text.trim();
	let n = NaN;
	if (/^[+-]?0x[0-9a-f]+$/i.test(t)) {
		n = parseInt(t, 16);
	} else if (format === 'ascii') {
		// the inverse of the display: 1 to 4 characters, big-endian, each one byte
		const codes = [...text].map(c => c.charCodeAt(0));
		n = codes.length >= 1 && codes.length <= 4 && codes.every(c => c <= 0xFF) ? codes.reduce((acc, c) => acc * 256 + c, 0) : NaN;
	} else if (format === 'binary') {
		n = /^[01]+$/.test(t) ? parseInt(t, 2) : NaN;
	} else if (format === 'hex') {
		n = /^[0-9a-f]+$/i.test(t) ? parseInt(t, 16) : NaN;
	} else {
		n = /^[+-]?\d+$/.test(t) ? parseInt(t, 10) : NaN;
	}
	return n >= -0x80000000 && n <= 0xFFFFFFFF ? n : NaN;
}

/**
 * What a debug session does on a settings change: 'refresh' the shown variables, 'stop' (today's behaviour,
 * sends a 'settings changed' stop) or nothing. A variableFormat-only change never pauses a running program.
 * @param keys the top-level keys of the riscv-venus configuration
 */
export function settingsChangeAction(affects: (section: string) => boolean, keys: string[], stopped: boolean): 'refresh' | 'stop' | undefined {
	if (!affects('riscv-venus.variableFormat') || keys.some(k => k !== 'variableFormat' && affects('riscv-venus.' + k))) { return 'stop'; }
	return stopped ? 'refresh' : undefined;
}
