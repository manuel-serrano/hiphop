/*=====================================================================*/
/*    serrano/prgm/project/hiphop/hiphop/lib/net.js                    */
/*    -------------------------------------------------------------    */
/*    Author      :  Colin Vidal, Manuel Serrano, Gerard Berry         */      
/*    Creation    :  Sun Sep  9 06:19:12 2018                          */
/*    Last change :  Tue Dec 15 18:04:49 2026 (serrano)                */
/*    Copyright   :  2018-26 Inria                                     */
/*    -------------------------------------------------------------    */
/*    HipHop net construction and propagation                          */
/*=====================================================================*/
"use strict";
"use hopscript";

/*---------------------------------------------------------------------*/
/*    es6 module                                                       */
/*---------------------------------------------------------------------*/
import * as error from "./error.js";
import * as signal from "./signal.js";
import * as ast from "./ast.js";
import { Process as process } from "./config.js";

export { DEBUG_PROPAGATE, DEBUG_ACTION }
export { resetNetId, resetReceiveStats, getReceiveStats };
export { FAN };
export { Net, WireNet, RegisterNet, LogicalNet, BottomNet, SignalNet, ActionNet };
export { TestExpressionNet, EmitNet };
export { makeSig, makeOr, makeAnd, makeBottom };
export { fromJSON };

/*---------------------------------------------------------------------*/
/*    DEBUG                                                            */
/*---------------------------------------------------------------------*/
const DEBUG_PROPAGATE = process.env.HIPHOP_TRACE
   && process.env.HIPHOP_TRACE.split(",").find(n => n === "propagate");
const DEBUG_PROPAGATE_STATS = process.env.HIPHOP_TRACE
   && process.env.HIPHOP_TRACE.split(",").find(n => n === "propagate-stats");
const DEBUG_ACTION = process.env.HIPHOP_TRACE
   && process.env.HIPHOP_TRACE.split(",").find(n => n === "action");

/*---------------------------------------------------------------------*/
/*    fanin/fanout connections                                         */
/*---------------------------------------------------------------------*/
const FAN = { STD: 1, NEG: 2, DEP: 3 };

/*---------------------------------------------------------------------*/
/*    globalId; ...                                                    */
/*---------------------------------------------------------------------*/
let globalId = 0;
let receiveStats = 0;

/*---------------------------------------------------------------------*/
/*    resetNetId ...                                                   */
/*---------------------------------------------------------------------*/
function resetNetId(cnt = 0) {
   globalId = cnt;
}

/*---------------------------------------------------------------------*/
/*    resetReceiveStats ...                                            */
/*---------------------------------------------------------------------*/
function resetReceiveStats(cnt = 0) {
   receiveStats = cnt;
}

/*---------------------------------------------------------------------*/
/*    getReceiveStats ...                                              */
/*---------------------------------------------------------------------*/
function getReceiveStats() {
   return receiveStats;
}

/*---------------------------------------------------------------------*/
/*    Net ...                                                          */
/*    -------------------------------------------------------------    */
/*    Net Root class hierarchy.                                        */
/*---------------------------------------------------------------------*/
// @sealed
class Net {
   id;
   astNode;
   faninList;
   fanoutList;
   lvl;
   trueFaninCount;
   dependencyCount;
   value;
   isInKnownList;
   valid;
   sweepable = true;
   sweeped = false;
   dfn;
   head;
   ctor = false;
   maybeBottom = false;
   origin; // used only for the cycle removal
   #dependencyCount;
   #trueFaninCount;
   #len;
   #debugTrace;
   
   constructor(astNode, debugName, lvl) {
      if (astNode && astNode.machine.verbose > 0 && typeof debugName !== "string") {
	 throw new Error(`bad "debugName" (${typeof debugName}) for Net ${this.constructor.name} from ast node ${astNode.ctor}`);
      }
      if (typeof lvl !== "number") {
	 throw new Error(`bad "lvl" (${typeof lvl}) for Net ${this.constructor.name} from ast node ${astNode.ctor}`);
      }

      // MS 28feb2025, why do we need both?
      if (astNode) {
	 astNode.machine.nets.push(this);
	 astNode.net_list.push(this);
      }

      this.debugName = debugName;
      this.id = globalId++;
      this.astNode = astNode;
      this.faninList = [];
      this.fanoutList = [];
      this.lvl = lvl;
      this.trueFaninCount = 0;
      this.dependencyCount = 0;
      this.value = undefined;
      this.isInKnownList = false;
      this.valid = true; // see invalidate below
      this.#dependencyCount = 0;
      this.#trueFaninCount = 0;
      this.#len = 0;
   }

   dup() {
      throw new error.InternalError(`dup not implemented ${this.constructor.name}`);
   }
   
   // GB for net dumping
   LogicalNetType() {
      return "";
   }

