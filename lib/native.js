/*=====================================================================*/
/*    serrano/prgm/project/hiphop/hiphop/lib/native.js                 */
/*    -------------------------------------------------------------    */
/*    Author      :  Manuel Serrano                                    */
/*    Creation    :  Wed Nov 19 06:57:43 2025                          */
/*    Last change :  Thu Nov 26 15:58:21 2026 (serrano)                */
/*    Copyright   :  2025-26 Manuel Serrano                            */
/*    -------------------------------------------------------------    */
/*    Native net-list compilation                                      */
/*=====================================================================*/

/*---------------------------------------------------------------------*/
/*    ES6 module                                                       */
/*---------------------------------------------------------------------*/
import * as config from "./config.js";
import * as net from "./net.js";
import { Queue } from "./queue.js";

export { compile, link }

/*---------------------------------------------------------------------*/
/*    conditional import                                               */
/*---------------------------------------------------------------------*/
let readFileSync = p => undefined;
let writeFileSync = (p, s) => undefined;

if (typeof window === "undefined") {
   const { default: fs } = await import("node:fs");
   readFileSync = fs.readFileSync;
   writeFileSync = fs.writeFileSync;
}

/*---------------------------------------------------------------------*/
/*    DEBUG ...                                                        */
/*---------------------------------------------------------------------*/
const DEBUG = config.Process.env.HIPHOP_TRACE
   && config.Process.env.HIPHOP_TRACE.split(",").find(n => n === "native");

/*---------------------------------------------------------------------*/
/*    compile ...                                                      */
/*---------------------------------------------------------------------*/
function compile(mach) {
   if (config.Process.env.HIPHOP_DEBUG_NATIVE_SOURCE) {
      // debug, substitute the actual circuit with a user file
      if (DEBUG) {
         console.error("Load native...", config.Process.env.HIPHOP_DEBUG_NATIVE_SOURCE);
      }
      return readFileSync(config.Process.env.HIPHOP_DEBUG_NATIVE_SOURCE).toString();
   } else {
      
      if (DEBUG) {
         console.error("Compile native...");
      }
   
      return compileJS(mach);
   }
}

/*---------------------------------------------------------------------*/
/*    link ...                                                         */
/*---------------------------------------------------------------------*/
function link(mach, obj) {
   return linkJS(mach, obj);
}

