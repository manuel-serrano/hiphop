/*=====================================================================*/
/*    serrano/prgm/project/hiphop/hiphop/lib/machine.js                */
/*    -------------------------------------------------------------    */
/*    Author      :  Manuel Serrano                                    */
/*    Creation    :  Tue Jul 17 08:19:22 2018                          */
/*    Last change :  Thu Dec 17 12:43:49 2026 (serrano)                */
/*    Copyright   :  2018-26 Manuel Serrano                            */
/*    -------------------------------------------------------------    */
/*    HipHop reactive machines                                         */
/*=====================================================================*/
"use strict"
"use hopscript"

/*---------------------------------------------------------------------*/
/*    es6 module                                                       */
/*---------------------------------------------------------------------*/
import * as config from "./config.js";
import * as ast from "./ast.js";
import * as net from "./net.js";
import * as signal from "./signal.js";
import * as circuit from "./circuit.js";
import * as native from "./native.js";
import * as uncycle from "./uncycle.js";
import * as uncycleSat from "./uncycle-sat.js";
import { Queue } from "./queue.js";

export { ReactiveMachine }
       
/*---------------------------------------------------------------------*/
/*    commonjs module compatibilty                                     */
/*---------------------------------------------------------------------*/
let debug = false;
/* let configDebug = config.isServer && (process.env?.HIPHOP_DEBUG ?? true); */

/*---------------------------------------------------------------------*/
/*    MachineOpts ...                                                  */
/*---------------------------------------------------------------------*/
const MachineOpts = [
   "name", "dynamic", "sweep", "sigPre", "unreachable", "compiler", "native",
   "loopExpand", "reincarnation", "loopDup",
   "loopSafe", "tracePropagation", "experimental", "uncycle", "uncycleSat",
   "traceReactDuration", "dumpNets", "synchronizer",
   "causalityErrorTrace", "debuggerName", "verbose", "reincarnationTrap",
   "needCompile", "bitEncoding", "%forceJit" ];

/*---------------------------------------------------------------------*/
/*    getenvBool ...                                                   */
/*---------------------------------------------------------------------*/
function getenvBool(key, def) {
   switch (config.Process.env[key]) {
      case "true": return true;
      case "false": return false;
      case "undefined": return undefined;
      default: {
	 if (key in config.Process.env) {
	    console.error(`*** WARNING:Illegal env "${key}" value: ${config.Process.env[key]}, using ${def}`);
	 }
	 return def;
      }
   }
}

/*---------------------------------------------------------------------*/
/*    getenvInt ...                                                    */
/*---------------------------------------------------------------------*/
function getenvInt(key, def) {
   if (key in config.Process.env) {
      return parseInt(config.Process.env[key])
   } else {
      return def;
   }
}

/*---------------------------------------------------------------------*/
/*    getenvString ...                                                 */
/*---------------------------------------------------------------------*/
function getenvString(key, def) {
   if (key in config.Process.env) {
      return config.Process.env[key];
   } else {
      return def;
   }
}

/*---------------------------------------------------------------------*/
/*    get ...                                                          */
/*---------------------------------------------------------------------*/
function get(opts, k, def) {
   if (k in opts) {
      return opts[k];
   } else {
      return def;
   }
}

/*---------------------------------------------------------------------*/
/*    ReactiveMachine ...                                              */
/*---------------------------------------------------------------------*/
class ReactiveMachine {
   $$name;
   #age;
   opts;
   status = { sweep: {}, native: {} };
   sweep;        // enable sweep optimization
   unreachable;  // unreachable optimization
   sigPre;       // enable sig pre axs optimization
   dynamic;      // enable dynamic program modification
   compiler;     // default compiler ("orig", "int", "new")
   synchronizer; // fork synchornizer ("new", "old")
   tracePropagation;
   dumpNets;
   traceReactDuration;
   traceCompileDuration;
   debug_emitted_func;
   debug = false;
   emittedFunc;
   actions;
   needCompile;
   react_in_progress;
   signals;
   signalsById;
   input_signal_map;
   output_signal_map;
   global_signal_map;
   local_signal_list;
   host_event_map;
   exec_status_list;
   nets;
   boot_reg;
   sel;
   k0;
   k1;
   $$queue;
   ast;
   causalityErrorTrace;
   causalityDeepErrorTraceLimit = 3000;
   init_values = undefined;
   verbose = 1;
   reincarnation = true;
   reincarnationTrap = true;
   loopDup = false;
   loopSafe = false;
   expandPre = false;
   forceClone = true;
   #nativeReact = undefined;
   #nativeInputs = {};
   