   setDebugTrace(trace = false) {
      this.sweepable = false;
      if (trace) {
	 this.#debugTrace = trace;
      } else {
	 this.#debugTrace = function() {
	    return(`${this.id} ${this.debugName}@${this.astNode.loc.pos} <= ${this.value}`);
	 }
      }
   }

   getDebugTrace() {
      return this.#debugTrace;
   }

   getNonSweepedParent() {
      const parent = this.astNode.parent;

      if (parent) {
	 if (parent.net_list.length && parent.net_list.every(n => n.sweeped)) {
	    return parent.net_list[0].getNonSweepedParent();
	 } else {
	    return parent;
	 }
      } else {
	 return undefined;
      }
   }
   
   connectTo(net, connType) {
      function makeFan(net, connType) {
	 return { 
	    net: net,
	    polarity: connType !== FAN.NEG,
	    dependency: connType === FAN.DEP,
	    antagonist: null
	 }
      }

      if (connType === undefined || connType < FAN.STD || connType > FAN.DEP) {
	 throw new error.TypeError("illegal fan type", this.astNode.loc);
      }

      if (!net) {
	 throw new error.TypeError(`${this.debugName}: undefined net`,
  				   this.astNode.loc);
      }

      if (net instanceof RegisterNet) {
	 if (net.faninList.length === 1) {
	    throw new error.TypeError("too many fanin for register",
				      net.astNode.loc);
	 }
	 if (connType === FAN.DEP) {
	    throw new error.TypeError("illegal dependency",
				      net.astNode.loc);
	 }
      }

      let fanout = makeFan(net, connType);
      let fanin = makeFan(this, connType);
      fanout.antagonist = fanin;
      fanin.antagonist = fanout;
      
      this.fanoutList.push(fanout);
      net.faninList.push(fanin);
      
      if (net instanceof WireNet) {
	 if (net.faninList.length >= 2) {
	    throw new error.TypeError(`Wire "${net.id} ${net.debugName}" with more than one fanin [${net.faninList.map(f => f.net.id + ":" + f.net.debugName).join(", ")}]`,
				      net.astNode.loc);
	 }
      }
   }

   promoteAsLogicalGate() {
      // Promotes a WireNet or RegisterNet as a LogicalNet
      // and reroute the fanins.

      function connType(fan) {
	 if (!fan.polarity) {
	    return FAN.NEG;
	 } else if (fan.dependency) {
	    return FAN.DEP;
	 } else {
	    return FAN.STD;
	 }
      }
      
      const n = makeOr(this.astNode, this.debugName, this.lvl);
      const fan = this.faninList[0];
      const src = fan.net;

      src.fanoutList = src.fanoutList.filter(fan => fan.net !== this);
      src.connectTo(n, connType(fan));

      this.faninList = [];
      n.connectTo(this, FAN.STD);

      return n;
   }
   
   toJSON() {
      const $ast = { ctor: this.ctor || this.astNode.ctor, loc: this.astNode.loc, id: this.astNode.key, depth: this.astNode.depth };
      const parent = this.getNonSweepedParent();
      const $parent = parent
	 ? { ctor: parent.ctor, loc: parent.loc, id: parent.key, depth: parent.depth }
	 : undefined;
      const $propagated = this.isInKnownList;
      const $value = $propagated ? this.value : undefined;
      const $name = this.astNode.machine.reincarnation
	 ? `${this.debugName}/${this.lvl} [${this.astNode.ctor}]`
	 : `${this.debugName}/${this.lvl} [${this.astNode.ctor}:${this.astNode.loc.pos}]`;

      return {
	 id: this.id,
	 lvl: this.lvl,
	 type: this.LogicalNetType(),
	 fanout: this.fanoutList
	    .map(fan => { return { id: fan.net.id, polarity: fan.polarity, dep: fan.dependency }}),
	 fanin: this.faninList
	    .map(fan => { return { id: fan.net.id, polarity: fan.polarity, dep: fan.dependency }}),
	 $name: $name,
	 $sweepable: this.sweepable,
	 $maybeBottom: this.maybeBottom,
	 $inCycle: this.inCycle,
	 $ast, $parent, $propagated, $value
      }
   }

   reset(reset_machine) {
      this.isInKnownList = false;
      const faninList = this.faninList;
      const len = faninList.length;

      if (len !== this.#len) {
	 this.#dependencyCount = 0;
	 this.#trueFaninCount = 0;
	 this.#len = len;
	 
      	 for (let i = 0; i < len; i++) {
	    const fanin = faninList[i];
	    if (fanin.dependency) {
	       this.#dependencyCount++;
	    } else {
	       this.#trueFaninCount++;
	    }
      	 }
      }

      this.dependencyCount = this.#dependencyCount;
      this.trueFaninCount = this.#trueFaninCount;
   }

   invalidate() {
      // a net is invalidate when its owner AST node is removed from
      // the program (see ast.removeChild)
      this.valid = false;
   }

   trace(age) {
      // debug see compiler.js
      if (this.#debugTrace) {
	 console.error(`[${age}] ${this.#debugTrace()}`);
      }
      return this;
   }
   
   propagate(knownList, age) {
      const trace = this.astNode.machine.tracePropagation || DEBUG_PROPAGATE;

      if (trace) {
	 console.error(`[${age}] propagate ${this.id} v=${this.value} [${this.debugName}::${this.constructor.name}])`);
      }

      this.fanoutList.forEach(fanout => {
         let propagatedValue = (fanout.polarity ? this.value : !this.value);
	 
	 if (trace) fanout.net.receiveTraceEnter(fanout.dependency);
	 
	 if (fanout.net.receive(propagatedValue, fanout.dependency)) {
	    fanout.net.isInKnownList = true;
	    knownList.push(fanout.net);

	    fanout.net.trace(age);
	 }
	 
	 if (trace) fanout.net.receiveTraceExit();

         if (DEBUG_PROPAGATE_STATS) receiveStat++;
      });
   }

   receiveTraceEnter() {
   }

   receiveTraceExit() {
   }
   
   receiveNoValue() {
      if (this.isInKnownList) {
	 // already handled, return immediately,
	 // nothing to be done by the caller.
	 return false;
      }
      
      // only used from a disconnected wire net
      this.trueFaninCount--;

      if (this.trueFaninCount === 0) {
	 this.value = false;
	 return true;
      } else {
	 return false;
      }
   }
   
   receive(_1, _2) {
      throw new error.InternalError(`receive not implemented ${this.constructor.name}`);
   }

   toJSVar() {
      if (this.sweeped) {
	 return "undefined";
      } else {
	 return "_" + this.id;
      }
   }

   toJSDecl(logicCompiler) {
      if (this.faninList.length === 0) {
	 return `${this.toJSVar()} = ${logicCompiler.value(this.neutral)}`;
      } else {
	 return `${this.toJSVar()} = ${logicCompiler.value(undefined)}`;
      }
   }

   toJSAction() {
      return false;
   }
   
   guardJS(logicCompiler, guard, expr) {
      if (!guard) {
         return expr;
      } else {
         return `if (${this.toJSVar()} === ${logicCompiler.value(undefined)}) { ${expr} }`;
      }
   }

   propagateJS(logicCompiler, propagate, expr) {
      if (!propagate) {
         return expr;
      } else {
         return `{ ${expr}; if (${this.toJSVar()} !== ${logicCompiler.value(undefined)}) ${logicCompiler.propagate(`${this.id}`)}; }`;
      }
   }
   
   toJS(logicCompiler, guard, propagate, cache) {
      if (this.faninList.length === 0) {
	 return `${this.toJSVar()} = ${logicCompiler.value(this.neutral)}`;
      } else {
	 const ins = this.faninList
            .filter(f => !f.dependency)
	    .map(f => {
               if (f.polarity === false) {
                  return (this.maybeBottom
                     ? logicCompiler.not_b(f.net.toJSVar())
                     : logicCompiler.not(f.net.toJSVar()));
               } else {
                  return f.net.toJSVar();
               }
            });
	 const deps = this.faninList
            .filter(f => f.dependency)
            .map(f => `${f.net.toJSVar()} !== ${logicCompiler.value(undefined)}`);
	 let expr;
         
	 if (ins.length === 0) {
	    expr = logicCompiler.value(this.neutral);
         } else if (ins.length === 1) {
            if (!this.maybeBottom && this.faninList[0].net.maybeBottom) {
               expr = logicCompiler.check(ins[0]);
            } else {
	       expr = ins[0];
            }
         } else {
            const op = this.neutral
               ? ((this.maybeBottom) ? logicCompiler.and_b : logicCompiler.and)
               : ((this.maybeBottom) ? logicCompiler.or_b : logicCompiler.or);
	    expr = op.apply(undefined, ins);
	 }

         if (false) {
            const js = `${this.toJSVar()} = ${expr}`;
            
            if (deps.length >= 1) {
               const undef = logicCompiler.value(undefined);
               const exprd = deps.reduce((acc, cur) => `(${acc} && ${cur})`);

               return this.guardJS(
                  logicCompiler, guard,
                  `if (${exprd}) { ${this.propagateJS(logicCompiler, propagate, js)} }`);
            } else {
               return this.guardJS(
                  logicCompiler, guard,
                  this.propagateJS(logicCompiler, propagate, js));
            }
         } else {
            if (deps.length >= 1) {
               const exprd = deps.reduce((acc, cur) => `(${acc} && ${cur})`);

               const if_false = propagate
                  ? `{ ${this.toJSVar()} = ${logicCompiler.value(false)}; ${logicCompiler.propagate(`${this.id}`)} }`
               : `${this.toJSVar()} = ${logicCompiler.value(false)}`;
               const if_true = `if (${exprd} /*dep*/) { ${this.propagateJS(logicCompiler, propagate, `${this.toJSVar()} = ${expr}`) } }`;
               
               return this.guardJS(
                  logicCompiler, guard,
                  `const __${this.id} = ${expr}; if (__${this.id} === ${logicCompiler.value(false)}) { ${if_false} } else if (__${this.id} !== ${logicCompiler.value(undefined)}) { ${if_true} }`);
            } else {
               return this.guardJS(
                  logicCompiler, guard,
                  this.propagateJS(
                     logicCompiler, propagate,
                     `${this.toJSVar()} = ${expr}`));
            }
         }
      }
   }
}

