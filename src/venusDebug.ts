/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import {
	Logger, logger,
	LoggingDebugSession,
	InitializedEvent, TerminatedEvent, StoppedEvent, BreakpointEvent, OutputEvent, InvalidatedEvent,
	ProgressStartEvent, ProgressUpdateEvent, ProgressEndEvent,
	Thread, StackFrame, Scope, Source, Handles, Breakpoint, Variable, ContinuedEvent, MemoryEvent
} from '@vscode/debugadapter';
import { DebugProtocol } from '@vscode/debugprotocol';
import path, { basename } from 'path';
import { VenusBreakpoint, VenusRuntime, VenusSettings } from './venusRuntime';
import { workspace, languages, Disposable, window, ViewColumn, TextEditor, commands, Uri, TextDocument } from 'vscode';
import { AssemblyView, riscvDisassemblyProvider } from './assemblyView';
import { DisassemblyDecoratorProvider } from './assemblyDecorator';
import * as helpers from './venusHelpers';
import { VenusRenderer } from './venusRenderer';
import { VenusLedMatrixUI, LedMatrix, UIState } from './ledmatrix/venusLedMatrixUI';
import { VenusRobotUI } from './robot/venusRobotUI';
import { VenusSevenSegBoardUI } from './sevensegboard/venusSevenSegBoardUI';
import { MemoryUI } from './memoryui/memoryUI';
import { LIST_END, readMemory, simulatorSource, writeError, writeMemory } from './memoryui/memoryModel';
import { venusTerminal } from './terminal/venusTerminal';
import { JsonObjectExpression } from 'typescript';
import { Subject } from 'await-notify';
import { formatRegister, parseRegister, settingsChangeAction } from './registerFormat';

const riscvAsmScheme = 'venus_asm';
/** Most bytes one readMemory request returns. */
const MAX_READ = 0x10000;

const regNames = new Map([
	["0", "zero"],
	["1", "ra"],
	["2", "sp"],
	["3", "gp"],
	["4", "tp"],
	["5", "t0"],
	["6", "t1"],
	["7", "t2"],
	["8", "s0"],
	["9", "s1"],
	["10", "a0"],
	["11", "a1"],
	["12", "a2"],
	["13", "a3"],
	["14", "a4"],
	["15", "a5"],
	["16", "a6"],
	["17", "a7"],
	["18", "s2"],
	["19", "s3"],
	["20", "s4"],
	["21", "s5"],
	["22", "s6"],
	["23", "s7"],
	["24", "s8"],
	["25", "s9"],
	["26", "s10"],
	["27", "s11"],
	["28", "t3"],
	["29", "t4"],
	["30", "t5"],
	["31", "t6"],
]);

function timeout(ms: number) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * This interface describes the debug-specific launch attributes (which are not
 * part of the Debug Adapter Protocol). The schema for these attributes lives in
 * the package.json of the extension. The interface should always match this
 * schema.
 */
interface LaunchRequestArguments extends DebugProtocol.LaunchRequestArguments {
	/** An absolute path to the "program" to debug. */
	program: string;
	/** Automatically stop target after launch. If not specified, target does not stop. */
	stopOnEntry?: boolean;
	/** If we should stop at Breakpoints. If set false the program executes without debugging. */
	stopAtBreakpoints?: boolean;
	/** enable logging the Debug Adapter Protocol */
	trace?: boolean;
	/** open views on start */
	openViews?: string[];
	/** The ledMatrix Size as an Json Object in the format {"x": 10, "y": 10} */
	ledMatrixSize?;
}

export class VenusDebugSession extends LoggingDebugSession {

	// we don't support multiple threads, so we can use a hardcoded ID for the default thread
	private static _threadId = 1;
	/** True from the start of launchRequest until the session is disconnected or disposed. */
	private static current: VenusDebugSession | undefined;
	public static get running(): boolean { return VenusDebugSession.current !== undefined; }
	/** A session waits at a stop: memory may be edited. */
	public static get stopped(): boolean { return VenusDebugSession.current !== undefined && VenusRuntime.idle; }
	// a Mock runtime (or debugger)
	private _runtime: VenusRuntime;
	private _variableHandles = new Handles<string>();
	private _configurationDone = new Subject();
	private _openedViews = new Set<string>();

	private _cancelationTokens = new Map<number, boolean>();
	//private _isLongrunning = new Map<number, boolean>();

