import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

export interface DapEvent { event: string; body: any; }

export interface TestSession {
  session: vscode.DebugSession;
  events: DapEvent[];
  /** Resolves with the body of the first recorded or future event that matches. */
  waitFor(event: string, pred?: (body: any) => boolean, timeoutMs?: number): Promise<any>;
  stop(): Promise<void>;
}

const THREAD_ID = 1;
// First event of a new session: the test host may stall ~15 s before the launch.
const DEFAULT_TIMEOUT_MS = 45000;

// Events per session, keyed by the unique configuration name.
const recorded = new Map<string, DapEvent[]>();
const listeners = new Set<() => void>();
let trackerRegistered = false;

function registerTracker() {
  if (trackerRegistered) { return; }
  trackerRegistered = true;
  vscode.debug.registerDebugAdapterTrackerFactory('venus', {
    createDebugAdapterTracker(session) {
      const events: DapEvent[] = [];
      recorded.set(session.name, events);
      return {
        onDidSendMessage(m: any) {
          if (m && m.type === 'event') {
            events.push({ event: m.event, body: m.body });
            listeners.forEach(l => l());
          }
        },
      };
    },
  });
}

let counter = 0;
let firstLaunchDone = false;

// The first launch loads the Venus driver, whose 5 ms init timer throws a ClassCastException
// (no real DOM here; pre-existing). Absorb exactly that error, like runtime.test.ts does, so it does not fail a test.
// The swallow listener stays until the first ClassCastException is seen or the first session terminated (whichever
// first), so no timing guess decides; any other uncaught error is forwarded to the original listeners.
// Exported for tests that activate the extension (and so load the driver) before any session.
export function absorbInitError(sessionEnded: Promise<void>): void {
  if (firstLaunchDone) { return; }
  firstLaunchDone = true;
  const saved = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  const restore = () => {
    process.removeListener('uncaughtException', swallow);
    saved.forEach(l => process.on('uncaughtException', l));
  };
  const swallow = (e: any, origin: any) => {
    if (/ClassCastException/.test(String(e?.message ?? e) + String(e?.constructor?.name))) { restore(); return; }
    restore();
    // other errors keep failing the run as before; with no listener Node would exit, so rethrow asynchronously
    if (saved.length) { saved.forEach(l => (l as any)(e, origin)); } else { setImmediate(() => { throw e; }); }
  };
  process.on('uncaughtException', swallow);
  sessionEnded.then(() => { if (process.listeners('uncaughtException').includes(swallow)) { restore(); } });
}

export function writeProgram(source: string, name = 'test.s'): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'venus-e2e-')), name);
  fs.writeFileSync(file, source);
  return fs.realpathSync.native(file); // canonical: no 8.3 short names or drive-letter case differences on Windows
}

function sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }

export async function startSession(program: string, extra: Partial<vscode.DebugConfiguration> = {}): Promise<TestSession> {
  registerTracker();
  const name = `test-${process.pid}-${++counter}`;
  const config: vscode.DebugConfiguration = {
    type: 'venus', request: 'launch', name, program, stopOnEntry: false, ...extra,
  };
  let session: vscode.DebugSession | undefined;
  const started = vscode.debug.onDidStartDebugSession(s => { if (s.name === name) { session = s; } });
  let terminated = false;
  let markEnded!: () => void;
  const sessionEnded = new Promise<void>(r => { markEnded = r; });
  const ended = vscode.debug.onDidTerminateDebugSession(s => { if (s.name === name) { terminated = true; markEnded(); listeners.forEach(l => l()); } });
  try {
    absorbInitError(sessionEnded);
    const ok = await vscode.debug.startDebugging(undefined, config);
    if (!ok || !session) { throw new Error('startDebugging failed for ' + program); }
  } catch (e) {
    started.dispose(); ended.dispose();
    // never leave a launched session without an owner
    if (session) { try { await vscode.debug.stopDebugging(session); } catch { /* best effort */ } }
    throw e;
  }
  started.dispose();
  const s = session;
  const events = recorded.get(name) ?? [];

  const waitFor: TestSession['waitFor'] = (event, pred = () => true, timeoutMs = DEFAULT_TIMEOUT_MS) =>
    new Promise((resolve, reject) => {
      const find = () => events.find(e => e.event === event && pred(e.body));
      const done = (fn: () => void) => { clearTimeout(timer); listeners.delete(check); fn(); };
      const check = () => {
        const hit = find();
        if (hit) { done(() => resolve(hit.body)); }
      };
      const timer = setTimeout(() => done(() => reject(new Error(
        `timeout after ${timeoutMs} ms waiting for '${event}'; saw: ${events.map(e => e.event + (e.body?.reason ? ':' + e.body.reason : '')).join(', ')}`))), timeoutMs);
      listeners.add(check);
      check();
    });

  return {
    session: s,
    events,
    waitFor,
    async stop() {
      try {
        if (!terminated) {
          await vscode.debug.stopDebugging(s);
          for (let i = 0; i < 400 && !terminated; i++) { await sleep(50); }
          if (!terminated) { throw new Error('session did not terminate within 20 s'); }
        }
      } finally {
        ended.dispose();
        recorded.delete(name);
      }
    },
  };
}

async function frames(s: TestSession) {
  const st = await s.session.customRequest('stackTrace', { threadId: THREAD_ID });
  return st.stackFrames as { id: number; name: string; line: number }[];
}

export async function stackTop(s: TestSession): Promise<{ line: number, name: string }> {
  const top = (await frames(s))[0];
  return { line: top.line, name: top.name };
}

/** Value string of a register in the top frame; names look like 'x10 (a0)  ', so 'a0' and 'x10' both match. */
export async function register(s: TestSession, name: string): Promise<string> {
  const top = (await frames(s))[0];
  const { scopes } = await s.session.customRequest('scopes', { frameId: top.id });
  for (const scope of scopes) {
    const { variables } = await s.session.customRequest('variables', { variablesReference: scope.variablesReference });
    const v = variables.find((x: any) => {
      const n: string = x.name.trim();
      return n === name || n.split(/[\s()]+/).includes(name);
    });
    if (v) { return v.value; }
  }
  throw new Error('register not found: ' + name);
}

/** Variables of the 'Integer' scope of the top frame (the registers x0..x31 that are currently shown). */
export async function integerVariables(s: TestSession): Promise<{ name: string, value: string }[]> {
  const top = (await frames(s))[0];
  const { scopes } = await s.session.customRequest('scopes', { frameId: top.id });
  const integer = scopes.find((x: any) => x.name === 'Integer');
  if (!integer) { throw new Error('Integer scope not found; saw: ' + scopes.map((x: any) => x.name).join(', ')); }
  const { variables } = await s.session.customRequest('variables', { variablesReference: integer.variablesReference });
  return variables;
}

/**
 * Clears every `riscv-venus.*` override so the next launch re-applies the package.json defaults.
 * The adapter runs from the webpack bundle (dist/extension.js), a different module instance than the one tests
 * require from out/, and applySettings() reads these values at every launch, so configuration is the only reach.
 * Async because configuration updates are. Call between sessions: a change makes a live session send a
 * 'settings changed' stop.
 */
export async function resetSimulatorDefaults(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('riscv-venus');
  const keys = Object.keys(require('../../../../package.json').contributes.configuration.properties)
    .map(k => k.replace(/^riscv-venus\./, ''));
  for (const key of keys) {
    const i = cfg.inspect(key);
    if (i?.globalValue !== undefined) { await cfg.update(key, undefined, vscode.ConfigurationTarget.Global); }
    if (i?.workspaceValue !== undefined) { await cfg.update(key, undefined, vscode.ConfigurationTarget.Workspace); }
  }
}