/*---------------------------------------------------------------------*/
/*    compileJS ...                                                    */
/*    -------------------------------------------------------------    */
/*    Returns a JS string that is the result of the compilation        */
/*    of the acyclic circuit of the machine. It is compiled into       */
/*    a JS function that accepts as parameters all the JS thunks       */
/*    of all the ActionNets it contains. The function linkJS, calls    */
/*    this function with all the actual thunks which yield to a        */
/*    "react" function that can be invoked as the genuine mach.react   */
/*    method.                                                          */
/*---------------------------------------------------------------------*/
function compileJS(mach) {
   
   function purify(str) {
      if (str.indexOf(str, /\n/) >= 0) {
         const p = str.replace(/\n/g, " ");
         if (p.length > 20) {
            return p.substring(0, 20) + "...";
         } else {
            return p;
         }
      } else {
         return str;
      }
   }
   
   function isConstantNet(n) {
      return n.faninList.length === 0
         && n.__proto__ === net.LogicalNet.prototype
         && n.sweepable;
   }

   // 2-value logic with booleans
   const boolEncoder = {
      value: x => x,
      bool: x => x,
      and_b: (x, y) => `${x} && ${y}`,
      or_b: (x, y) => `${x} || ${y}`,
      not_b: x => `!${x}`,
      and: (x, y) => `${x} && ${y}`,
      or: (x, y) => `${x} || ${y}`,
      not: x => `!${x}`
   };

   // 3-value logic encoding with booleans
   const bool3Encoder = {
      value: x => x,
      bool: x => x,
      and_b: (x, y) => `andb(${x}, ${y})`,
      or_b: (x, y) => `orb(${x}, ${y})`,
      not_b: x => `notb(${x})`,
      and: (x, y) => `and3(${x}, ${y})`,
      or: (x, y) => `or3(${x}, ${y})`,
      not: x => `not3(${x})`
   };

   // (2,3)-value logic encoding with bits
   const bitEncoder = {
      value: x => {
         if (typeof x === "string") {
            return `(${x}) ? 0b11 : 0b10`;
         } else if (x === true) {
            return "0b11";
         } else if (x === false) {
            return "0b10";
         } else if (x === undefined) {
            return "0b00";
         } else {
            throw TypeError(`bitEncoder.value: illegal value: ${x}`);
         }
      },
      bool: x => {
         if (typeof x === "string") {
            return `(${x} === 0b11)`;
         } else if (x === 0b11) {
            return "true";
         } else if (x === 0b10) {
            return "false";
         } else if (x === 0b00) {
            return "undefined";
         } else {
            throw TypeError(`bitEncoder.bool: illegal value: ${x}`);
         }
      },
      and_b: (x, y) => `andb(${x},${y})`,
      or_b: (x, y) => `orb(${x},${y})`,
      not_b: x => `notb(${x})`,
      and: (x, y) => `and3(${x}, ${y})`,
      or: (x, y) => `or3(${x}, ${y})`,
      not: x => `not3(${x})`
   }

   const logicCompiler = mach.cyclic ? (mach.bitEncoding ? bitEncoder : bool3Encoder) : boolEncoder;

   // generate the net-list
   mach.compileCircuit();
   
   let buf = "";
   let nets = mach.nets;
   
   // get the list of actions (thunks of ActionNet nodes)
   const args = nets.filter(n => n instanceof net.ActionNet)
      .map(n => n.toJSAction())
      .join(", ");
   
   // pack all actions inside a unique parameter to work around
   // some JS implementation restriction on the number of arguments.
   buf += (`(A) => {\n`)
   
   if (args.length > 0) {
      buf += `   const { ${args} } = A;\n\n`;
   }

   // invokeListeners
   buf += "   const invokeListeners = (mach, signame, emitted, emittedDebug) => {\n";
   buf += "      const sig = mach.global_signal_map[signame];\n";
   buf += "      const preval = mach.signals[signame].nowval;\n";
   buf += "      const callbacks = mach.host_event_map[signame];\n\n";
   buf += "      mach.signals[signame].preval = mach.signals[signame].nowval;\n";
   buf += "      mach.signals[signame].nowval = sig.value;\n";
   buf += "      mach.signals[signame].now = true;\n\n";
   buf += "      mach.global_signal_map[signame].nowval = sig.value;\n";
   buf += "      if (callbacks) {\n";
   buf += "         let stop_propagation = false;\n";
   buf += "         let event = { signame, nowval: sig.value, preval, stopPropagation: () => { stop_propagation = true; } };\n";
   buf += "         for (let i = 0; i < callbacks.length && !stop_propagation; i++) callbacks[i].call(mach, event);\n";
   buf += "      }\n";
   buf += "      emitted[signame] = this.output_signal_map[signame].value;\n";
   buf += "      if (this.debug_emitted_func) {\n"
   buf += "         if (emitted[signame] === undefined) {\n";
   buf += "            emittedDebug.push(signame);\n";
   buf += "         } else {\n";
   buf += "            emittedDebug.push(signame + '(' + JSON.stringify(emitted[signame]) + ')');\n";
   buf += "         }\n";
   buf += "      }\n";
   buf += "   }\n\n";
   
   // prepareThisArg
   buf += "   const prepareThisArg = (arg, signame, sigid, now, pre) => {\n";
   buf += "      const sig = this.signalsById[sigid];\n";
   buf += "      const argf = arg[signame];\n";
   buf += "      argf.nowval = sig.value;\n";
   buf += "      argf.preval = sig.pre_value;\n";
   buf += "      argf.now = now;\n";
   buf += "      argf.pre = pre;\n";
   buf += "   }\n";
   
   // pre-allocate all the ActionNet arguments
   nets.filter(n => n instanceof net.ActionNet)
      .forEach(n => {
         const arr = `\n      new Array(${n.lvl + 1}).fill(undefined)\n         `;
         const sigs = n.accessor_list
            .map(a => `["${a.signame}"]: { signame: "${a.signal.name}", nowval: undefined, preval: undefined, now: undefined, pre: undefined }`)
            .join(", ");
         buf += `   const ${n.toJSArg()} = ${arr}.map(_ => { return { ${sigs} }; });\n`;
      });
   buf += "\n";
   
   // declare the net registers
   const regs = nets.filter(n => n instanceof net.RegisterNet)
      .map(n => `${n.toJSReg()} = ${logicCompiler.value(n.nextValue)}`);
   
   // 3-valued logic for cyclic circuit
   if (mach.cyclic) {
      if (mach.bitEncoding) {
         buf += "   function notb(a) { if (a === 0) return 0; else return (a ^ 1); }\n";
         buf += "   function orb(a, b) { const r = a | b; if (r === 0b11) return r; else if (a === 0 || b === 0) return 0; else return 0b10; }\n";
         buf += "   function andb(a, b) { const r = a & b; if (r === 0b11) return r; else if (a === 0b10 || b === 0b10) return 0b10; else return 0; }\n";
         buf += "   function err3() { throw new TypeError('Causality error.'); }\n";
         buf += "   function not3(a) { if (a === 0) err3(); else return (a ^ 1); }\n";
         buf += "   function or3(a, b) { const r = a | b; if (r & 0b11 === 0b11) return 0b11; else if (((a & b) >> 1) === 0) err3(); else return 0b10; }\n";
         buf += "   function and3(a, b) { const r = a & b; if (r === 0b11) return r; else if (((a & b) >> 1) === 0) err3(); else return 0b10; }\n";
      } else {
         buf += "   function notb(a) { if (a === undefined) return undefined; else return !a; }\n";
         buf += "   function orb(a, b) { const r = a || b; if (r) return r; else if (a === undefined || b === undefined) return undefined; else return false; }\n";
         buf += "   function andb(a, b) { const r = (a && b); if (r) return r; if (a === false || b === false) return false; return undefined; }\n";
         buf += "   function not3(a) { if (a === undefined) err3(); else return !a; }\n";
         buf += "   function err3() { throw new TypeError('Causality error.'); }\n";
         buf += "   function or3(a, b) { const r = a || b; if (r) return r; else if (a === undefined || b === undefined) err3(); else return false; }\n";
         buf += "   function and3(a, b) { const r = (a && b); if (r) return r; if (a === undefined || b === undefined) err3(); else return false; }\n";
      }
   }
   buf += "\n";
   
   if (regs.length > 0) {
      buf += ("   let " + regs.join(", ") + ";\n\n");
   }
   
   // object function (to be evaluated+linked), see linkJS
   buf += "   // main react function\n";
   buf += ("   const react = function(signals = {}) {\n\n");

   // declare gate registers of sweeped input signal gates
   for (let k in mach.input_signal_map) {
      const s = mach.input_signal_map[k];
      const g = s.netSigList[0];
      
      if (g.sweeped && !s.netSigList[0].sweeped) {
         buf += `      const ${s.netSigList[0].toJSVar()} = ${logicCompiler.value(`("${k}" in signals)`)};\n`;
      }
   }

   // reset machine public signals
   buf += ("      for (let i in this.signals) {\n");
   buf += ("         let sig = this.signals[i];\n");
   buf += ("         sig.pre = sig.now;\n");
   buf += ("         sig.now = false;\n");
   buf += ("      }\n\n");
   
   // declare gate registers
   const cnsts = nets.filter(isConstantNet).map(n => n.toJSDecl(logicCompiler));
   const vars = nets.filter(n => !isConstantNet(n)).map(n => n.toJSDecl(logicCompiler));
   if (cnsts.length > 0) {
      buf += ("      const " + cnsts.join(", ") + ";\n");
   }
   
   if (vars.length > 0) {
      buf += ("      let " + vars.join(", ") + ";\n\n");
   }
   
   buf += "      for (let k in signals) this.setInputSignal(k, signals[k]);\n"
   buf += "      this.react_in_progress = false;\n\n";
   
   
   // reset execs
   if (mach.exec_status_list.length > 0) {
      buf += "      // reset execs\n";
      for (let i in mach.exec_status_list) {
         buf += `      if (this.exec_status_list[${i}].prev_active && !this.exec_status_list[${i}].suspended) {\n`;
         buf += `         if (!this.exec_status_list[${i}].kill) {\n`;
         buf += `            ${mach.exec_status_list[i].callback_wire.toJSVar()} = true;\n`;
         buf += "         }\n";
         buf += `         this.exec_status_list[${i}].prev_active = false;\n`;
         buf += "      }\n";
      }
      buf += "\n";
   }
   
   // prepare the code generation
   nets.forEach(n => n.propagated = (n instanceof net.RegisterNet));

   if (regs.length > 0) {
      buf += "      // register the registers\n";
      nets.filter(n => n instanceof net.RegisterNet)
         .forEach(n => buf += `      ${n.toJSReg()} = ${logicCompiler.value(false)};\n`);
      buf += "\n";
   }
   
   // propagation
   while (nets.length > 0) {
      const l = nets.length;
      
      nets = nets.filter(n => {
         let com = ` // ${n.id}`
         if (!(n instanceof net.ActionNet)) {
            com += ` [${n.debugName} ${n.constructor.name}]`;
         }
         if (n.astNode?.loc?.filename
            && n.astNode.loc.filename.indexOf("string://") !== 0) {
            const fn = n.astNode.loc.filename;
            const j = fn.lastIndexOf("/");
            com += ` @ ${purify(j >= 0 ? fn.substring(j+1, fn.length) : fn)}:${n.astNode.loc.pos}\n`;
         } else {
            com += "\n";
         }
         
         if (n.faninList.length === 0) {
            n.propagated = true;
            buf += ("      undefined;" + com);
            return false;
         } else if (n.faninList.every(f => f.net.propagated)) {
            n.propagated = true;
            buf += ("      " + n.toJS(logicCompiler) + ";" + com);
            return false;
         } else if (n instanceof net.BottomNet) {
            n.propagated = true;
            buf += ("      " + n.toJS(logicCompiler) + ";" + com);
            return false;
         } else {
            return true;
         }
      });
      
      if (nets.length === l) {
         
         if (DEBUG) {
            console.error("native failed because of cycle.");
            console.error("cycles:", nets.filter(n => !n.maybeBottom).map(n => n.id).join(","));
         }
         
         const err = new Error("error, cyclic net list "
            + nets.map(n => n.id).join(","));
         err.cyclic = true;
         throw err;
      }
   }
   
   buf += "\n";
   
   // output listeners
   buf += "      // signal listeners and react result\n";
   buf += "      const emitted = {};\n";
   buf += "      const emittedDebug = [];\n";
   buf += "      const allEmittedSignals = {};\n\n";
   
   buf += `      // global output signals\n`
   for (let k in mach.output_signal_map) {
      const s = mach.output_signal_map[k];
      const g = s.netSigList[0];

      buf += `      if (${g.toJSVar()} !== ${logicCompiler.value(false)} && ${g.toJSVar()} !== ${logicCompiler.value(undefined)}) {\n`;
      buf += `         invokeListeners(this, "${s.name}", emitted, emittedDebug);\n`;
      buf += `         allEmittedSignals["${s.name}"]=this.signals["${s.name}"].nowval;\n`;
      buf += '      }\n';
   }
   buf += "\n";
   
   buf += `      // global input signals\n`
   for (let k in mach.input_signal_map) {
      const s = mach.input_signal_map[k];
      const g = s.netSigList[0];
      buf += `      if (${g.toJSVar()}) allEmittedSignals["${s.name}"]=this.global_signal_map["${s.name}"].nowval;\n`;
   }
   buf += "\n";
   buf += `      // local signals (debug only)\n`
   buf += "      if (this.allEmittedFunc) {\n";
   buf += "         let li = -1;\n";
   for (let k in mach.local_signal_list) {
      const s = mach.local_signal_list[k];
      buf += `         li = this.signalsById[${s.id}]?.emitted.findLastIndex(x => x);\n`;
      buf += `         if (li >= 0) { allEmittedSignals["${s.name}"]=this.signalsById[${s.id}].values[li]; }\n`;
   }
   buf += "         this.allEmittedFunc(allEmittedSignals);\n";
   buf += "      }\n";
   buf += "\n";
   buf += "      // resert signals\n";
   buf += "      this.reset_signals();\n";
   buf += "\n";
   buf += "      // trigger execs\n";
   buf += "      this.trigger_execs();\n";
   buf += "\n";
   buf += "      if (this.debug_emitted_func)\n";
   buf += "         this.debug_emitted_func(emittedDebug);\n";
   buf += "\n";
   buf += "      this.react_in_progress = false;\n";
   buf += "\n";
   buf += "      this.flushActions();\n";
   buf += "\n";
   buf += "      return emitted;\n";
   buf += ("   };\n");
   buf += ("   return react;\n");
   buf += ("}");
   
   if (DEBUG) {
      compileJSDebug(buf);
   }
   
   return buf;
}