	private _reportProgress = false;
	private _supportsInvalidated = false;
	/** True while the program is paused (after a 'stopped' event, until the next run or step request). */
	private _stopped = false;
	private _configListener: Disposable;
	private _progressId = 10000;
	private _cancelledProgressId: string | undefined = undefined;
	private _isProgressCancellable = true;

	/**
	 * Creates a new debug adapter that is used for one debug session.
	 * We configure the default implementation of a debug adapter here.
	 */
	public constructor() {
		super("mock-debug.txt");

		// this debugger uses 1-based lines and columns
		this.setDebuggerLinesStartAt1(true);
		this.setDebuggerColumnsStartAt1(false);
		this._runtime = new VenusRuntime();

		this._configListener = workspace.onDidChangeConfiguration(e => {
			const cfg = workspace.getConfiguration('riscv-venus');
			const keys = Object.keys(cfg).filter(k => typeof (cfg as any)[k] !== 'function');
			const action = settingsChangeAction(section => e.affectsConfiguration(section), keys, this._stopped);
			if (action === 'refresh' && this._supportsInvalidated) {
				this.sendEvent(new InvalidatedEvent(['variables']));
			} else if (action) {
				this.sendEvent(new StoppedEvent('settings changed', VenusDebugSession._threadId));
			}
		});
		// setup event handlers
		// Can listen to this events with DebugAdapterTracker: https://code.visualstudio.com/api/references/vscode-api#DebugAdapterTracker
		this._runtime.on('stopOnEntry', () => {
			this.flushViews();
			this.updateAssemblyViewDecorator();
			this.sendEvent(new StoppedEvent('entry', VenusDebugSession._threadId));
		});
		this._runtime.on('stopOnStep', () => {
			this.flushViews();
			this.updateAssemblyViewDecorator();
			this.sendEvent(new StoppedEvent('step', VenusDebugSession._threadId));
		});
		this._runtime.on('stopOnBreakpoint', () => {
			this.flushViews();
			this.updateAssemblyViewDecorator();
			this.sendEvent(new StoppedEvent('breakpoint', VenusDebugSession._threadId));
		});
		this._runtime.on('stopOnDataBreakpoint', () => {
			this.flushViews();
			this.sendEvent(new StoppedEvent('data breakpoint', VenusDebugSession._threadId));
		});
		this._runtime.on('stopOnException', () => {
			this.flushViews();
			this.sendEvent(new StoppedEvent('exception', VenusDebugSession._threadId));
		});
		this._runtime.on('breakpointValidated', (bp: VenusBreakpoint) => {
			this.sendEvent(new BreakpointEvent('changed', <DebugProtocol.Breakpoint>{ verified: bp.verified, id: bp.id }));
		});
		this._runtime.on('continue', () => {
			this.sendEvent(new ContinuedEvent(VenusDebugSession._threadId, true));
		});
		this._runtime.on('output', (text, filePath, line, column) => {
			const e: DebugProtocol.OutputEvent = new OutputEvent(`${text}\n`);

			if (text === 'start' || text === 'startCollapsed' || text === 'end') {
				e.body.group = text;
				e.body.output = `group-${text}\n`;
			}

			e.body.source = this.createSource(filePath);
			e.body.line = this.convertDebuggerLineToClient(line);
			e.body.column = this.convertDebuggerColumnToClient(column);
			this.sendEvent(e);
		});
		this._runtime.on('end', () => {
			this.flushViews();
			this.sendEvent(new TerminatedEvent());
		});
	}

	/**
	 * The 'initialize' request is the first request called by the frontend
	 * to interrogate the features the debug adapter provides.
	 * https://microsoft.github.io/debug-adapter-protocol/specification
	 */
	protected initializeRequest(response: DebugProtocol.InitializeResponse, args: DebugProtocol.InitializeRequestArguments): void {

		if (args.supportsProgressReporting) {
			this._reportProgress = true;
		}
		this._supportsInvalidated = args.supportsInvalidatedEvent === true;

		// build and return the capabilities of this debug adapter:
		response.body = response.body || {};

		// the adapter implements the configurationDoneRequest.
		response.body.supportsConfigurationDoneRequest = true;

		// the adapter supports changing register values.
		response.body.supportsSetVariable = true;

		// make VS Code to use 'evaluate' when hovering over source
		response.body.supportsEvaluateForHovers = true;

		// make VS Code to show a 'step back' button
		response.body.supportsStepBack = false;

		// make VS Code to support data breakpoints
		response.body.supportsDataBreakpoints = true;

		// make VS Code to support completion in REPL
		response.body.supportsCompletionsRequest = true;
		response.body.completionTriggerCharacters = [ ".", "[" ];

		// make VS Code to send cancelRequests
		response.body.supportsCancelRequest = true;

		// make VS Code send the breakpointLocations request
		response.body.supportsBreakpointLocationsRequest = false;

		// TODO Test if this works reliably now
		response.body.supportsRestartRequest = false;
		// Doesn't seem to be supported for now
		// response.body.supportsDisassembleRequest = true;

		// "View Binary Data" on registers and memory edits from VS Code
		response.body.supportsReadMemoryRequest = true;
		response.body.supportsWriteMemoryRequest = true;

		this.sendResponse(response);

		// since this debug adapter can accept configuration requests like 'setBreakpoint' at any time,
		// we request them early by sending an 'initializeRequest' to the frontend.
		// The frontend will end the configuration sequence by calling 'configurationDone' request.
		this.sendEvent(new InitializedEvent());
	}

