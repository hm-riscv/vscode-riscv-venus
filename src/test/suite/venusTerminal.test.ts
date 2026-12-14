import * as assert from 'assert';
import { normalizeNewlines } from '../../terminal/venusTerminal';

suite('normalizeNewlines', () => {
  test('converts every LF to CRLF', () => {
    assert.strictEqual(normalizeNewlines("a\nb\nc\n"), "a\r\nb\r\nc\r\n");
  });

  test('keeps CRLF without doubling the CR', () => {
    assert.strictEqual(normalizeNewlines("a\r\nb\r\n"), "a\r\nb\r\n");
  });

  test('converts bare CR to CRLF', () => {
    assert.strictEqual(normalizeNewlines("a\rb"), "a\r\nb");
  });

  test('converts LFCR to CRLF', () => {
    assert.strictEqual(normalizeNewlines("a\n\rb"), "a\r\nb");
  });
});