/*---------------------------------------------------------------------*/
/*    compileJSDebug ...                                               */
/*---------------------------------------------------------------------*/
function compileJSDebug(buf) {  
   console.error('native succeeded (see "/tmp/native.mjs"), to re-execute:');
   console.error('');
   console.error(`NODE_OPTIONS="${config.Process.env?.NODE_OPTIONS ?? "--enable-source-maps --no-warnings --loader @hop/hiphop/lib/hiphop-loader.mjs"}" HIPHOP_DEBUG_NATIVE_SOURCE="/tmp/native.mjs" ${config.Process.argv.join(" ")}`);
   writeFileSync("/tmp/native.mjs", buf.toString());
   console.error('');
}

/*---------------------------------------------------------------------*/
/*    linkJS ...                                                       */
/*    -------------------------------------------------------------    */
/*    The first argument is a reactive machine. The second argument    */
/*    is the evaluated result of the compilation of that machine       */
/*    to JS. Typically obtained with "eval(mach.toJS())".              */
/*    -------------------------------------------------------------    */
/*    It is required to separate the compilation of the circuit from   */
/*    the compilation of the ActionNet thunks because the compiled     */
/*    circuit is "evaluated" (to get an executable JS code) in the     */
/*    environment of HipHop implementation, but the ActionNet thunks   */
/*    are defined in the application environment.                      */
/*---------------------------------------------------------------------*/
function linkJS(mach, objfun) {
   const A = {};
   
   if (DEBUG) {
      console.error("Link native...");
   }
   
   mach.nets
      .filter(n => (n instanceof net.ActionNet))
      .forEach(n => A[`A${n.id}`] = n.func);
   
   return objfun.call(undefined, A);
}