	/**
	 * Called at the end of the configuration sequence.
	 * Indicates that all breakpoints etc. have been sent to the DA and that the 'launch' can start.
	 */
	protected configurationDoneRequest(response: DebugProtocol.ConfigurationDoneResponse, args: DebugProtocol.ConfigurationDoneArguments): void {
		super.configurationDoneRequest(response, args);

		// notify the launchRequest that configuration has finished
		this._configurationDone.notify();
	}

	protected async launchRequest(response: DebugProtocol.LaunchResponse, args: LaunchRequestArguments) {
		VenusDebugSession.current = this;

		venusTerminal.appendText('\n');
		venusTerminal.appendText(`-------------------------------------------------------------------------------------------\n`);
		venusTerminal.appendText(`Starting program ${args.program}\n`);
		venusTerminal.appendText('\n');

		// make sure to 'Stop' the buffered logging if 'trace' is not set
		logger.setup(args.trace ? Logger.LogLevel.Verbose : Logger.LogLevel.Stop, false);

		// Sometimes the Venus Options Menu is not shown.(Vscode Bug?) This makes sure it is shown at least when we start debug
		commands.executeCommand('setContext', 'venus:showOptionsMenu', true);

		// Here we send to programm to be assembled
		this._runtime.assemble(args.program, basename(args.program), this.getSettings());
		if (args.stopAtBreakpoints) {
			this._runtime.setStopAtBreakpoint(args.stopAtBreakpoints);
		}

		if (args.ledMatrixSize && args.ledMatrixSize.x && args.ledMatrixSize.y) {
			VenusLedMatrixUI.createNewInstance(undefined, new UIState(new LedMatrix(args.ledMatrixSize.x, args.ledMatrixSize.y)));
		}

		this._openedViews.clear();
		args.openViews?.forEach(view => this._openedViews.add(view));
		VenusRuntime.registerECallReceiver(this.receiveEcall.bind(this));
		this.resetViews();

		// wait until configuration has finished (and configurationDoneRequest has been called)
		await this._configurationDone.wait(100);

		args.openViews?.forEach(view => {
			this.openView(view);
		});

		// start the program in the runtime
		this._runtime.start(args.stopOnEntry ? args.stopOnEntry : false);

		response.success = true;
		this.sendResponse(response);


	}

	protected setBreakPointsRequest(response: DebugProtocol.SetBreakpointsResponse, args: DebugProtocol.SetBreakpointsArguments): void {

		const path = helpers.toPosixPath(<string>args.source.path);
		const clientLines = args.lines || [];

		// clear all breakpoints for this file
		this._runtime.clearBreakpoints(path);

		// set and verify breakpoint locations
		const actualBreakpoints = clientLines.map(l => {
			let { verified, line, id } = this._runtime.setBreakPoint(path, this.convertClientLineToDebugger(l));
			const bp = <DebugProtocol.Breakpoint> new Breakpoint(verified, this.convertDebuggerLineToClient(line));
			bp.id= id;
			return bp;
		});

		// send back the actual breakpoint positions
		response.body = {
			breakpoints: actualBreakpoints
		};
		this.sendResponse(response);
	}

	protected threadsRequest(response: DebugProtocol.ThreadsResponse): void {

		// runtime supports no threads so just return a default thread.
		response.body = {
			threads: [
				new Thread(VenusDebugSession._threadId, "thread 1")
			]
		};
		this.sendResponse(response);
	}