/*---------------------------------------------------------------------*/
/*    WireNet ...                                                      */
/*    -------------------------------------------------------------    */
/*    This nets are only used during the compilation. They are         */
/*    used to implement the circuits interface and they must be        */
/*    elimnated after the compilation completes.                       */
/*---------------------------------------------------------------------*/
// @sealed
class WireNet extends Net {
   constructor(astNode, debugName, lvl) {
      super(astNode, debugName, lvl);
      this.lvl = lvl;
      this.neutral = false;
   }
   
   dup() {
      return new WireNet(this.astNode, this.debugName + "'", this.lvl);
   }

   LogicalNetType () {
      return "WIRE";
   }

   receive(value, _) {
      this.value = value;
      return true;
   }

   receiveTraceEnter() {
      console.error(`   *> ${this.id} value:${this.value} (${this.debugName})`);
   }
   
   receiveTraceExit() {
      console.error(`   *< ${this.id} value:${this.value} (${this.debugName})`);
   }
}

/*---------------------------------------------------------------------*/
/*    RegisterNet ...                                                  */
/*---------------------------------------------------------------------*/
// @sealed
class RegisterNet extends Net {
   dynamic;
   stable_id;
   nextValue;
   
   constructor(astNode, debugName, lvl) {
      super(astNode, debugName, lvl);

      if (astNode) {
	 this.stable_id = astNode.instr_seq + "_" + astNode.next_register_id++;
      } else {
	 this.stable_id = RegisterNet.next_register_id++;
      }

      // If true, this register must be true after the first machine
      // reinitialization (that follow a compilation)
      this.dynamic = false;
      this.sweepable = false;
      this.nextValue = this.value;
   }

