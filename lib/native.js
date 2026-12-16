/*=====================================================================*/
/*    serrano/prgm/project/hiphop/hiphop/lib/native.js                 */
/*    -------------------------------------------------------------    */
/*    Author      :  Manuel Serrano                                    */
/*    Creation    :  Wed Nov 19 06:57:43 2025                          */
/*    Last change :  Tue Dec 15 18:51:37 2026 (serrano)                */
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
   && config.Process.env.HIPHOP_TRACE.split(",").map(n => n.trim()).find(n => n === "native");
const DEBUG_PROPAGATE = config.Process.env.HIPHOP_TRACE
   && config.Process.env.HIPHOP_TRACE.split(",").map(n => n.trim()).find(n => n === "propagate");

const FORCE_JIT = config.Process.env.HIPHOP_FORCE_JIT;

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

   function comment(n) {
      // add debug comment in the generated native code
      let com = ` // [${n.debugName} ${n.constructor.name}]`;
      if (n.astNode?.loc?.filename
         && n.astNode.loc.filename.indexOf("string://") !== 0) {
         const fn = n.astNode.loc.filename;
         const j = fn.lastIndexOf("/");
         com += ` @ ${purify(j >= 0 ? fn.substring(j+1, fn.length) : fn)}:${n.astNode.loc.pos}\n`;
      } else {
         com += "\n";
      }

      return com;
   }
   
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

   function propagate(v) {
      if (DEBUG_PROPAGATE) {
         return `{ console.error("propagate", ${v}); unpropagated--; }`;
      } else {
         return "unpropagated--";
      }
   }
   
   // logical3b
   function logical3b(op, x, z) {
      switch (z.length) {
         case 0: return x;
         case 1: return `${op}(${x}, ${z[0]})`;
         case 2: return `${op}3(${x}, ${z[0]}, ${z[1]})`;
         default: return [x, ...z].reduce((acc, cur) => `${op}(${acc}, ${cur})`);
      }
   }

   // logical
   function logical3(op, x, z) {
      switch (z.length) {
         case 0: return x;
         case 1: return `${op}(${x}, ${z[0]})`;
         case 2: return `${op}3(${x}, ${z[0]}, ${z[1]})`;
         default: return `${op}N(${[x, ...z].join(", ")})`;
      }
   }

   // 2-value logic with booleans
   const boolEncoder = {
      name: "boolEncoder",
      value: x => x,
      bool: x => x,
      propagate: propagate,
      check: x => x,
      and_b: (...z) => z.reduce((acc, cur) => `(${acc} && ${cur})`),
      or_b: (...z) => z.reduce((acc, cur) => `(${acc} || ${cur})`),
      not_b: x => `!${x}`,
      and: (...z) => z.reduce((acc, cur) => `(${acc} && ${cur})`),
      or: (...z) => z.reduce((acc, cur) => `(${acc} || ${cur})`),
      not: x => `!${x}`
   };

   // 3-value logic encoding with booleans
   const bool3Encoder = {
      name: "bool3Encoder",
      value: x => x,
      bool: x => x,
      propagate: propagate,
      check: x => `(${x} === undefined) ? err() : ${x}`,
      and_b: (x, ...z) => logical3b("andb", x, z),
      or_b: (x, ...z) => logical3b("orb", x, z),
      not_b: x => `not(${x})`,
      and: (x, ...z) => logical3("and", x, z),
      or: (x, ...z) => logical3("or", x, z),
      not: x => `not(${x})`,
   };

   // (2,3)-value logic encoding with bits
   const bitEncoder = {
      name: "bitEncoder",
      value: x => {
         if (typeof x === "string") {
            return `(${x}) ? 3 : 0`;
         } else if (x === false) {
            return "0";
         } else if (x === true) {
            return "3";
         } else if (x === undefined) {
            return "1";
         } else {
            throw TypeError(`bitEncoder.value: illegal value: ${x}`);
         }
      },
      bool: x => {
         if (typeof x === "string") {
            return `(${x} === 3)`;
         } else if (x === 0) {
            return "false";
         } else if (x === 3) {
            return "true";
         } else if (x === 1) {
            return "undefined";
         } else {
            throw TypeError(`bitEncoder.bool: illegal value: ${x}`);
         }
      },
      propagate: propagate,
      check: x => `(${x} === 1) ? err() : ${x}`,
      and_b: (x, ...z) => logical3b("andb", x, z),
      or_b: (x, ...z) => logical3b("orb", x, z),
      not_b: x => `not(${x})`,
      and: (x, ...z) => logical3("and", x, z),
      or: (x, ...z) => logical3("or", x, z),
      not: x => `not(${x})`
   }

   const logicCompiler = mach.cyclic ? (mach.bitEncoding ? bitEncoder : bool3Encoder) : boolEncoder;

   // generate the net-list
   mach.compileCircuit();
   
   let buf = "";
   let nets = mach.nets;
   let caches = mach.cyclic ? nets.filter(n => "cache" in n) : [];
   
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

   // action caches
   buf += "       // cache declarations\n";
   caches.forEach(n => {
      if (n.cache.id === n.id) buf += `   const C_${n.id} = { armed: false, value: undefined }\n`;
   });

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
   buf += "   const prepareThisArg = (argf, sig, now, pre) => {\n";
   buf += "      argf.nowval = sig.value;\n";
   buf += "      argf.preval = sig.pre_value;\n";
   buf += "      argf.now = now;\n";
   buf += "      argf.pre = pre;\n";
   buf += "   }\n";
   
   // pre-allocate all the ActionNet arguments
   nets
      .filter(n => n instanceof net.ActionNet)
      .forEach(n => {
         const arr = new Array(n.lvl + 1)
            .fill(undefined)
            .forEach((_, i, __) => {
               const sig = "{" + n.accessor_list
                  .map(a => `"${a.signame}": { signame: "${a.signal.name}", nowval: undefined, preval: undefined, now: undefined, pre: undefined }`)
                  .join(", ")
                  + "}";
               buf += `   const ${n.toJSArg()}_${i} = ${sig}\n`;
            });
      });
   buf += "\n";
   
   // declare the net registers
   const regs = nets.filter(n => n instanceof net.RegisterNet)
      .map(n => `${n.toJSReg()} = ${logicCompiler.value(n.nextValue)}`);
   
   // 3-valued logic for cyclic circuit
   if (mach.cyclic) {
      buf += "   function err() { throw new TypeError('Causality error.'); }\n";

      if (mach.bitEncoding) {
         buf += "   function not(a) { return 3 >> a; }\n";
         
         buf += "   function andb(a, b) { return a & b; }\n";
         buf += "   function and(a, b) { const r = a & b; if (r == 1) err(); else return r;}\n";
         
         buf += "   function andb3(a, b, c) { return a & b & c; }\n";
         buf += "   function and3(a, b, c) { const r = a & b & c; if (r == 1) err(); else return r; }\n";
         
         buf += "   function andN(...l) { let res = true; for (let v of l) { if (v === 0) return 0; else if (v === 1) res = false; } if (res) return 3; else err(); }\n";
         
         buf += "   function orb(a, b) { return (a | b); }\n";
         buf += "   function or(a, b) { const r = (a | b); if (r == 1) return err(); else return r; }\n";
         
         buf += "   function orb3(a, b, c) { return a | b | c; }\n";
         buf += "   function or3(a, b, c) { const r = a | b | c; if (r == 1) err(); else return r; }\n";
         
         buf += "   function orN(...l) { let nores = false; for (let v of l) { if (v === 3) return 3; else if (v === 1) nores = true; } if (nores) err(); else return 0; }\n"

      } else {
         buf += "   function not(a) { if (a === undefined) return undefined; else return !a; }\n";
         
         buf += "   function andb(a, b) { if (a && b) return true; else if (a === false || b === false) return false; else return undefined; }\n";
         buf += "   function andb3(a, b, c) { if (a && b && c) return true; else if (a === false || b === false || c === false) return false; else return undefined; }\n";
         
         buf += "   function orb(a, b) { const r = a || b; if (r) return r; else if (a === undefined || b === undefined) return undefined; else return false; }\n";
         buf += "   function orb3(a, b, c) { if (a || b || c) return true; else if (a === undefined || b === undefined || c === undefined) return undefined; else return false; }\n";
         
         
         buf += "   function and(a, b) { const r = (a && b); if (r) return r; if (a === false || b === false) return false; else err(); }\n";
         buf += "   function and3(a, b, c) { const r = (a && b && c); if (r) return r; if (a === false || b === false || c === false) return false; else return err(); }\n";
         buf += "   function andN(...l) { let res = true; for (let v of l) { if (v === false) return false; else if (v === undefined) res = undefined } return res || err(); }\n";
         
         buf += "   function or(a, b) { if (a || b) return true; else if (a === undefined || b === undefined) err(); else return false; }\n";
         buf += "   function or3(a, b, c) { if (a || b || c) return true; else if (a === undefined || b === undefined || c === undefined) err(); else return false; }\n";
         buf += "   function orN(...l) { let res = false; for (let v of l) { if (v) return true; else if (v === undefined) res = true; } if (res) err(); else return false; }\n";
      }
   }
   buf += "\n";
   
   if (regs.length > 0) {
      buf += ("   let " + regs.join(", ") + ";\n\n");
   }
   
   // object function (to be evaluated+linked), see linkJS
   buf += "   // main react function\n";
   buf += ("   const react = function(signals = {}) {\n\n");

   buf += "      const signalsById = this.signalsById;\n\n";
   
   // reset the action caches
   buf += "       // caches reset\n";
   caches.forEach(n => {
      if (n.cache.id === n.id) buf += `      C_${n.cache.id}.armed = false;\n`;
   });
   buf += "\n";
   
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
      buf += "      // registers reset\n";
      nets.filter(n => n instanceof net.RegisterNet)
         .forEach(n => buf += `      ${n.toJSReg()} = ${logicCompiler.value(false)};\n`);
      buf += "\n";
   }
   
   // propagation
   let proplines = [];
   
   while (nets.length > 0) {
      const l = nets.length;
      
      nets = nets.filter(n => {
         if (n.faninList.length === 0) {
            n.propagated = true;
            proplines.push("      undefined;" + comment(n));
            return false;
         } else if (n.faninList.every(f => f.net.propagated)) {
            n.propagated = true;
            proplines.push("      " + n.toJS(logicCompiler, false, false, caches.length > 0) + ";" + comment(n));
            return false;
         } else if (n instanceof net.BottomNet) {
            n.propagated = true;
            proplines.push("      " + n.toJS(logicCompiler, false, false, caches.length > 0) + ";" + comment(n));
            return false;
         } else {
            return true;
         }
      });
      
      if (nets.length === l) {
         
         if (mach.native === "force") {
            const compiler = Object.assign({}, logicCompiler);
            compiler.check = x => x;
            
            // exclude register assignments
            const nets_sans_register = nets.filter(n => !(n instanceof net.RegisterNet));

            // mark all nets as possible bottom
            nets_sans_register.forEach(n => n.maybeBottom = true);

            proplines.push
            proplines.push(`\n      let unpropagated = ${nets_sans_register.filter(n => !(n instanceof net.SignalNet)).length};\n`);
            nets_sans_register.forEach(n => {
               if (n instanceof net.SignalNet) {
                  proplines.push(`      if (${n.toJSVar()} === ${logicCompiler.value(undefined)}) unpropagated++;\n`);
               }
            });
            
            proplines.push(`\n      while (unpropagated > 0) {\n`);
            proplines.push(`         const up = unpropagated;\n\n`);

            // add the unpropagated net
            nets_sans_register.forEach(n => {
               proplines.push("         " + n.toJS(logicCompiler, true, true, caches.length > 0) + ";" + comment(n));
            });

            // propagate to the reisters
            nets.filter(n => (n instanceof net.RegisterNet))
               .forEach(n => {
                  proplines.push("         " + n.toJS(logicCompiler, true, true, caches.length > 0) + ";" + comment(n));
               });

            proplines.push("\n         if (up === unpropagated) {\n");
            if (DEBUG) {
               proplines.push("            let unets = [];\n");
               nets_sans_register.forEach(n => {
                  proplines.push(`            if (${n.toJSVar()} === ${logicCompiler.value(undefined)}) unets.push("${n.id}");\n`);
               });
               proplines.push(`            console.log("*** CAUSALITY ERROR:", up, unpropagated, "unpropagated gates:", unets.join(", "));\n`);
            }
            proplines.push("            throw new TypeError('Causality error.');\n");
            proplines.push("         }\n");
            proplines.push("      }\n");
            break;
         } else {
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
   }
   buf += proplines.join("");
   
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
      const tovar = g.toJSVar();

      if (tovar !== "undefined") {
         buf += `      if (${tovar} !== ${logicCompiler.value(false)} && ${tovar} !== ${logicCompiler.value(undefined)}) {\n`;
         buf += `         invokeListeners(this, "${s.name}", emitted, emittedDebug);\n`;
         buf += `         allEmittedSignals["${s.name}"]=this.signals["${s.name}"].nowval;\n`;
         buf += '      }\n';
      }
   }
   buf += "\n";
   
   buf += `      // global input signals\n`
   for (let k in mach.input_signal_map) {
      const s = mach.input_signal_map[k];
      const g = s.netSigList[0];
      const tovar = g.toJSVar();

      if (tovar !== "undefined") {
         buf += `      if (${tovar} !== ${logicCompiler.value(false)}) allEmittedSignals["${s.name}"]=this.global_signal_map["${s.name}"].nowval;\n`;
      }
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

   if (FORCE_JIT === "true") {
      buf += "\n";
      buf += "   // Request optimization on the next call\n";
      buf += "   %PrepareFunctionForOptimization(react);\n";
      buf += "   %OptimizeFunctionOnNextCall(react);\n\n"
   }
   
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