	protected stackTraceRequest(response: DebugProtocol.StackTraceResponse, args: DebugProtocol.StackTraceArguments): void {

		const startFrame = typeof args.startFrame === 'number' ? args.startFrame : 0;
		const maxLevels = typeof args.levels === 'number' ? args.levels : 1000;
		const endFrame = startFrame + maxLevels;

		const stk = this._runtime.stack(startFrame, endFrame);

		response.body = {
			stackFrames: stk.frames.map(f => new StackFrame(f.index, f.name, this.createSource(f.file), this.convertDebuggerLineToClient(f.line))),
			totalFrames: stk.count
		};
		this.sendResponse(response);
	}

	protected scopesRequest(response: DebugProtocol.ScopesResponse, args: DebugProtocol.ScopesArguments): void {

		response.body = {
			scopes: [
				new Scope("PC", this._variableHandles.create("pc"), false),
				new Scope("PRIV", this._variableHandles.create("priv"), false),
				new Scope("CSR", this._variableHandles.create("csr"), false),
				new Scope("Integer", this._variableHandles.create("integer"), false),
				new Scope("Float", this._variableHandles.create("float"), false)
			]
		};
		this.sendResponse(response);
	}

	protected async variablesRequest(response: DebugProtocol.VariablesResponse, args: DebugProtocol.VariablesArguments, request?: DebugProtocol.Request) {

		const variables: DebugProtocol.Variable[] = [];
		let format = workspace.getConfiguration('riscv-venus').get('variableFormat');
		let formatFunction: (para: number) => string = this.getFormatFunction();
		let floatFormatFunction: (decimal: any) => string = this.getFloatFormatFunction();

		const id = this._variableHandles.get(args.variablesReference);

		if (id === "integer") {
			const registers = this._runtime.getRegisters();
			registers.forEach(reg => {
				variables.push({
					name: "x" + reg.id.toString().padStart(2,'0') + (" (" + regNames.get(reg.id.toString()) + ")").padEnd(7, " "),
					type: "hex",
					value: formatFunction(reg.value),
					variablesReference: 0,
					indexedVariables: 0,
					namedVariables: 0,
					memoryReference: '0x' + (reg.value >>> 0).toString(16).padStart(8, '0'),
				});
			});
		} else if (id === "float") {

			const fRegisters = this._runtime.getFRegisters();
			var value;
			fRegisters.forEach(reg => {
				if (reg.value.isFloat) {
					value = reg.value.float;
				} else {
					value = reg.value.double;
				}
				variables.push({
					name: "f" + reg.id.toString().padStart(2,'0'),
					type: "hex",
					value: floatFormatFunction(reg.value),
					variablesReference: 0,
					indexedVariables: 0,
					namedVariables: 0,
				});
			});
		} else if (id === "pc") {
			variables.push({
				name: "PC",
				type: "hex",
				value: formatFunction(this._runtime.getPC()),
				variablesReference: 0,
				indexedVariables: 0,
				namedVariables: 0,
			 });
		} else if (id === "priv") {
			variables.push({
				name: "PRIV",
				type: "hex",
				value: "0x" + this._runtime.getPRIV().toString(),
				variablesReference: 0,
				indexedVariables: 0,
				namedVariables: 0,
			});
		} 
		else if (id === "csr") {
			 const registers = this._runtime.getCsrRegisters();
			 registers.forEach(reg => {
				 variables.push({
					 name: reg.name.padEnd(8, " "),
					 type: "hex",
					 value: formatFunction(reg.value),
					 variablesReference: 0,
					 indexedVariables: 0,
					 namedVariables: 0,
				 });
			 });			 
		}

		response.body = {
			variables: variables
		};
		this.sendResponse(response);
	}

	protected setVariableRequest(response: DebugProtocol.SetVariableResponse, args: DebugProtocol.SetVariableArguments, request?: DebugProtocol.Request): void {
		if (args.name.startsWith("x")) {
			var parsedInt = parseRegister(args.value, String(workspace.getConfiguration('riscv-venus').get('variableFormat')));

			if (Number.isInteger(parsedInt)) {
				this._runtime.setRegister(parseInt(args.name.replace(new RegExp("\s(.*)", "i"), "").replace("x", "")), parsedInt);
			} else {
				response.success = false;
				response.message = "The specified value for register could not be interpreted as an integer";
			}
		} else if (args.name.startsWith("f")) {
			if (!isNaN(parseFloat(args.value))) {
				this._runtime.setFRegister(parseInt(args.name.replace("f", "")), parseFloat(args.value));
			} else {
				response.success = false;
				response.message = "The specified value for register could not be interpreted as an float";
			}
		} else if (args.name.startsWith("m")) {
			var parsedInt = parseRegister(args.value, String(workspace.getConfiguration('riscv-venus').get('variableFormat')));

			if (Number.isInteger(parsedInt)) {
				let name = args.name.split(/ /)
				if (name != null) {
					this._runtime.setCsrRegisterByName(name[0], parsedInt);					
				}				
			} else {
				response.success = false;
				response.message = "The specified value for register could not be interpreted as an integer";
			}
		}
		this.sendResponse(response);
		if (response.success) {
			this.sendEvent(new StoppedEvent('setVariable', VenusDebugSession._threadId));
		}
	}