   static next_register_id = 0;
   
   LogicalNetType() {
      return "REG";
   }

   toJSON() {
      const d = super.toJSON();

      if (this.astNode.machine.verbose > 0) {
	 return Object.assign(d, {
	    $value: this.nextValue
	 });
      } else {
	 return d;
      }
   }
      
   reset(reset_machine) {
      super.reset(reset_machine);

      if (this.dynamic) {
	 this.nextValue = true;
	 this.dynamic = false;
	 return;
      }

      if (reset_machine) {
	 this.nextValue = this.value = false;
      } else {
	 this.value = this.nextValue;
      }
   }

   receiveTraceEnter() {
      console.error(`   => ${this.id} value:${this.value} (${this.debugName})`);
   }
   
   receiveTraceExit() {
      console.error((this.isInKnownList ? "   !< " : "    < ") + this.id + " "
	 + (this.dependencyCount + "+" + this.trueFaninCount)
	 + " v=" + this.nextValue
	 + " " + "(" + this.debugName + "::" + this.constructor.name + ")");
   }

   receive(value, _) {
      this.trueFaninCount--;

      if (this.trueFaninCount < 0) {
	 throw new error.TypeError("Out of range Register.trueFaninCount",
				    this.astNode.loc);
      }
      this.nextValue = value;
      return false;
   }

   toJSReg() {
     return "R" + this.id;
   }

   toJSDecl(logicCompiler) {
      return `${this.toJSVar()} = ${this.toJSReg()}`;
   }
   
   // RegisterNet
   toJS(logicCompiler, guard, propagate, cache) {
      const f = this.faninList[0];
      
      if (f.polarity === false) {
         return `${this.toJSReg()} = ${logicCompiler.not(f.net.toJSVar())}`;
      } else {
         return `${this.toJSReg()} = ${f.net.toJSVar()}`;
      }
   }
}

/*---------------------------------------------------------------------*/
/*    LogicalNet                                                       */
/*---------------------------------------------------------------------*/
// @sealed
class LogicalNet extends Net {
   neutral;
   
   constructor(astNode, debugName, lvl, neutral) {
      super(astNode, debugName, lvl);

      if (neutral != undefined && neutral != true && neutral != false) {
	 throw new error.TypeError("`neutral` must be a boolean",
				   this.astNode.loc);
      }
      this.neutral = neutral;
   }

   dup() {
      return new LogicalNet(this.astNode, this.debugName + "'", this.lvl, this.neutral);
   }

   LogicalNetType () {
      if (this.neutral === true) {
         return this.faninList.length === 0 ? "TRUE" : "AND";
      } else {
         return this.faninList.length === 0 ? "FALSE" : "OR";
      }
   }

   reset(reset_machine) {
      super.reset(reset_machine);

      if (this.faninList.length === 0) {
	 this.value = this.neutral;
      } else {
	 this.value = undefined;
      }
   }

   receiveTraceEnter(fromDep) {
      console.error("   "
	 + (fromDep ? "~> " : "-> ")
	 + this.id + " "
	 + (this.dependencyCount + "+" + this.trueFaninCount)
	 + " val=" + this.value + " neutral=" + this.neutral
	 + " " + "(" + this.debugName + "::" + this.constructor.name + ")");
   }

   receiveTraceExit() {
      console.error((this.isInKnownList ? "   !< " : "    < ") + this.id + " "
	 + (this.dependencyCount + "+" + this.trueFaninCount)
	 + " val=" + this.value
	 + " " + "(" + this.debugName + "::" + this.constructor.name + ")");
   }

   receiveValue(value) {
      // true fanin
      this.trueFaninCount--;
      
      if (value !== this.neutral) {
	 // value received is not-neutral, immediately becomes the net's
	 // value, always return true because dependencies are not
	 // relevant anymore
	 this.value = value;
	 return true;
      } else {
	 // neutral value received, value becomes neutral if no more
	 // true fanin, but then return true only if there are
	 // no more dependencies
	 if (this.trueFaninCount === 0) {
	    this.value = this.neutral;
	    return true;
	 } else {
	    // wait for more inputs
	    return false;
	 }
      }
   }
      