   constructor(ast_node, opts={}) {
      if (typeof opts === "string") {
	 this.opts = { namme: opts };
      } else {
	 for (let k in opts) {
	    if (MachineOpts.indexOf(k) < 0) {
	       throw new TypeError("wrong machine options `" + k + "'");
	    }
	 }
	 if (!(this instanceof ReactiveMachine)) {
	    throw new TypeError("ReactiveMachine not used as a contructor");
	 }
	 if (!(ast_node instanceof ast.Module)) {
	    throw new TypeError("wrong HipHop module `" + typeof(ast_node) + "'");
	 }
	 this.opts = opts;
      }
      
      // For compatibilitie with numerous old tests where second argument
      // is a string. Otherwise, the reactive machine must not be named:
      // the name in the debugger came from the main module.
      //
      // TODO: batch: it shouldn't display the reactive machine name
      // (which shouldn't exist anymore), but the name of the main
      // module.
      if (typeof(opts) === "string" || opts instanceof String) {
	 this.$$name = opts;
	 opts = {}
      } else {
	 this.$$name = opts?.name || "";
      }

      // nets init
      this.nets = [];
      this.needCompile = opts?.needCompile ?? true;

      // reaction number
      this.#age = -1;

      // program dynamic modifications
      this.dynamic = opts?.dynamic ?? false;

      // machine profiling
      this.profile = get(opts, "profile", ReactiveMachine.Configuration.Profile);
      
      // net list optimizations
      this.sweep = get(opts, "sweep", (this.dynamic ? false: ReactiveMachine.Configuration.Sweep));
      if ((typeof this.sweep) !== "number") {
	 // backward compatibility
	 if (this.sweep === false) {
	    this.sweep = 0;
	 } else if (this.sweep === true) {
	    this.sweep = Number.MAX_SAFE_INTEGER;
	 } else {
	    throw new TypeError(`ReactiveMachine, bad sweep value ${this.sweep} (integer expected)`);
	 }
      }

      // static detection of .pre and .preval properties to optimize signals
      this.sigPre = get(opts, "sigPre", ReactiveMachine.Configuration.SigPre);

      // remove unreachable nets
      this.unreachable = get(opts, "unreachable", ReactiveMachine.Configuration.Unreachable);

      // net sweping optimization
      if (this.dynamic && this.sweep) {
	 throw new Error("HipHop, cannot use both dynamic and sweep: " + opts);
      }
      
      // default machine compiler
      this.compiler = get(opts, "compiler", ReactiveMachine.Configuration.Compiler);
      this.native = get(opts, "native", (this.dynamic ? "none" : ReactiveMachine.Configuration.Native));
      this["%forceJit"] = get(opts, "%forceJit", ReactiveMachine.Configuration.ForceJit);
      this.synchronizer = get(opts, "synchronizer", ReactiveMachine.Configuration.Synchronizer);

      // reincarnation (compile with reincarnation level)
      this.reincarnation = get(opts, "reincarnation", (ReactiveMachine.Configuration.Reincarnation === undefined ? (this.compiler === "new") : ReactiveMachine.Configuration.Reincarnation));
      
      // reincarnation (compile with reincarnation level)
      this.reincarnationTrap = this.reincarnation && (get(opts, "reincarnationTrap", (ReactiveMachine.Configuration.ReincarnationTrap === undefined ? (this.compiler === "new") : ReactiveMachine.Configuration.ReincarnationTrap)));
      
      // expand loops (expand implicit loops)
      this.loopExpand = get(opts, "loopExpand", ReactiveMachine.Configuration.LoopExpand);

      // loop duplication
      this.loopDup = get(opts, "loopDup", ReactiveMachine.Configuration.LoopDup);
      
      // loop safe (static instantaneous loop detection )
      this.loopSafe = get(opts, "loopSafe", ReactiveMachine.Configuration.LoopSafe);

      // remove circuit cycles
      this.uncycle = get(opts, "uncycle", ReactiveMachine.Configuration.Uncycle);
      this.uncycleSat = get(opts, "uncycleSat", ReactiveMachine.Configuration.UncycleSat);

      this.bitEncoding = get(opts, "bitEncoding", ReactiveMachine.Configuration.BitEncoding);
      
      // unused compiler option used to conduct experiments
      this.experimental = get(opts, "experimental", ReactiveMachine.Configuration.Experimental);

      // debug mode
      this.debug = get(opts, "debug", ReactiveMachine.Configuration.Debug);

      // Display the propagation of gates value
      this.tracePropagation = !!opts?.tracePropagation;
      this.dumpNets = config.isServer && (!!opts?.dumpNets || ReactiveMachine.Configuration.DumpNets) ? ReactiveMachine.Configuration.DumpNetsProc : false;
      // verbosity and debugging
      this.verbose = get(opts, "verbose", 1);

      // true: display on stderr the duration time of each reaction
      this.traceReactDuration = !!opts?.traceReactDuration;

      // true: display on stderr the duration time of compilation
      this.traceCompileDuration = !!opts?.traceCompileDuration;

      // If not null, this is a function which is called with list of
      // emitted signal (and their respectives values) at the end of each
      // reaction.
      //
      // Should only be used for the batch and for debugging.
      this.debug_emitted_func = null;

      // If not null, this function is called with a list of pair
      // { type, nowval } for each output signal which is
      // emitted in the reaction
      this.emittedFunc = null;

      // If not null, this function is called with a list of pair
      // { type, nowval } for every signal emitted in the reaction
      this.allEmittedFunc = null;

      // Mechanism to allow react/input/appendChild/etc. during a
      // reaction (with an atom statement). The action is delayed until
      // the end of the reaction, and atomically applied.
      //
      // Also usefull to trigger actions after initial compilation
      // (e.g. start debugger using opts.debuggerName).
      this.actions = [];

      this.react_in_progress = false;

      this.signals = {};
      this.signalsById = {};
      this.input_signal_map = {};
      this.output_signal_map = {};
      this.global_signal_map = {};
      this.local_signal_list = [];

      this.host_event_map = {};

      // exec_status struct, see
      // compiler.js:ast.Exec.prototype.make_circuit.
      this.exec_status_list = [];

      this.boot_reg = null;

      // control gates
      this.sel = null;
      this.k0 = null;
      this.k1 = null;

      // queue to handle net propagation during reaction
      // (modified in compile)
      this.$$queue = undefined;

      // to handle causality
      if (opts.causalityErrorTrace === "shallow") {
	  this.causalityErrorTrace = "shallow";
      } else if (opts.causalityErrorTrace === "deep") { 
          this.causalityErrorTrace = "deep";
      } else {
      	 this.causalityErrorTrace = "deep";
      }

      if (!("cloneAst" in opts) || opts.cloneAst) {
	 this.ast = ast_node.clone();
      } else {
	 this.ast = ast_node;
      }
      
      this.compileCircuit();

      // remove cycles
      if (this.cyclic) {
         if (this.uncycle) {
	    uncycle.uncycle(this);
         } else if (this.uncycleSat) {
	    uncycleSat.uncycle(this);
         }
      }

      // native code compilation
      if (this.native !== "none") {
	 if (this.dynamic) {
            if (this.native === "force") {
	       throw new TypeError("HipHop, cannot use both dynamic and native");
            }
	 } else {
	    try {
	       const compstart = Date.now();
	       this.#nativeReact = this.compileNative();
	       this.#nativeInputs = {};
	       this.status.native = { status: "success", time: Date.now() - compstart};
	    } catch (e) {
	       if (e.cyclic) {
		  this.status.native = { status: "failure", error: e };
                  if (this.native !== "auto") {
		     throw new TypeError("Native compilation: cyclic program");
                  }
	       } else {
		  throw e;
	       }
	    }
	 }
      }

      // hop proxy object containing the last reaction output signals
      for (let k in this.output_signal_map) {
	 const nowval = this.output_signal_map[k].init_func ?
	    this.output_signal_map[k].init_func.call(this.signals) : undefined;
	 this.signals[k] = {
	    signame: k,
	    nowval: nowval,
	    preval: undefined,
	    now: false,
	    pre: false
	 }
      }

      // Debugger infos :
      //
      // If started, it contains a MachineDebugger object.
      this._debugger = null;
      if (typeof(opts.debuggerName) == "string"
	  || opts.debuggerName instanceof String) {
	 this.debuggerOn(opts.debuggerName);
      }
   }