	public sendEvent(event: DebugProtocol.Event): void {
		if (event.event === 'stopped') { this._stopped = true; }
		if (event.event === 'terminated') { this._stopped = false; }
		super.sendEvent(event);
	}

	protected dispatchRequest(request: DebugProtocol.Request): void {
		if (['continue', 'next', 'stepIn', 'stepOut', 'stepBack', 'reverseContinue', 'pause'].includes(request.command)) { this._stopped = false; }
		super.dispatchRequest(request);
	}

	protected readMemoryRequest(response: DebugProtocol.ReadMemoryResponse, args: DebugProtocol.ReadMemoryArguments): void {
		const start = memoryAddress(args.memoryReference, args.offset);
		if (start === undefined || !Number.isInteger(args.count) || args.count < 0) {
			response.success = false;
			response.message = `Invalid memory request: ${args.memoryReference}, ${args.count} bytes`;
		} else {
			// at most MAX_READ bytes; the client asks again for the rest. Bytes from 0x80000000 up (and below 0) are unreadable
			const readable = start < 0 ? 0 : Math.max(0, Math.min(args.count, MAX_READ, LIST_END - start));
			response.body = {
				address: '0x' + (start >>> 0).toString(16).padStart(8, '0'),
				data: Buffer.from(readMemory(start, readable)).toString('base64'),
				unreadableBytes: start < 0 || start + readable >= LIST_END ? args.count - readable : 0,
			};
		}
		this.sendResponse(response);
	}

	protected writeMemoryRequest(response: DebugProtocol.WriteMemoryResponse, args: DebugProtocol.WriteMemoryArguments): void {
		const addr = memoryAddress(args.memoryReference, args.offset);
		const data = Buffer.from(args.data, 'base64');
		const error = addr === undefined ? `Invalid memory reference: ${args.memoryReference}`
			: VenusDebugSession.stopped ? writeError(addr, data.length, simulatorSource().segments) : 'Pause the program to edit memory.';
		if (error) {
			response.success = false;
			response.message = error;
		} else {
			writeMemory(addr!, data);
			response.body = { bytesWritten: data.length };
			MemoryUI.getInstance().refresh();
			VenusDebugSession.memoryWritten(addr!, data.length);
		}
		this.sendResponse(response);
	}

	/** Tells the client (hex editor) that memory changed outside the program. */
	public static memoryWritten(addr: number, count: number) {
		VenusDebugSession.current?.sendEvent(new MemoryEvent('0x' + (addr >>> 0).toString(16).padStart(8, '0'), 0, count));
	}

	protected continueRequest(response: DebugProtocol.ContinueResponse, args: DebugProtocol.ContinueArguments): void {
		this._runtime.run();
		this.sendResponse(response);
	}

	protected pauseRequest(response: DebugProtocol.PauseResponse, args: DebugProtocol.PauseArguments) {
		this._runtime.run();
		this.sendResponse(response);
	}

	protected stepInRequest(response: DebugProtocol.StepInResponse, args: DebugProtocol.StepInArguments) {
		this._runtime.step();
		this.sendResponse(response);
	}

	protected stepOutRequest(response: DebugProtocol.StepOutResponse, args: DebugProtocol.StepOutArguments) {
		this._runtime.stepOut();
		this.sendResponse(response);
	}

	/*
		Not yet supported
		see: https://gitlab.lrz.de/riscv/debugger/-/issues/9 Note: old issue
		Supported by the backend but need to make sure that frotend and venusRuntime are compatible.
		Also unclear if we actually need this feature.
	*/
	protected reverseContinueRequest(response: DebugProtocol.ReverseContinueResponse, args: DebugProtocol.ReverseContinueArguments) : void {
		console.warn("ReverseContinue is not supported yet (=> Continue)");
		this._runtime.run();
		this.sendResponse(response);
 	}

	 /*
	 	Called when clicking step over
	 */
	protected nextRequest(response: DebugProtocol.NextResponse, args: DebugProtocol.NextArguments): void {
		this._runtime.stepOver();
		this.sendResponse(response);
	}