   receive(value, fromDep) {
      if (this.isInKnownList) {
	 // already handled, return immediately,
	 // nothing to be done by the caller.
	 return false;
      }

      this.checkNet(undefined);
      
      if (fromDep) {
	 if (--this.dependencyCount) {
	    return false;
	 } else {
	    if (this.trueFaninCount === 0) {
	       this.value = this.neutral;
	       return true;
	    } else {
	       return false;
	    }
	 }
      } else {
	 return this.receiveValue(value);
      }
   }

   checkNet(nvalue) {
      if (this.dependencyCount < 0 || this.trueFaninCount < 0) {
	 throw new error.TypeError(
	    "Out of range fanin/dependency count." +
	       this.debugName + "(" + this.id + ")" +
	       " [" + this.trueFaninCount + " " +
	       this.dependencyCount + " " +
	       this.faninList.length + "]",
	    this.astNode.loc);
      }
      if (this.neutral !== nvalue && nvalue !== undefined) {
	 throw new Error.TypeError(`Bad net neutral value ${this.id}`);
      }
   }
}

/*---------------------------------------------------------------------*/
/*    BottomNet                                                        */
/*    -------------------------------------------------------------    */
/*    Used only when removing cycles (see uncycle.js).                 */
/*---------------------------------------------------------------------*/
// @sealed
class BottomNet extends LogicalNet {
   toJS(logicCompiler, guard, propagate, cache) {
      return `${this.toJSVar()} = ${logicCompiler.value(undefined)}`;
   }
}

/*---------------------------------------------------------------------*/
/*    SignalNet                                                        */
/*---------------------------------------------------------------------*/
// @sealed
class SignalNet extends LogicalNet {
   accessibility = 0;
   signal;
   signame;
   
   constructor(astNode, signal, signame, accessibility, lvl, neutral) {
      super(astNode, signame, lvl, neutral);
      this.sweepable = !(accessibility & ast.OUT);
      this.accessibility = accessibility;
      this.signal = signal;
      this.signame = signame;
   }

   reset(reset_machine) {
      super.reset(reset_machine);
      this.value = this.neutral;
   }
   
   dup() {
      const net = new SignalNet(this.astNode, this.signal, this.signame, this.accessibility, this.lvl, this.neutral);
      net.debugName += "'";
      return net;
   }

   LogicalNetType () {
      return "SIG";
   }

   toJSON() {
      const d = super.toJSON();
      d.signame = this.signame;
      d.accessibility = this.accessibility;
      d.neutral = this.neutral;
      return d;
   }
   
   toJSDecl(logicCompiler) {
      if (this.accessibility & ast.IN) {
         if (this.faninList.length === 0) {
	    return `${this.toJSVar()} = (${logicCompiler.value(`"${this.signal.name}" in signals`)})`;
         } else {
	    return `${this.toJSVar()} = (("${this.signal.name}" in signals) ? ${logicCompiler.value(true)} : ${logicCompiler.value(undefined)})`;
         }
      } else if (this.faninList.length === 0) {
	 return `${this.toJSVar()} = ${logicCompiler.value(false)}`;
      } else {
	 return `${this.toJSVar()} = ${logicCompiler.value(undefined)}`;	    
      }
   }

   // SignalNet
   toJS(logicCompiler, guard, propagate, cache) {
      if (this.accessibility & ast.IN) {
         // if the signal has been from within javascript, independently
         // of the what the circuit produces, it remains true
         const expr = super.toJS(logicCompiler, false, propagate, cache);
         
         return this.guardJS(
            logicCompiler, guard,
            `if (${this.toJSVar()} !== ${logicCompiler.value(true)}) ${expr}`); 

      } else {
         return super.toJS(logicCompiler, guard, propagate, cache);
      }
   }

/*    toJS(logicCompiler, guard, propagate, cache) {                   */
/*       if (this.faninList.length === 0) {                            */
/*          const expr = `if (${this.toJSVar()} !== ${logicCompiler.value(this.neutral)})\n`;o */
/*       } else {                                                      */
/*          const ins = this.faninList;                                */
/* 	 const deps = ins                                              */
/* 	    .map(f => (f.polarity === false ?                          */
/*                (this.maybeBottom                                    */
/*                   ? logicCompiler.not_b(f.net.toJSVar())            */
/*                   : logicCompiler.not(f.net.toJSVar()))             */
/*                : f.net.toJSVar()));                                 */
/* 	 let expr;                                                     */
/*                                                                     */
/* 	 if (deps.length === 0) {                                      */
/* 	    expr = `${logicCompiler.value(true)}`;                     */
/*          } else if (deps.length === 1) {                            */
/*             if (!this.maybeBottom && ins[0].net.maybeBottom) {      */
/*                expr = `${logicCompiler.check(deps[0])}`;            */
/*             } else {                                                */
/* 	       expr = `${deps[0]}`;                                    */
/*             }                                                       */
/* 	 } else {                                                      */
/*             const op =                                              */
/*                this.neutral                                         */
/*                ? ((this.maybeBottom) ? logicCompiler.and_b : logicCompiler.and) */
/*                : ((this.maybeBottom) ? logicCompiler.or_b : logicCompiler.or); */
/* 	    expr = `${op.apply(undefined, deps)}`;                     */
/* 	 }                                                             */
/*                                                                     */
/*          const v = this.toJSVar();                                  */
/*          return this.guardJS(                                       */
/*             logicCompiler, guard,                                   */
/*             `if (${v} !== ${logicCompiler.value(true)}) ${this.propagateJS(logicCompiler, propagate, `${v} = ${expr}`)}`); */
/*       }                                                             */
/*    }                                                                */
}