   // default configuration
   static Configuration = {
      Compiler: config.Process.env?.HIPHOP_COMPILER ?? "new",
      Synchronizer: config.Process.env?.HIPHOP_SYNCHRONIZER ?? "new",
      Native: getenvString("HIPHOP_NATIVE", "auto"),
      Sweep: getenvInt("HIPHOP_SWEEP", Number.MAX_SAFE_INTEGER),
      SigPre: getenvBool("HIPHOP_SIGPRE", true),
      Unreachable: getenvBool("HIPHOP_UNREACHABLE", true),
      Uncycle: getenvBool("HIPHOP_UNCYCLE", false),
      UncycleSat: getenvBool("HIPHOP_UNCYCLE_SAT", false),
      BitEncoding: getenvBool("HIPHOP_BIT_ENCODING", true),
      Experimental: getenvBool("HIPHOP_EXPERIMENTAL", false),
      Debug: getenvBool("HIPHOP_DEBUG", false),
      LoopSafe: getenvBool("HIPHOP_LOOPSAFE", true),
      LoopExpand: getenvBool("HIPHOP_LOOPEXPAND", false),
      LoopDup: getenvBool("HIPHOP_LOOPDUP", undefined),
      Reincarnation: getenvBool("HIPHOP_REINCARNATION", true),
      ReincarnationTrap: getenvBool("HIPHOP_REINCARNATION_TRAP", true),
      CausalityHandler: x => undefined,
      DumpNets: config.Process.env.HIPHOP_TRACE?.split(",")?.find?.(n => n === "nets"),
      DumpNetsProc: (machine, sweep, suffix) => undefined,
      Profile: getenvBool("HIPHOP_PROFILE", false),
      "%ForceJit": getenvBool("HIPHOP_FORCE_JIT", false)
   }