	/*
		Not yet supported
		see: https://gitlab.lrz.de/riscv/debugger/-/issues/9 Note: old issue
		Supported by the backend but need to make sure that frotend and venusRuntime are compatible.
		Also unclear if we actually need this feature.
	*/
	protected stepBackRequest(response: DebugProtocol.StepBackResponse, args: DebugProtocol.StepBackArguments): void {
		this._runtime.step(true);
		this.sendResponse(response);
	}

	/**
	 * Responsible for showing the value of a register if we hover over it in the editor.
	 * Right now only supports registers.
	 * TODO: Support label and memory addresses in the future
	 */
	protected evaluateRequest(response: DebugProtocol.EvaluateResponse, args: DebugProtocol.EvaluateArguments): void {

		let reply: string | null = null;
		let regId: number | null = null;

		if (args.context === 'hover') {	
			if (args.expression.startsWith('f')) { // float registers
				if (!isNaN(parseInt(args.expression.replace("f", "")))) {
					let formatFunction = this.getFloatFormatFunction();
					reply = formatFunction(this._runtime.getFRegister(parseInt(args.expression.replace("f", ""))).value);
				}
			} else if (args.expression.startsWith('x')) { // starting with x
				if (!isNaN(parseInt(args.expression.replace("x", "")))) {
					let formatFunction = this.getFormatFunction();
					reply = formatFunction(this._runtime.getRegister(parseInt(args.expression.replace("x", ""))).value);
				}
			} else if (args.expression.startsWith("m")) {
				let name = args.expression.split(/ /)
				if (name != null) {
					if(this._runtime.getCsrRegisterIdByName(name[0]) != -1 ) {
						// now we really have a valid CSR (e.g. avoid showing stuff on all labels starting with 'm')
						let formatFunction = this.getFormatFunction();
						reply = formatFunction(this._runtime.getCsrRegisterByName(name[0]));
					}
				}
			} else if (!args.expression.match(new RegExp('^\d'))) { // Alternative register labels
				for (let [key, value] of regNames.entries()) {
					if (value === args.expression) {
						regId = parseInt(key);
						break;
					}
				}
				if (regId != null) {
					let formatFunction = this.getFormatFunction();
					reply = formatFunction(this._runtime.getRegister(regId).value);
				}
			}
		}

		response.body = {
			result: reply ? reply : `${args.expression}`,
			variablesReference: 0
		};
		this.sendResponse(response);
	}

	// Unused right now
	private async progressSequence() {

		const ID = '' + this._progressId++;

		await timeout(100);

		const title = this._isProgressCancellable ? 'Cancellable operation' : 'Long running operation';
		const startEvent: DebugProtocol.ProgressStartEvent = new ProgressStartEvent(ID, title);
		startEvent.body.cancellable = this._isProgressCancellable;
		this._isProgressCancellable = !this._isProgressCancellable;
		this.sendEvent(startEvent);
		this.sendEvent(new OutputEvent(`start progress: ${ID}\n`));

		let endMessage = 'progress ended';

		for (let i = 0; i < 100; i++) {
			await timeout(500);
			this.sendEvent(new ProgressUpdateEvent(ID, `progress: ${i}`));
			if (this._cancelledProgressId === ID) {
				endMessage = 'progress cancelled';
				this._cancelledProgressId = undefined;
				this.sendEvent(new OutputEvent(`cancel progress: ${ID}\n`));
				break;
			}
		}
		this.sendEvent(new ProgressEndEvent(ID, endMessage));
		this.sendEvent(new OutputEvent(`end progress: ${ID}\n`));

		this._cancelledProgressId = undefined;
	}

	// Unused right now
	protected dataBreakpointInfoRequest(response: DebugProtocol.DataBreakpointInfoResponse, args: DebugProtocol.DataBreakpointInfoArguments): void {

		response.body = {
            dataId: null,
            description: "cannot break on data access",
            accessTypes: undefined,
            canPersist: false
        };

		if (args.variablesReference && args.name) {
			const id = this._variableHandles.get(args.variablesReference);
			if (id.startsWith("global_")) {
				response.body.dataId = args.name;
				response.body.description = args.name;
				response.body.accessTypes = [ "read" ];
				response.body.canPersist = true;
			}
		}

		this.sendResponse(response);
	}