/*---------------------------------------------------------------------*/
/*    ActionNet ...                                                    */
/*---------------------------------------------------------------------*/
// @sealed
class ActionNet extends LogicalNet {
   func;
   accessor_list;
   actionArgs;
   // The cache structure is needed because of the uncycle optimizaton
   // see (uncycle.js) that duplicates ActionNet and TestExpressionNet.
   // All these duplicas must share a unique cache so that in each instant
   // only one action is executed.
   cache;

   constructor(astNode, debugName, lvl, func, accessor_list) {
      super(astNode, debugName, lvl, true);

      this.cache = { id: this.id, armed: false, value: false };
      this.func = func;
      this.accessor_list = accessor_list;
      this.actionArgs = new Array(lvl + 1).fill(false);
      signal.runtimeSignalAccessor(astNode, accessor_list, lvl, this);
      // pre-allocate the objects that will be passed as 
      // the "this" to user actions
      for (let i = 0; i <= lvl; i++) {
	 this.actionArgs[i] = new signal.ActionArg(accessor_list);
      }
   }

   dup() {
      return new ActionNet(this.astNode, this.debugName + "'", this.lvl, this.func, this.accessor_list);
   }
   
   LogicalNetType () {
      return (this.neutral ? "ACTION" : "ACTION-");
   }

   toJSON() {
      function pp(fun) {
	 const s = fun.toString()
	    .replace(/function *\(\) {/, "")
	    .replace(/return \(\(\(\) => {/, "")
	    .replace(/}\)\(\)\);/, "")
	    .replace(/}/, "")
	    .replace(/\n\n*/g," ")
	    .replace(/>/g, "&gt;")
	    .replace(/</g, "&lt;")
	    .trim()
	 return s;
      }

      const d = super.toJSON();

      if (this.astNode.machine.verbose > 0) {
	 return Object.assign(d, {
	    $signals: this.accessor_list.map(x => x.signame + "?").join(),
	    $action: this.func ? pp(this.func) : "undefined"
	 });
      } else {
	 return d;
      }
   }
   
   reset(reset_machine) {
      super.reset(reset_machine);
      this.cache.armed = false;
   }
   
   receive(value, fromDep) {
      if (this.isInKnownList) {
	 // already handled, return immediately,
	 // nothing to be done by the caller.
	 return false;
      }

      this.checkNet(true);

      if (fromDep) {
	 if (--this.dependencyCount) {
	    return false;
	 } else if (this.trueFaninCount === 0) {
	    if (this.value == undefined) {
	       this.value = this.neutral;
	    }

	    if (this.value === true) {
	       this.action();
	    }
	    return true;
	 } else {
	    return false;
	 }
      } else if (this.receiveValue(value)) {
	 if (this.dependencyCount === 0) {
	    if (this.value === true) {
	       this.action();
	    }
	    return true;
	 } else if (this.value !== this.neutral) {
	    return true;
	 } else {
	    return false;
	 }
      } else {
	 return false;
      }
   }

   apply_func() {
      if (this.func) {
	 const functhis = this.actionArgs[this.lvl];

	 functhis.prepare(this.accessor_list, this.lvl);
	 functhis.id = this.id;
	 const res = this.func.call(functhis);

	 if (this.astNode.machine.tracePropagation || DEBUG_PROPAGATE || DEBUG_ACTION) {
	    console.error(`   ## action ${this.id} ${this.debugName}/${this.lvl} -> ${res}`);
	 }

	 return res;
      } else {
	 // No function is provided to the ActionNet, hence, accessor
	 // list has only one element, to access to a signal
	 // (pre)presence.
	 const tmp = this.accessor_list[0];
	 const sig = tmp.signal;

	 if (tmp.get_pre) {
	    return sig.preSigNet.value;
	 } else {
	    const lvl = this.lvl;
	    const min_lvl = lvl > sig.astNode.depth ? sig.astNode.depth : lvl;
	    
	    return sig.netSigList[min_lvl].value;
	 }
      }
   }

   action() {
      if (!this.cache.armed && this.valid) {
	 this.cache.armed = true;
	 this.apply_func();
      }
   }

   toJSAction() {
      return `A${this.id}`;
   }
   
   toJSArg() {
      return `T${this.id}`;
   }

   toJSprepareThisArg(logicCompiler, ax) {
      const lvl = this.lvl;
      const sig = ax.signal;
      const now = sig.netSigList[Math.min(lvl, sig.depth)].toJSVar();
      const pre = lvl >= sig.depth ? (sig.preSigNet.toJSVar ? logicCompiler.bool(sig.preSigNet.toJSVar()) : undefined) : false;

      return `prepareThisArg(${this.toJSArg()}_${lvl}["${ax.signame}"], signalsById[${sig.id}], ${logicCompiler.bool(now)}, ${pre})`;
   }
   