   static getConfiguration() {
      return Object.assign({}, ReactiveMachine.Configuration);
   }

   static setConfiguration(conf) {
      for (let k in conf) {
	 ReactiveMachine.Configuration[k] = conf[k];
      }
   }

   static fromJSON(json, opts) {
      const nets = net.fromJSON(JSON.parse(json).nets);
      const loc = { filename: opts?.name ?? "json", pos: 0 };
      const ast_node = new ast.Module("module", 0, loc, "dummy", [], null);
      const m = new ReactiveMachine(ast_node, { ... opts, needCompile: false });

      // link together the newly built machine, its nets, and its ast
      m.nets = nets;
      m.ast.machine = m;
      ast_node.machine = m;
      nets.forEach(n => n.astNode = ast_node);

      if (m.dumpNets) {
	 m.dumpNets(m, false, ".nets-.json");
      }
      
      if (circuit.isCyclic(nets)) {
         if (m.uncycleSat) {
	    uncycleSat.uncycle(m);
         } else {
	    uncycle.uncycle(m);
         }
      }
      return m;
   }
   
   flushActions() {
      const q = this.actions
      this.actions = [];
      q.forEach(a => a(this));
   }

   action(func) {
      if (this.react_in_progress) {
	 this.actions.push(func);
      } else if (this._debugger && this._debugger.stepper) {
	 this._debugger.stepper_update_queue.push(func);
      } else {
	 return func(this);
      }
   }

   update(state, value, reactp) {
      this.action(_ => {
	 state.value = value;
	 state.active = false;
	 state.prev_active = true;
	 // MS 20jan2025, bug fix, see compiler.js
	 if (state.signal) {
	    state.signal.set_value(value, state.depth);
	 }
      });

      if (reactp) {
	 this.react();
      }
   }

   compileCircuit() {
      if (this.needCompile) {
	 let state = null;

	 if (this.traceCompileDuration) {
	    console.time("traceCompileDuration");
	 }

	 state = this.save();

	 circuit.compile(this);

	 this.restore(state);
	 this.needCompile = false;

	 if (this.traceCompileDuration) {
	    console.timeEnd("traceCompileDuration");
	 }

	 this.$$queue = new Queue(this.nets.length);
      }
   }

   compileNative() {
      const js = native.compile(this);

      if (config.Process.env.HIPHOP_DEBUG_NATIVE) {
	 console.error(js);
      }

      return native.link(this, eval(js));
   }
   
   promise(ressig = "res", rejsig = "rej") {
      const mach = this;
	       
      return new Promise((res, rej) => {
         	   mach.addEventListener(ressig, e => res(e.nowval));
         	   mach.addEventListener(rejsig, e => rej(e.nowval));
	 	   mach.react();
     		});
   }
	 
   init(...vals) {
      if (this.init_values) {
	 throw new TypeError("machine already initialized");
      } else {
	 this.init_values = vals;
	 this.ast = this.ast.clone();
	 this.compileCircuit();
	 const f = ast.findFrameNode(this.ast.children);
	 if (!f) {
	    throw new TypeError((this.$$name ? (this.$$name + ":") : "")
	       + "program accepts no parameters");
	 } else {
	    f.frame.push.apply(f.frame,vals);
	 }
      }
   }

   name() {
      return this.$$name;
   }
      
   age() {
      return this.#age;
   }