	// Unused right now
	protected completionsRequest(response: DebugProtocol.CompletionsResponse, args: DebugProtocol.CompletionsArguments): void {

		response.body = {
			targets: [
				{
					label: "item 10",
					sortText: "10"
				},
				{
					label: "item 1",
					sortText: "01"
				},
				{
					label: "item 2",
					sortText: "02"
				},
				{
					label: "array[]",
					selectionStart: 6,
					sortText: "03"
				},
				{
					label: "func(arg)",
					selectionStart: 5,
					selectionLength: 3,
					sortText: "04"
				}
			]
		};
		this.sendResponse(response);
	}

	protected cancelRequest(response: DebugProtocol.CancelResponse, args: DebugProtocol.CancelArguments) {
		if (args.requestId) {
			this._cancelationTokens.set(args.requestId, true);
		}
		if (args.progressId) {
			this._cancelledProgressId= args.progressId;
		}
	}
	protected disconnectRequest(response: DebugProtocol.DisconnectResponse, args: DebugProtocol.DisconnectArguments) {
		
		this._runtime.stop(); // stops current run => stops execution!
		this._stopped = false;

		AssemblyView.getInstance().close();		
		
		venusTerminal.appendText('\n');
		venusTerminal.appendText(`Stop program execution!\n`);
		venusTerminal.appendText(`-------------------------------------------------------------------------------------------\n`);		
		venusTerminal.appendText('\n');		
		
		if (VenusDebugSession.current === this) { VenusDebugSession.current = undefined; } // after the appendText calls, they re-create the terminal
		MemoryUI.getInstance().runStateChanged();
		this.sendResponse(response);
	}

	public dispose(): void {
		if (VenusDebugSession.current === this) { VenusDebugSession.current = undefined; }
		this._stopped = false;
		this._configListener.dispose();
		MemoryUI.getInstance().runStateChanged();
		super.dispose();
	}

	//---- helpers

	private createSource(filePath: string): Source {
		return new Source(basename(filePath), this.convertDebuggerPathToClient(filePath), undefined, undefined, 'venus-adapter-data');
	}

	/** Sends any throttled view updates now, so views are current whenever execution stops. */
	private flushViews(): void {
		VenusLedMatrixUI.getInstance().flush();
		VenusSevenSegBoardUI.getInstance().flush();
		VenusRobotUI.getInstance().flush();
	}

	private async resetViews() {
		VenusLedMatrixUI.getInstance().resetLedMatrix();
		MemoryUI.getInstance().resetMemory();
		VenusRobotUI.getInstance().resetLedMatrix();
		AssemblyView.getInstance().updateDisassemblyView(this._runtime, false);
	}

	private openOnFirstEcall(view: string) {
		if (workspace.getConfiguration('riscv-venus').get('openViewsOnEcall') && !this._openedViews.has(view)) {
			this._openedViews.add(view);
			if (view === "LED Matrix") {VenusLedMatrixUI.getInstance().show(ViewColumn.Two, true);}
			else if (view === "Robot") {VenusRobotUI.getInstance().show(ViewColumn.Two, true);}
			else if (view === "Seven Segment Board") {VenusSevenSegBoardUI.getInstance().show(ViewColumn.Two, true);}
		}
	}

	/** Opens the view given in "view". The paremeter view maps to the view launch paramter in package.json
	 * TODO: Make the ViewColumn an option.
	*/
	private async openView(view: string) {

		if (view === "LED Matrix")
			{VenusLedMatrixUI.getInstance().show(ViewColumn.Two);}
		else if (view === "Robot")
			{VenusRobotUI.getInstance().show();} // no column: Robot always opened Beside here
		else if (view === "Seven Segment Board")
			{VenusSevenSegBoardUI.getInstance().show(ViewColumn.Two);}
		else if (view === "Assembly")
			{AssemblyView.getInstance().show(ViewColumn.Two);}
		else if (view === "Memory")
			{MemoryUI.getInstance().show();}
	}

	/** Updates the Decorators in Assemblyview. This means lines are marked, for example the current active line that is debugged. */
	private updateAssemblyViewDecorator() {
		AssemblyView.getInstance().updateDecorators();
	}

	/**
	 * Takes a (register) value as a number and formats it according to the specified variable Format.
	 * @returns The formated value as string
	 */
	private getFormatFunction(): (para: number) => string{
		const format = String(workspace.getConfiguration('riscv-venus').get('variableFormat'));
		return (para: number) => formatRegister(para, format);
	}