   toJSCall(cache) {
      if (this.func) {
         if (this.accessor_list.length === 0) {
            const txt = this.func.toString();
            let m;
            if (m = txt.match(/^function[ ]*\(\)[ \n]*{[ \n]*return[ \n]+([0-9]+|true|false|undefined|"[^"]*"|'[^']*');[ \n]*}[ \n]*$/)) {
               return m[1];
            }
         } 

         if (cache) {
            const ccache = `C_${this.cache.id}`;
	    return `(${ccache}.armed) ? ${ccache}.value : (${ccache}.armed = true, ${ccache}.value = ${this.toJSAction()}.call(${this.toJSArg()}_${this.lvl}), ${ccache}.value)`;
         } else {
	    return `${this.toJSAction()}.call(${this.toJSArg()}_${this.lvl})`;
         }
      } else {
	 const tmp = this.accessor_list[0];
	 const sig = tmp.signal;

	 if (tmp.get_pre) {
	    return sig.preSigNet.toJSVar();
	 } else {
	    const lvl = this.lvl;
	    const min_lvl = lvl > sig.astNode.depth ? sig.astNode.depth : lvl;
	    
	    return sig.netSigList[min_lvl].toJSVar();
	 }
      }
   }

   // ActionNet
   toJS(logicCompiler, guard, propagate, cache) {
      const d = super.toJS(logicCompiler, false, propagate, cache);

      const act = deleteDuplicates(this.accessor_list)
	 .map(ax => this.toJSprepareThisArg(logicCompiler, ax))
	 .concat([this.toJSCall(cache && this.cache)])
	 .join("; ");
      const expr = `${d}; if (${logicCompiler.bool(this.toJSVar())}) { ${act}; }`;
      return this.guardJS(logicCompiler, guard, expr);
   }
}

/*---------------------------------------------------------------------*/
/*    TestExpressionNet ...                                            */
/*---------------------------------------------------------------------*/
// @sealed
class TestExpressionNet extends ActionNet {
   constructor(astNode, debugName, lvl, func, accessor_list) {
      super(astNode, debugName, lvl, func, accessor_list);
   }

   dup() {
      return new TestExpressionNet(this.astNode, this.debugName + "'", this.lvl, this.func, this.accessor_list);
   }
   
   LogicalNetType () {
      return (this.neutral ? "TEST" : "TEST-");
   }

   receive(value, fromDep) {
      if (this.isInKnownList) {
	 // already handled, return immediately,
	 // nothing to be done by the caller.
	 return false;
      }

      this.checkNet(true);

      if (fromDep) {
	 if (--this.dependencyCount) {
	    return false;
	 } else if (this.trueFaninCount === 0) {
	    this.action();
	    
	    return true;
	 } else {
	    return false;
	 }
      } else if (this.receiveValue(value)) {
	 if (this.value !== this.neutral) {
	    return true;
	 } else if (this.dependencyCount === 0) {
	    this.action();
	    
	    return true;
	 } else {
	    return false;
	 }
      } else {
	 return false;
      }
   }

   action() {
      if (!this.cache.armed && this.valid) {
	 const v = !!this.apply_func();
	 this.cache.armed = true;
	 this.value = this.cache.value = v;
	 return v;
      } else {
	 this.value = this.cache.value
      }
   }
   
   toJS(logicCompiler, guard, propagate, cache) {
      // skip the ActinoNet class otherwise the action is executed twice
      const d = LogicalNet.prototype.toJS.call(this, logicCompiler, false, propagate);
      
      const act = deleteDuplicates(this.accessor_list)
	 .map(ax => this.toJSprepareThisArg(logicCompiler, ax))
	 .concat([`${this.toJSVar()} = ${logicCompiler.value(this.toJSCall(cache && this.cache))}`])
	 .join("; ");
      const expr = `${d}; if (${logicCompiler.bool(this.toJSVar())}) { ${act}; }`;
      return this.guardJS(logicCompiler, guard, expr);
   }
}

/*---------------------------------------------------------------------*/
/*    EmitNet ...                                                      */
/*---------------------------------------------------------------------*/
// @sealed
class EmitNet extends ActionNet {
   signal_depth;
   min_lvl;
   signal;
   
   constructor(astNode, signal, debugName, lvl, func, accessor_list) {
      super(astNode, debugName, lvl, func, accessor_list);

      this.signal = signal;
      this.signal_depth = this.signal.depth;
      this.min_lvl = lvl > this.signal_depth ? this.signal_depth : lvl;
      // MS 25sep2026, the connection has been moved to comp-int.js and
      // comp-new.js as it was illegal for dup to automatically connect
      // some node to the circuit. This was beaking the uncycle optimization
      //this.connectTo(signal.dependency_netSigList[this.min_lvl], FAN.DEP);
   }

   dup() {
      return new EmitNet(this.astNode, this.signal,
			 this.debugName + "'",
			 this.lvl, this.func, this.accessor_list);
   }
   
   LogicalNetType () {
      return (this.neutral ? "EMIT" : "EMIT-");
   }

   toJSON() {
      const d = super.toJSON();
      if (this.astNode.machine.verbose > 0 && this.signal) {
	 const signal = this.astNode.machine.reincarnation
	    ? `!${this.signal.name}:${this.signal_depth}`
	    : `!${this.signal.name}`;
	 
	 return Object.assign(d, { signal });
      } else {
	 return d;
      }
   }
      
   action() {
      if (!this.cache.armed && this.valid && this.value === this.neutral) {
         // GB BAD : min_lvl for set_value, not lvl as in Colin's code !
	 // actually, no signal level is needed here since the signal is
	 // reset beween two levels, but good potential sanity check for debug
	 // to debug: console.error(this.signal.name, " at ", this.signal_depth,
	 //                          " lvl ", this.min_lvl);
         this.cache.armed = true;
	 this.signal.set_value(this.apply_func(), this.min_lvl, this.astNode.loc);
      }
      
      return this.neutral;
   }

   toJS(logicCompiler, guard, propagate, cache) {
      const d = LogicalNet.prototype.toJS.call(this, logicCompiler, false, propagate);
      let call = undefined;

      const axs = deleteDuplicates(this.accessor_list)
	 .map(ax => this.toJSprepareThisArg(logicCompiler, ax));
      const debugarg = this.astNode.machine.debug
         ? JSON.stringify(this.astNode.loc)
         : "false";
      
      let expr;

      if (cache && this.cache) {
         const cache = `C_${this.cache.id}`;
         expr = `${d}; if (${logicCompiler.bool(this.toJSVar())}) { ${axs.join("; ")}; if (!${cache}.armed) { ${cache}.armed = true; this.signalsById[${this.signal.id}].set_value(${this.toJSCall(false)}, ${this.min_lvl}, ${debugarg}); } }`;
      } else {
         expr = `${d}; if (${logicCompiler.bool(this.toJSVar())}) { ${axs.join("; ")}; this.signalsById[${this.signal.id}].set_value(${this.toJSCall(false)}, ${this.min_lvl}, ${debugarg}); }`;
      }

      return this.guardJS(logicCompiler, guard, expr);
   }
}

/*---------------------------------------------------------------------*/
/*    deleteDuplicates ...                                             */
/*    -------------------------------------------------------------    */
/*    Remove signal accessors that appears twice in the list as        */
/*    the JS compilation find all signal properties at once.           */
/*---------------------------------------------------------------------*/
function deleteDuplicates(lst) {
   return lst.filter((el, i, lst) => {
      const sig = el.signal;
      
      for (let j = 0; j < i; j++) {
	 if (lst[j].signal === sig) {
	    return false;
	 }
      }
      return true;
   });
}

/*---------------------------------------------------------------------*/
/*    makeSig ...                                                      */
/*---------------------------------------------------------------------*/
function makeSig(astNode, signal, signame, accessibility, lvl = 0) {
   return new SignalNet(astNode, signal, signame, accessibility, lvl, false);
}

/*---------------------------------------------------------------------*/
/*    makeOr ...                                                       */
/*---------------------------------------------------------------------*/
function makeOr(astNode, debugName, lvl = 0, ctor = false) {
   const net = new LogicalNet(astNode, debugName, lvl, false);
   net.ctor = ctor;
   return net;
}

/*---------------------------------------------------------------------*/
/*    makeAnd ...                                                      */
/*---------------------------------------------------------------------*/
function makeAnd(astNode, debugName, lvl = 0, ctor = false) {
   const net = new LogicalNet(astNode, debugName, lvl, true);
   net.ctor = ctor;
   return net;
}

/*---------------------------------------------------------------------*/
/*    makeBottom ...                                                   */
/*---------------------------------------------------------------------*/
function makeBottom(astNode, debugName, lvl = 0, ctor = false) {
   const net = new BottomNet(astNode, debugName, 0, false);
   net.ctor = ctor;
   return net;
}

/*---------------------------------------------------------------------*/
/*    fromJSON ...                                                     */
/*---------------------------------------------------------------------*/
function fromJSON(preNets) {
   const nets = new Map();
   
   function jsonToNet(preNet) {
      let net;

      switch (preNet.type) {
	 case "REG":
	    net = new RegisterNet(null, preNet.$name, preNet.lvl);
	    break;

	 case "FALSE":
	    net = new LogicalNet(null, preNet.$name, preNet.lvl, false);
	    break;
	    
	 case "TRUE":
	    net = new LogicalNet(null, preNet.$name, preNet.lvl, true);
	    break;
	    
	 case "SIG":
	    net = new SignalNet(null, preNet.signame, preNet.signame, preNet.accessibility, preNet.lvl, preNet.neutral);
	    break;

	 case "AND":
	    net = new LogicalNet(null, preNet.$name, preNet.lvl, true);
	    break;
	    
	 case "OR":
	    net = new LogicalNet(null, preNet.$name, preNet.lvl, false);
	    break;
	    
	 default: {
	    throw new Error(`jsonToNet: net not implemented ${preNet.type}`);
	 }
      }

      net.id = preNet.id;
      preNet.net = net;
      nets.set(net.id, net);
   }

   // create the nets
   preNets.forEach(jsonToNet);

   // connect the nets
   preNets.forEach(pn => {
      const net = pn.net;
      pn.fanout.forEach(fan => {
	 const tgt = nets.get(fan.id);

	 if (!tgt) {
	    throw new Error(`Cannot find net: ${fan.id}`);
	 }
	 const ct = fan.dep ? FAN.DEP : (fan.polarity ? FAN.STD : FAN.NEG);
	 
	 net.connectTo(tgt, ct);
      });
   });

   return preNets.map(pn => pn.net);
}