   react(signals) {
      this.#age++;
      
      if (!this.init_values) {
	 // mark that the machine can nolonger be initialized
	 this.init_values = [];
      }

      if (this.#nativeReact) {
	 const nativeInputs = this.#nativeInputs;
	 this.#nativeInputs = {};

	 // update nativeInputs
	 if (signals) {
	    if (typeof signals === "string") {
	       nativeInputs[signals] = undefined;
	    } else {
	       Object.assign(nativeInputs, signals);
	    }
	 }

	 if (this.react_in_progress) {
	    this.actions.push(() => this.#nativeReact(nativeInputs));
	 } else {
	    return this.#nativeReact(nativeInputs);
	 }
      } else {
	 let d = this._debugger;
	 if (d && d.stepper) {
	    d.stepper_pending_reaction++;
	    d.stepper_update();
	 }

	 if (typeof signals === "string") {
	    this.input(signals, undefined);
	 } else {
      	    for (let k in signals) {
	       this.input(k, signals[k]);
      	    }
	 }
	 return this.action(react);
      }
   }

   reactDebug(signals) {
      const old = this.allEmittedFunc;
      let evt = Object.assign({}, signals);
      this.allEmittedFunc = e => Object.assign(evt, e);
      try {
	 this.react(signals);
      } finally {
	 this.allEmittedFunc = old;
      }
      return evt;
   }

   setInputSignal(signame, value) {
      const sigobj = this.input_signal_map[signame];

      if (!sigobj) {
	 throw new ReferenceError(`unbound input signal "${signame}"`);
      }

      sigobj.set_value(value, 0);
      this.global_signal_map[signame].nowval = value;
   }
      
   input(signal, value = undefined) {
      if (this.#nativeReact) {
	 // accumulates the inputs for nativeReact
	 if (signal instanceof Object) {
	    for (let k in signal) {
	       this.#nativeInputs[k] = signal[k];
	    }
	 } else {	    
	    this.#nativeInputs[signal] = value;
	 }
      } else {
      // MS (2018/07/31): recompile the machine's program after branch addition
      // see appendChild@ast.js, react@machine.js
      this.compileCircuit();

	 this.action(machine => {
	    if (signal instanceof Object) {
	       for (let k in signal) {
		  machine.setInputSignal(k, signal[k]);
	       }
	    } else {
	       machine.setInputSignal(signal, value);
	    }
	 });
      }
   }

   inputAndReact(signal, value = undefined) {
      console.error('Method "inputAndReact" deprecated, use "react" instead');
      this.input(signal, value);
      return this.react();
   }
   
   bindEvent(signal, source) {
      source.addEventListener(signal, e => this.react({ [signal]: e.value }));
   }
   
   save() {
      function _save_signals(map_out, map_in) {
	 for (let i in map_out) {
	    map_in[i] = {
	       value: map_out[i].value,
	       pre_value: map_out[i].pre_value
	    };
	 }
      }

      if (this.#nativeReact) {
	 throw new Error('save: incompatible compilation add "{ dynamic: true }" to the machine.');
      }

      let machine_state = {};

      machine_state.input_signal_map = {};
      machine_state.output_signal_map = {};
      machine_state.global_signal_map = {};
      machine_state.local_signal_list = [];
      machine_state.registers = {};

      this.nets.forEach(n => {
	 if (n instanceof net.RegisterNet) {
	    machine_state.registers[n.stable_id] = n.nextValue;
	 }
      });

      _save_signals(this.input_signal_map, machine_state.input_signal_map);
      _save_signals(this.output_signal_map, machine_state.output_signal_map);
      _save_signals(this.global_signal_map, machine_state.global_signal_map);
      _save_signals(this.local_signal_list, machine_state.local_signal_list);

      return machine_state;
   }

   restore(machine_state) {
      function _restore_signals(map_out, map_in) {
	 for (let i in map_out) {
	    if (!map_in[i]) {
	       throw new Error(`hiphop: machine ${this.$$name}, cannot find signal "${i}"`);
	    }
	    map_in[i].value = map_out[i].value;
	    map_in[i].pre_value = map_out[i].pre_value;
	 }
      }

      if (this.#nativeReact) {
	 throw new Error('restore: incompatible compilation add "{ dynamic: true }" to the machine.');
      }

      _restore_signals(machine_state.input_signal_map, this.input_signal_map);
      _restore_signals(machine_state.output_signal_map, this.output_signal_map);
      _restore_signals(machine_state.global_signal_map, this.global_signal_map);
      _restore_signals(machine_state.local_signal_list, this.local_signal_list);

      this.nets.forEach(n => {
	 if (n instanceof net.RegisterNet) {
	    let value = machine_state.registers[n.stable_id];

	    if (value !== undefined) n.nextValue = value;
	 }
      });
   }

   reset_signals(erase_value=false) {
      function _reset_signals_obj(obj) {
      	 for (let i in obj) {
	    obj[i].reset(erase_value);
      	 }
      }

      function _reset_signals_list(list) {
      	 list.forEach((el, i, list) => list[i].reset(erase_value));
      }

      _reset_signals_obj(this.global_signal_map);
      _reset_signals_list(this.local_signal_list);
   }

   reset_execs() {
      for (let i in this.exec_status_list) {
	 let state = this.exec_status_list[i];
	 if (state.prev_active && !state.suspended) {
   	    if (!state.kill) {
   	       state.callback_wire.value = true;
   	    }
   	    state.prev_active = false;
	 }
      }      
   }

   trigger_execs() {
      for (let i in this.exec_status_list) {
	 const state = this.exec_status_list[i];

	 if (state.kill || state.start) {
   	    if (state.kill) {
   	       state.kill = false;
	       state.prev_killed = true;

	       if (state.active && state.func_kill) {
		  state.func_kill.call(state.exec);
	       }

	       state.exec = false;
   	    }

   	    if (state.start) {
   	       state.active = true;
   	       state.start = false;
   	       state.prev_active = false;
   	       state.suspended = false;
   	       state.prev_suspended = false;
	       state.prev_killed = false;
	       state.id = get_exec_id();
	       state.exec = new signal.ExecActionArg(this, state);
   	       state.func_start.call(state.exec);
	    }
	 } else if (state.suspended && !state.prev_suspended) {
   	    state.prev_suspended = true;
   	    if (state.func_susp) state.func_susp.call(state.exec);
	 } else if (!state.suspended && state.prev_suspended) {
   	    state.prev_suspended = false;
   	    if (state.func_res) state.func_res.call(state.exec);
	 }

      }
   }
   
   getElementById(id) {
      const loop = (node, id) => {
	 if (node.id === id) {
	    if (!node.machine) node.machine = this;
	    return node;
	 } for (let i = node.children.length - 1; i >= 0; i--) {
	    let el = loop(node.children[i], id);

	    if (el) return el;
	 }
	 return null;
      };

      return loop(this.ast, id);
   }

   addEventListener(signame, callback) {
      if (!this.output_signal_map[signame]) {
      	 throw new ReferenceError("unbound output signal `" + signame + "'");
      }

      if (!(callback instanceof Function))
      	 throw new TypeError("not a function `" + callback + "'", undefined);

      if (!this.host_event_map[signame]) {
      	 this.host_event_map[signame] = [];
      }
      this.host_event_map[signame].push(callback);
   }
   
   removeEventListener(signame, callback = undefined) {
      let callback_list = this.host_event_map[signame];

      if (callback_list) {
	 if (callback) {
	    let i = callback_list.indexOf(callback);

	    if (i > -1) callback_list.splice(i, 1);
	 } else {
	    delete this.host_event_map[signame];
	 }
      }
   }

   debuggerOn(name) {
      if (this._debugger)
	 this.debuggerOff();
      
      if (!debug) debug = require("./debugger.js");

      this._debugger = new debug.MachineDebugger(this, name);
   }

   _debuggerUpdate() {
      if (this._debugger)
	 this._debugger.update();
   }

   debuggerOff() {
      if (!this._debugger)
	 return;
      this._debugger.disable();
      this._debugger = null;
   }

   stepperOn() {
      if (this._debugger) {
	 this._debugger.stepper_enable();
      }
   }

   stepperNext(steps=1) {
      if (this._debugger) {
	 this._debugger.stepper_next(steps);
      }
   }

   stepperOff() {
      if (this._debugger) {
	 this._debugger.stepper_disable();
      }
   }
}

/*---------------------------------------------------------------------*/
/*    react ...                                                        */
/*---------------------------------------------------------------------*/
function react(mach) {
   const age = mach.age();
   const profstart = Date.now();

   if (mach.react_in_progress) {
      throw new TypeError("react called during a reaction.");
   }

   mach.compileCircuit();

   const profcomp = Date.now();

   mach.react_in_progress = true;

   if (mach.traceReactDuration) {
      console.time("traceReactDuration");
   }

   let nonpropagated_nets = mach.nets.length;
   let known_list = mach.$$queue.reset();

   // Prepare the known list (registers, constants, emitted input
   // signals).
   //
   // Note: see compiler.js:ast.Module.prototype.make_circuit for
   // "SignalNet.accessibility" explanation.
   //
   // Important: it is mandatory that any constant which propagate a
   // value in a register is created *after* the register. That way,
   // registers are (created?) *before* the constant in the machine net list, 
   // and there are added *before* the constant in the known list. Hence,
   // they propagate their value *before* the constant propagate its
   // own in the register. This remark is also true for global input
   // signal, where the signal gate is connected to the register gate:
   // the register gate is created before the signal gate.
   const profpropstart = Date.now();
   
   const RegisterNet = net.RegisterNet;
   const ActionNet = net.ActionNet;
   const LogicalNet = net.LogicalNet;
   const WireNet = net.WireNet;

   if (mach.tracePropagation || net.DEBUG_PROPAGATE) {
      console.error(`[${age}] ===============================================`);
   }

   mach.nets.forEach((n,i,a) => {
      n.reset(false);
      if (n instanceof RegisterNet) {
	 if (mach.tracePropagation || net.DEBUG_PROPAGATE) {
	    console.error(`[${age}] register ${n.id} v=${n.value} (${n.debugName})`);
	 }
	 n.isInKnownList = true;
	 known_list.push(n.trace(age));
      } else if (n instanceof ActionNet) {
	 if (n.trueFaninCount === 0 && n.dependencyCount === 0) {
	    n.isInKnownList = true;
	    n.value = false;
	    known_list.push(n.trace(age));

	    if (n.neutral) {
	       n.action();
	    }
	 }
      } else if (n instanceof LogicalNet) {
	 if (((n.accessibility & ast.IN) !== 0) && n.signal?.emitted[n.lvl]) {
	    if (mach.tracePropagation || net.DEBUG_PROPAGATE) {
	       console.error(`[${age}] signal ${n.id} (${n.debugName})`);
	    }
	    n.value = true;
	    n.isInKnownList = true;
	    known_list.push(n.trace(age));
	 } else if (n.faninList.length === 0) {
	    if (mach.tracePropagation || net.DEBUG_PROPAGATE) {
	       console.error(`[${age}] constant ${n.id} v=${n.neutral} (${n.debugName})`);
	    }
	    if (n instanceof net.SignalNet) {
	       n.value = false;
	    }
	    n.isInKnownList = true;
	    known_list.push(n.trace(age));
	 }
      } else if (n instanceof WireNet) {
	 if (mach.tracePropagation || net.DEBUG_PROPAGATE) {
	    console.error(`[${age}] wire ${n.id} (${n.debugName})`);
	 }
	 if (n.faninList.length === 0) {
	    n.isInKnownList = true;
	    known_list.push(n.trace(age));
	 }
      }});
   const nbpush = known_list.length;

   if (mach.tracePropagation || net.DEBUG_PROPAGATE) {
      console.error(`[${age}] -----------------------------------------------`);
   }

   // Reset execs
   mach.reset_execs();
   
   const profiter = Date.now();

   net.resetReceiveStats();

   while (known_list.length > 0) {
      known_list.shift().propagate(known_list, age);
      nonpropagated_nets--;
   }
   const profpropend = Date.now();

   if (nonpropagated_nets > 0 && mach.nets.find(n => !n.isInKnownList && !n.maybeBottom)) {
      try {
	 ReactiveMachine.Configuration.CausalityHandler(mach);
	 throw TypeError("Causality error.", mach.nets.find(n => !n.isInKnownList).astNode.loc);
      } finally {
         if (mach.dumpNets) {
	    mach.dumpNets(mach, false, ".nets!.json");
	 }
      }
   } else {
      if (mach.dumpNets) {
	 mach.dumpNets(mach, false, ".nets=.json");
      }
   }

   if (mach.allEmittedFunc instanceof Function) {
      const emitted = {};

      for (let i in mach.output_signal_map) {
	 let sig = mach.output_signal_map[i];

	 if (sig.netSigList[0].value) {
	    emitted[sig.name]= sig.value;
	 }
      }

      for (let i in mach.input_signal_map) {
	 let sig = mach.input_signal_map[i];
	 
	 if (sig.netSigList[0].value) {
	    emitted[sig.name]= sig.value;
	 }
      }
      for (let i in mach.local_signal_list) {
	 let sig = mach.local_signal_list[i];

	 const j = sig.emitted.findLastIndex(x => x);
	 if (j >= 0) {
	    emitted[sig.name] = sig.values[j];
	 }
      }
      
      mach.allEmittedFunc(emitted);
   }

   const { emitted, emittedDebug } = invokeReactOutputListeners(mach);

   // Trigger execs
   const profexecstart = Date.now();

   mach.trigger_execs();
   
   
   mach._debuggerUpdate();
   mach.reset_signals();
   if (mach.tracePropagation)
      console.error("SEL:" + (mach.sel ? mach.sel.value : false),
		    "K0:" + (mach.k0 ? mach.k0.value : false),
		    "K1:" + (mach.k1 ? mach.k1.value : false));

   if (mach.traceReactDuration) {
      console.timeEnd("traceReactDuration");
   }
   mach.react_in_progress = false;

   if (mach.debug_emitted_func instanceof Function) {
      mach.debug_emitted_func(emittedDebug);
   }

   if (mach.emittedFunc instanceof Function) {
      mach.emittedFunc(emitted);
   }

   mach.flushActions();

   if (mach.profile) {
      const profend = Date.now();
      console.error("reaction: ", mach.age());
      console.error("   reaction time: " + (profend - profstart));
      console.error("   nets: " + mach.nets.length + " unpropagated: " + nonpropagated_nets);
      console.error("   receive stats: " + net.getReceiveStats());
      console.error("   compile: " + (profcomp - profstart));
      console.error("   propagation: "+ (profpropend - profpropstart));
      console.error("   push: " + nbpush);
      console.error("   exec: " + (profpropend - profexecstart));
      console.error("   [init-time: " + (profiter - profpropstart),
	 "iter-time: " + (profpropend - profiter) + "]");
   }

   const result = {};

   emitted.forEach(e => result[e.signame] = e.nowval);

   return result;
}

/*---------------------------------------------------------------------*/
/*    invokeReactOutputListeners ...                                   */
/*---------------------------------------------------------------------*/
function invokeReactOutputListeners(mach) {
   const debugEnable = (mach.debug_emitted_func instanceof Function);

   let emitted = [];
   let emittedDebug = [];

   for (let i in mach.output_signal_map) {
      let sig = mach.output_signal_map[i];

/*       console.error("!!! MACHINE SIG=", sig.name, "net=",           */
/* 		    sig.netSigList[0].id,                              */
/* 		    sig.netSigList[0].constructor.name,                */
/* 		    " => ", sig.netSigList[0].value);                  */
      
      if (sig.netSigList[0].value) {
	 let buf = sig.name;
	 const preval = mach.signals[sig.name].nowval;
	 const pre = mach.signals[sig.name].pre;
	 
	 mach.signals[sig.name].preval = mach.signals[sig.name].nowval;
	 mach.signals[sig.name].pre = mach.signals[sig.name].now;
	 mach.signals[sig.name].nowval = sig.value;
	 mach.signals[sig.name].now = true;

         emitted.push({
            signame: sig.name,
            nowval: sig.value,
	    preval: preval,
	    pre: pre
         });

	 if (debugEnable) {
	    if (sig.value !== undefined) {
	       let string_value;

	       try {
		  string_value = JSON.stringify(sig.value);
	       } catch (e) {
		  string_value = sig.value;
	       }
	       buf += "(" + string_value + ")";
	    }
	    emittedDebug.push(buf);
	 }

	 let callback_list = mach.host_event_map[sig.name];
	 if (callback_list) {
	    let stop_propagation = false;
	    let event = {
	       signame: sig.name,
	       nowval: sig.value,
	       preval: preval,
	       stopPropagation: function() {
		  stop_propagation = true;
	       }
	    };

	    for (let i = 0; i < callback_list.length && !stop_propagation; i++)
	       callback_list[i].call(mach, event);
	 }
      } else {
	 mach.signals[sig.name].pre = mach.signals[sig.name].now;
	 mach.signals[sig.name].now = false;
      }
   }

   return { emitted, emittedDebug };
}

/*---------------------------------------------------------------------*/
/*    pretty_print ...                                                 */
/*---------------------------------------------------------------------*/
ReactiveMachine.prototype.pretty_print = function() {
   //
   // If pretty_print after add/remove parallel branch, but before react.
   //
   this.compileCircuit();

   if (!debug) debug = require("./debugger.js");
   
   let wd_list = debug.make_wd_list(this.ast);
   let buf = "";

   wd_list.forEach(function(wd, idx, arr) {
      buf += "\nMODULE" + idx;
      wd.instruction_list.forEach(function(instr, idx, arr) {
	 buf += "\n";
	 for (let i = 0; i < (3 * instr.indent); i++)
	    buf += " ";
	 instr.word_list.forEach(function(word, idx, arr) {
	    buf += word.body + " ";
	 });
      });
      buf += "\n\n";
   });
   return buf;
}

ReactiveMachine.prototype.stats = function() {
   return this.nets.reduce((stats, net_) => {
      if (net_ instanceof net.RegisterNet) {
	 stats.registers++;
      } else if (net_ instanceof net.ActionNet) {
	 stats.actions++;
      } else if (!net_.faninList.length) {
	 stats.constants++;
      } else if (net_.faninList.length == 1) {
	 stats.buffers++;
      } else {
	 stats.logicals++;
      }

      return stats;
   }, {
      gates: this.nets.length,
      constants: 0,
      buffers: 0,
      registers: 0,
      logicals: 0,
      actions: 0
   })
}

const get_exec_id = (function() {
   let id = 1;

   return function() {
      return ++id;
   }
})();