	/**
	 * Takes a float (register) value as a number and formats it according to the specified variable Format.
	 * @returns The formated float value as string
	 */
	private getFloatFormatFunction(): (decimal: any) => string{
		let format = workspace.getConfiguration('riscv-venus').get('variableFormat');
		let floatFormatFunction: (decimal: any) => string;
		switch (format) {
			case "hex": {
				floatFormatFunction = (decimal: any) => {
					return decimal.toHex();
				};
				break;
			}
			case "binary": {
				floatFormatFunction = (decimal: any) => {
					return decimal.toHex();
				};
				break;
			}
			case "decimal":
			case "unsigned": {
				floatFormatFunction = (decimal: any) => {
					return decimal.toDecimal();
				};
				break;
			}
			case "ascii": {
				floatFormatFunction = (decimal: any) => {
					return decimal.toAscii();
				};
				break;
			}
			default: {
				floatFormatFunction = (decimal: any) => {
					return decimal.toHex();
				};
				break;
			}
		}
		return floatFormatFunction;
	}


	/**
	 * 
	 * This function is called by the backend to handle the ecall.
	 * When the ecalled is handled sends back a json with new values (optional) for registers a0 and a1.
	 * 
	 * @param json A json with information about the ecall
	 * @returns A Json with values for registers a0 and a1
	 */
	private receiveEcall(json: string) : string {
		let jString = json;
		let jsonObj = JSON.parse(jString);
		let result = {};
		if ((jsonObj.id >= 0x100) && (jsonObj.id <= 0x101)) {
			this.openOnFirstEcall("LED Matrix");
			result = VenusLedMatrixUI.getInstance().ecall(jsonObj.id, jsonObj.params);
			result["handlerFound"] = true
		} else if (jsonObj.id === 0x110) {
			this.openOnFirstEcall("Robot");
			result = VenusRobotUI.getInstance().ecall(jsonObj.id, jsonObj.params);
			result["handlerFound"] = true
		} else if ((jsonObj.id >= 0x120) && (jsonObj.id < 0x123)) {
			this.openOnFirstEcall("Seven Segment Board");
			result = VenusSevenSegBoardUI.getInstance().ecall(jsonObj.id, jsonObj.params);
			result["handlerFound"] = true
		} else if (jsonObj.id === 0x130) {
			venusTerminal.activateInput();
			venusTerminal.show();
			result["handlerFound"] = true
		} else if (jsonObj.id === 0x131) {
			let char = venusTerminal.consumeInputBuffer();
			if (char === null) {
				if (venusTerminal.waitingForInput()) {
					result = {"a0": 0x00000001};
				} else {
					result = {"a0": 0x00000000};
				}
			} else {
				let charCode = char.charCodeAt(0) & 0x0FFFFFFF;
				result = {"a0": 0x00000002,
						"a1": charCode | 0x00000000,};
			}
			result["handlerFound"] = true
		}
		else {
			result["handlerFound"] = false
		}

		return JSON.stringify(result);
	}

	/**
	 * Reads the configuration of the extension settings and wraps it into a VenusSettings object.
	 * Note: Reads the extension settings, not the launch attributes in launch.json.
	 * 
	 * @returns A initialized VenusSettings object
	 */
	private getSettings(): VenusSettings{
		let simSettings: VenusSettings = new VenusSettings();

		simSettings.alignedAddress = workspace.getConfiguration('riscv-venus').get('forceAlignedAddressing');
		simSettings.mutableText = workspace.getConfiguration('riscv-venus').get('mutableText');
		simSettings.ecallOnlyExit = workspace.getConfiguration('riscv-venus').get('ecallOnlyExit');
		simSettings.setRegesOnInit = workspace.getConfiguration('riscv-venus').get('setRegesOnInit');
		simSettings.allowAccessBtnStackHeap = workspace.getConfiguration('riscv-venus').get('allowAccessBtnStackHeap');
		simSettings.maxSteps = workspace.getConfiguration('riscv-venus').get('maxSteps');
		simSettings.maxInstructionsPerSecond = workspace.getConfiguration('riscv-venus').get('maxInstructionsPerSecond');
		simSettings.onlyShowUsedRegs = workspace.getConfiguration('riscv-venus').get('onlyShowUsedRegs');

		return simSettings;
	}
}

MemoryUI.sessionStopped = () => VenusDebugSession.stopped;
MemoryUI.memoryWritten = (addr, count) => VenusDebugSession.memoryWritten(addr, count);

/** Address of a DAP memory reference plus offset, or undefined for an empty or invalid reference. */
function memoryAddress(reference: string, offset = 0): number | undefined {
	const addr = reference?.trim() ? Number(reference) + offset : NaN;
	return Number.isInteger(addr) ? addr : undefined;
}
