/*=====================================================================*/
/*    serrano/prgm/project/hiphop/hiphop/lib/sweep.js                  */
/*    -------------------------------------------------------------    */
/*    Author      :  Manuel Serrano                                    */
/*    Creation    :  Sun Sep 30 02:30:11 2018                          */
/*    Last change :  Wed Dec  9 09:12:57 2026 (serrano)                */
/*    Copyright   :  2018-26 Manuel Serrano                            */
/*    -------------------------------------------------------------    */
/*    HipHop Sweep optimization                                        */
/*=====================================================================*/
"use strict"
"use hopscript"

// Add the following rules:
//   0 -> reg
//   reg -> reg

/*---------------------------------------------------------------------*/
/*    es6 module                                                       */
/*---------------------------------------------------------------------*/
import { Process as process } from "./config.js"
import * as ast from "./ast.js";
import * as error from "./error.js";
import { LogicalNet, SignalNet, ActionNet, RegisterNet, EmitNet,
	 TestExpressionNet, WireNet, BottomNet,
         FAN, makeOr, makeAnd } from "./net.js";
import * as signal from "./signal.js";

export { sweep, setCounter };

/*---------------------------------------------------------------------*/
/*    sweepCnt ...                                                     */
/*---------------------------------------------------------------------*/
let sweepCnt = process.env.HIPHOP_SWEEP_CNT ? parseInt(process.env.HIPHOP_SWEEP_CNT) : Math.MAX_SAFE_INTEGER;
   
/*---------------------------------------------------------------------*/
/*    setCounter ...                                                   */
/*---------------------------------------------------------------------*/
function setCounter(v) {
   sweepCnt = v;
}

/*---------------------------------------------------------------------*/
/*    checkFan ...                                                     */
/*---------------------------------------------------------------------*/
function checkFan(u, p, fup) {
   const fpu = fup.antagonist;
   // debug
   if (fup.net !== p) { console.error("fup.net !== p"); process.exit(1) }
   if (fpu.net !== u) { console.error("fpu.net !== u"); process.exit(1) }
   if (fup.antagonist !== fpu) { console.error("fup.antagonist !== fpu"); process.exit(1) }
   if (fpu.antagonist !== fup) { console.error("fpu.antagonist !== fup"); process.exit(1) }
   if (fpu.polarity !== fup.polarity) { console.error("polarity mismatch"); process.exit(1) }
}

/*---------------------------------------------------------------------*/
/*    Debug                                                            */
/*---------------------------------------------------------------------*/
const DEBUG = process.env.HIPHOP_TRACE?.split(",")?.find?.(n => n === "sweep"); 

let K = 0;

/*---------------------------------------------------------------------*/
/*    consoleLog ...                                                   */
/*---------------------------------------------------------------------*/
function consoleLog(...args) {
   if (DEBUG) {
      console.error(...args);
   }
}

/*---------------------------------------------------------------------*/
/*    debugNet ...                                                     */
/*---------------------------------------------------------------------*/
function debugNet(u, msg) {
   if (DEBUG) {
      consoleLog(K++ + ":", msg, "[" + u.id + "]",
		 "in:", u.faninList.map(f => f.net.id).join(", "),
		 "out:", u.fanoutList.map(f => f.net.id).join(", "));
   }
}

/*---------------------------------------------------------------------*/
/*    deleteNet ...                                                    */
/*    -------------------------------------------------------------    */
/*    Delete a net from the machine net array.                         */
/*---------------------------------------------------------------------*/
function deleteNet(machine, net, reason) {
   sweepCnt--;
   
   net.sweeped = true;
   if (machine.verbose >= 0 || DEBUG) {
      consoleLog(K++ + ":", "deleteNet", "[" + net.id + "]", reason);
   }
}

/*---------------------------------------------------------------------*/
/*    disconnectNetFanins ...                                          */
/*---------------------------------------------------------------------*/
function disconnectNetFanins(s) {
   s.faninList.forEach(fsu => {
      const u = fsu.net;
      const fus = fsu.antagonist;
      u.fanoutList = u.fanoutList.filter(f => f !== fus);
   });
   s.faninList = [];
}

/*---------------------------------------------------------------------*/
/*    disconnectNetFanouts ...                                         */
/*---------------------------------------------------------------------*/
function disconnectNetFanouts(s) {
   s.fanoutList.forEach(fsu => {
      const u = fsu.net;
      const fus = fsu.antagonist;
      u.faninList = u.faninList.filter(f => f !== fus);
   });
   s.fanoutList = [];
}

/*---------------------------------------------------------------------*/
/*    disconnectNetFanin ...                                           */
/*---------------------------------------------------------------------*/
function disconnectNetFanin(s, fus) {
   const fsu = fus.antagonist;
   const u = fsu.net;
   
   s.faninList = s.faninList.filter(f => {
      if (f === fsu) {
	 u.fanoutList = u.fanoutList.filter(f => f !== fus);
	 return false;
      } else {
	 return true;
      }
   });
}

/*---------------------------------------------------------------------*/
/*    isLogicalAnd ...                                                 */
/*---------------------------------------------------------------------*/
function isLogicalAnd(net) {
   return (net instanceof LogicalNet) && net.neutral === true
}

/*---------------------------------------------------------------------*/
/*    isLogicalOr ...                                                  */
/*---------------------------------------------------------------------*/
function isLogicalOr(net) {
   return (net instanceof LogicalNet) && net.neutral === false;
}

/*---------------------------------------------------------------------*/
/*    isConst0 ...                                                     */
/*---------------------------------------------------------------------*/
function isConst0(net) {
   return isLogicalOr(net) && net.faninList.length === 0;
}

/*---------------------------------------------------------------------*/
/*    isConst1 ...                                                     */
/*---------------------------------------------------------------------*/
function isConst1(net) {
   return isLogicalAnd(net) && net.faninList.length === 0;
}

/*---------------------------------------------------------------------*/
/*    isLogicalSig ...                                                 */
/*---------------------------------------------------------------------*/
function isLogicalSig(net) {
   return (net instanceof SignalNet) || (net instanceof EmitNet);
}

/*---------------------------------------------------------------------*/
/*    isOrToOr ...                                                     */
/*    -------------------------------------------------------------    */
/*    True iff NET is an or-gate connected to other or-gates.          */
/*---------------------------------------------------------------------*/
function isOrToOr(net) {
   return isLogicalOr(net)
      && net.faninList.length > 0
      && Object.getPrototypeOf(net) === LogicalNet.prototype
      && net.faninList.every(fus => !fus.antagonist.dependency)
      && net.fanoutList.every(fus => fus.polarity && !fus.dependency && isLogicalOr(fus.net));
}

/*---------------------------------------------------------------------*/
/*    isAndToAnd ...                                                   */
/*    -------------------------------------------------------------    */
/*    True iff NET is an and-gate connected to other and-gates.        */
/*---------------------------------------------------------------------*/
function isAndToAnd(net) {
   return isLogicalAnd(net)
      && net.faninList.length > 0
      && Object.getPrototypeOf(net) === LogicalNet.prototype
      && net.faninList.every(fus => !fus.antagonist.dependency)
      && net.fanoutList.every(fus => fus.polarity && !fus.dependency && isLogicalAnd(fus.net));
}

/*---------------------------------------------------------------------*/
/*    isCnstToAnd ...                                                  */
/*    -------------------------------------------------------------    */
/*    True iff NET is an and-gate connected to other and-gates.        */
/*---------------------------------------------------------------------*/
function isCnstToAnd(net) {
   return isLogicalAnd(net)
      && net.faninList.length === 0
      && Object.getPrototypeOf(net) === LogicalNet.prototype
      && net.fanoutList.every(fus => fus.polarity && !fus.dependency && isLogicalAnd(fus.net));
}

/*---------------------------------------------------------------------*/
/*    isTautology ...                                                  */
/*    -------------------------------------------------------------    */
/*    True iff a same net is connected twice to NET with two           */
/*    different polarities.                                            */
/*---------------------------------------------------------------------*/
function isTautology(net) {
   const faninList = net.faninList;
   for (let i = 0; i < faninList.length - 1; i++) {
      const f = faninList[i];
      const n = f.net;

      if (!f.dependency) {
	 for (let j = i + 1; j < faninList.length; j++) {
	    if (faninList[j].net === n && !faninList[j].dependency) {
	       if (faninList[j].polarity !== f.polarity) {
		  return true;
	       }
	    }
	 }
      }
   }
   return false;
}

/*---------------------------------------------------------------------*/
/*    isConnected ...                                                  */
/*---------------------------------------------------------------------*/
function isConnected(from, to, polarity) {
   return from.fanoutList.find(fus => fus.net === to && fus.polarity === polarity && !fus.dependency && !fus.dependency );
}

/*---------------------------------------------------------------------*/
/*    isDependent ...                                                  */
/*---------------------------------------------------------------------*/
function isDependent(from, to) {
   return from.fanoutList.find(fus => fus.net === to && fus.dependency);
}

/*---------------------------------------------------------------------*/
/*    simplifyPureExpressionNets                                       */
/*    -------------------------------------------------------------    */
/*    This removes TestExpressionNet that test pure signal presences.  */
/*---------------------------------------------------------------------*/
function simplifyPureExpressionNets(machine) {

   function signalPureEquation(fun) {
      const s = fun.toString()
	 .replace(/function \(\) {/, "")
	 .replace(/return \(\(\(\) => {/, "")
	 .replace(/}\)\(\)\);/, "")
	 .replace(/}/, "")
	 .trim();
      const e = s.match(/const ([a-zA-Z_$][a-zA-Z0-9_$]*)=this[.]\1;[ ]*return \1[.](now|pre);/);

      if (e) {
	 return e[1];
      } else {
	 return false;
      }
   }

   function simplyPureExpressionNet(n) {
      if (n instanceof TestExpressionNet
	 && n.func
	 && n.accessor_list.length === 1
	 && n.faninList.filter(f => f.dependency).length === 1) {
	 const sig = signalPureEquation(n.func);

	 if (sig === n.accessor_list[0].signame) {
	    let m = new LogicalNet(n.astNode, "testexpr_as_and", n.lvl, n.neutral);

	    m.sweepable = true;
	    m.fanoutList = n.fanoutList;
	    m.faninList = n.faninList;
	    m.id = n.id;
	    
	    m.fanoutList.forEach(f => f.antagonist.net = m);
	    m.faninList.forEach(f => {
	       f.antagonist.net = m
	       f.dependency = false;
	       f.antagonist.dependency = false;
	    });

	    n.astNode.net_list.filter(x => x !== n).push(m);
	    
	    return m;
	 }
      }
      return n;
   }

   machine.nets = machine.nets.map(simplyPureExpressionNet);
}

/*---------------------------------------------------------------------*/
/*    unreachableNets ...                                              */
/*---------------------------------------------------------------------*/
function unreachableNets(machine) {
   
   // mark reachable nets
   function mark(n) {
      if (n.isInKnownList) {
	 return n;
      } else {
	 n.isInKnownList = true;
	 // use for instead of foreach as it seems to use significantly
	 // less stack space (3 dec 2025).
	 for (let i = n.fanoutList.length - 1; i >= 0; i--) {
	    mark(n.fanoutList[i].net);
	 }
      }
   }

   // unmark all nets
   machine.nets.forEach(n => {
      n.isInKnownList = false;
   });

   // mark from the roots
   machine.nets.forEach(n => {
      if (n instanceof RegisterNet) {
	 mark(n);
      } else if (n instanceof ActionNet) {
	 if (n.faninList.length === 0 && n.dependencyCount === 0) {
	    mark(n);
	 }
      } else if (n instanceof BottomNet) {
         mark(n);
      } else if (n instanceof LogicalNet) {
	 if (((n.accessibility & ast.IN) !== 0) && n.signal?.emitted[n.lvl]) {
	    mark(n);
	 } else if (n.faninList.length === 0) {
	    mark(n);
	 }
      }
   });

   // remove unreachable nets
   machine.nets = machine.nets.filter(n => {
      if (n.isInKnownList || n instanceof BottomNet) {
         return true;
      } else {
         deleteNet(machine, n, "unreachable");
         return false;
      }
   });
}

/*---------------------------------------------------------------------*/
/*    exor ...                                                         */
/*    -------------------------------------------------------------    */
/*    electronic xor:                                                  */
/*      0 exor 0 => 0                                                  */
/*      1 exor 0 => 1                                                  */
/*      0 exor 1 => 1                                                  */
/*      1 exor 1 => 0                                                  */
/*---------------------------------------------------------------------*/
function exor(p, q) {
   return !(p === q);
}

/*---------------------------------------------------------------------*/
/*    sweepNets ...                                                    */
/*    -------------------------------------------------------------    */
/*    Apply two transformations:                                       */
/*    1) Remove logical nets with no fanin                             */
/*       For that, propagate the neutral value to all the fanouts      */
/*    2) Remove logical nets with single fanin                         */
/*       p --> u  +--> s                                               */
/*                +--> s'                                              */
/*                +--> s''                                             */
/*       Let's name "fxy" a (directed) fan that connects x to y.       */
/*       To remove nets u that have a single fanin by applying the     */
/*       rules:                                                        */
/*         - Let u a net with a single fanin fup, from a net p;        */
/*         - Let s a net in u's fanout; let fsu the s's fanin          */
/*           that connects it to u.                                    */
/*         => Redirect P to S with the polarity:                       */
/*              !(Fup.polarity exor Fsu.polarity)                      */
/*---------------------------------------------------------------------*/
function sweepNets(machine, fullSweep) {
   
   function noFanoutNet(u) {
      if (sweepCnt <= 0) return;
      
      if (isLogicalSig(u) && (u.accessibility & ast.OUT) !== 0) {
	 // global OUT signal, don't remove
	 return;
      }

      if (u.faninList.length === 0) {
	 // orphan net
	 deleteNet(machine, u, "noFanout");
	 res = true;
	 return;
      }
      if (!(u instanceof ActionNet)) {
	 disconnectNetFanins(u);
	 deleteNet(machine, u, "noFanout");
	 res = true;
	 return ;
      }
   }

   function noFaninNet(u) {
      if (sweepCnt <= 0) return;
      
      if (isLogicalSig(u) && (u.accessibility & ast.IN) !== 0) {
	 // global IN signal, don't do anything
	 return;
      }

      //console.error("NO FANIN", u.id);
      u.fanoutList.forEach(fus => {
	 const s = fus.net;

	 if (fus.dependency) {
            //console.error("  dep ", fus.net.id);
	    return;
	 } else if (s.faninList.length === 0) {
	    // this happens when u is connected twice to s and the previous
	    // connection has fully resolved s
	 } else if (isLogicalAnd(s)) {
	    checkFan(u, s, fus);

	    if ((!u.neutral && fus.polarity) || (u.neutral && !fus.polarity)) {
	       // transform the target and-gate into an or-gate with no fanin
	       // i.e., the constant false
	       debugNet(s, "disconnectNetFanins (false)");
	       disconnectNetFanins(s);
	       s.neutral = false;
	       res = true;

	    } else if ((!u.neutral && !fus.polarity) || (u.neutral && fus.polarity)) {
	       // simply disconnect the two nets
	       debugNet(s, "disconnectNetFanin (noFanin)", fus.net.id);
               disconnectNetFanin(s, fus);
	       res = true;
	    }
	 } else if (isLogicalOr(s)) {
	    const fsu = fus.antagonist;
	    checkFan(u, s, fus);

	    if ((!u.neutral && !fsu.polarity) || (u.neutral && fsu.polarity)) {
	       // transform the target and gate into an and-gate with no fanin
	       // i.e., the constant true
	       disconnectNetFanins(s);
	       s.neutral = true;
	       res = true;
               debugNet(s, "diconnectNetFanins (true)");
	    } else if ((!u.neutral && fsu.polarity) || (u.neutral && !fsu.polarity)) {
	       // simply disconnect the two nets
	       disconnectNetFanin(s, fus);
	       res = true;
	       debugNet(s, "disconnectNetFanin (noFanin)", fus.net.id);
	    }
	 }
      });
   }
   
   function oneFaninNet(u) {
      if (((u instanceof ActionNet) || (u instanceof SignalNet))
	 && (!isConst0(u.faninList[0].net)
	    || u.faninList[0].antagonist.dependency
	    || !u.faninList[0].antagonist.polarity)) {
	 return;
      } else if (u.faninList[0].dependency || u.fanoutList.find(f => f.dependency)) {
	 return;
      } else {
         if (sweepCnt <= 0) return;
         
	 const fanoutList = u.fanoutList;
	 const fup = u.faninList[0];
	 const fpu = fup.antagonist;
	 const p = fup.net;

	 checkFan(u, p, fup);

	 // remove the fan from p to u
	 disconnectNetFanins(u);
	 disconnectNetFanouts(u);

	 // connect p directly to s
	 fanoutList.forEach(fus => {
	    const s = fus.net;
	    const polarity = !exor(fpu.polarity, fus.polarity);

	    if (!isConnected(p, s, polarity)) {
	       p.connectTo(s, polarity ? FAN.STD : FAN.NEG);
	    }
	 });

	 // remove u from the machine and mark that the net list has changed
	 deleteNet(machine, u, "oneFanin");
	 res = true;
      }
   }

   function gateToGate(u) {
      if (sweepCnt <= 0) return;
      
      const fpuList = u.faninList;
      const fusList = u.fanoutList;

      disconnectNetFanins(u);
      disconnectNetFanouts(u);

      if (fpuList.length > 0) {
	 fpuList.forEach(fpu => {
	    const p = fpu.net;
	    fusList.forEach(fus => {
	       const s = fus.net;
	       const polarity = !exor(fpu.polarity, fus.polarity);
	       
	       if (!isConnected(p, s, polarity)) {
		  p.connectTo(s, polarity ? FAN.STD : FAN.NEG);
	       }
	    });
	 });
      }

      deleteNet(machine, u, `gateToGate [${fpuList.map(f => f.net.id).join(", ")}]->[${fusList.map(f => f.net.id).join(", ")}]`)

      res = true;
   }

   function cnstToAnd(u) {
      if (sweepCnt <= 0) return;
      
      const fusList = u.fanoutList;
      deleteNet(machine, u, `cnstToAnd ${u.id}+[${fusList.map(f => f.net.id).join(", ")}]`)
      disconnectNetFanouts(u);
   }
   
   function tautology(u) {
      if (sweepCnt <= 0) return;
      const fusList = u.fanoutList;

      disconnectNetFanins(u);

      consoleLog(K++ + ":", "tautology", "[" + u.id + "] ->", isLogicalOr(u));
      u.neutral = isLogicalOr(u);
      res = true;
   }

   function duplicatedDep(u) {
      const depList = u.fanoutList.filter(f => f.dependency);

      depList.forEach(f => {
         const g = depList.findLast(g => g.dependency && f.net === g.net);

         if (g !== f) {
            u.fanoutList = u.fanoutList.filter(h => h !== g);
            f.net.faninList = f.net.faninList.filter(h => h !== g.antagonist);
         }
      });
   }
   
   let res = false;

   machine.nets.forEach(u => {
      if (sweepCnt <= 0) return;
      
      if (!u.sweepable) return;
      if (u.fanoutList.find(fus => fus.net === u)) return;
      if (!u.sweeped && u.faninList.length === 1 && !u.faninList[0].dependency) oneFaninNet(u);
      if (!u.sweeped && u.fanoutList.length > 1) duplicatedDep(u);
      if (!u.sweeped && u.fanoutList.length === 0) noFanoutNet(u);
      if (!u.sweeped && u.faninList.length === 0) noFaninNet(u);

      if (!fullSweep) return;
      if (!u.sweeped && isOrToOr(u)) gateToGate(u);
      if (!u.sweeped && isAndToAnd(u)) gateToGate(u);
      if (!u.sweeped && isCnstToAnd(u)) cnstToAnd(u);

      // MS 17 nov 2026 bug in commit c129ebd
      // the following is wrong is the circuit is non-causal
      // if (!u.sweeped && !machine.cyclic && isTautology(u)) tautology(u);
   });

   // remove all the deleted nets from the list
   if (res) {
      machine.nets = machine.nets.filter(u => !u.sweeped);
   }

   return res;
}

/*---------------------------------------------------------------------*/
/*    unwire ...                                                       */
/*    -------------------------------------------------------------    */
/*    Remove all the wire nets by directly reconnecting the fanins     */
/*    to the fanouts.                                                  */
/*    -------------------------------------------------------------    */
/*    The wire nets are a temporary construct used by the compiler     */
/*    to make its code more readable.                                  */
/*---------------------------------------------------------------------*/
function unwire(machine) {
   machine.nets.forEach(u => {
      if (u instanceof WireNet && u.sweepable && (K < machine.sweep || machine.sweep < 0)) {
	 const faninList = u.faninList;
	 const fanoutList = u.fanoutList;
	 
	 disconnectNetFanins(u);
	 disconnectNetFanouts(u);

	 fanoutList.forEach(fus => {
	    const s = fus.net;

	    if (faninList.length === 0) {
	       const const0 = makeOr(u.astNode, u.debugName);
	       const0.connectTo(s, fus.polarity ? FAN.STD : FAN.NEG);
	    } else {
	       faninList.forEach(fpu => {
		  const p = fpu.net;
		  const polarity = !exor(fpu.polarity, fus.polarity);

		  if (!isConnected(p, s, polarity)) {
		     p.connectTo(s, polarity ? FAN.STD : FAN.NEG);
		  }
	       });
	    }
	 });
	 
	 deleteNet(machine, u, "unwire");
      }
   });

   machine.nets = machine.nets.filter(n => !n.sweeped);
   
   return machine;
}

/*---------------------------------------------------------------------*/
/*    sweepConstants ...                                               */
/*---------------------------------------------------------------------*/
function sweepConstants(machine) {
   // remove constant for better circuits display
   machine.nets.forEach(u => {
      if (sweepCnt <= 0) return;
      if (!u.sweepable) return;
      if (!u.sweeped && u.faninList.length === 0) {

         if (!u.neutral) {
            // u.neutral negative
	    u.fanoutList.forEach(fus => {
	       const s = fus.net;
               if (isLogicalAnd(s)) {
	          if (fus.polarity) {
		     consoleLog("   ->", s.id, "->", false);
		     disconnectNetFanins(s);
		     s.neutral = false;
	          } else {
		     // simply disconnect the two nets
		     consoleLog("   ->", s.id, "disconnect (const)", s.constructor.name);
		     disconnectNetFanin(s, fus);
	          }
	       } else if (isLogicalOr(s)) {
	          const fsu = fus.antagonist;

	          if (!fsu.polarity) {
		     consoleLog("   ->", s.id, "->", true);
		     disconnectNetFanins(s);
		     s.neutral = true;
	          } else {
		     // simply disconnect the two nets
		     consoleLog("   ->", s.id, "disconnect (const)", s.constructor.name);
		     disconnectNetFanin(s, fus);
	          }
	       }
	    });
         } else {
            // u.neutral positive
	    u.fanoutList.forEach(fus => {
	       const s = fus.net;
               if (isLogicalAnd(s)) {
	          if (!fus.polarity) {
		     consoleLog("   ->", s.id, "->", false);
		     disconnectNetFanins(s);
		     s.neutral = false;
	          } else {
		     // simply disconnect the two nets
		     consoleLog("   ->", s.id, "disconnect (const)", s.constructor.name);
		     disconnectNetFanin(s, fus);
	          }
	       } else if (isLogicalOr(s)) {
	          const fsu = fus.antagonist;

	          if (fsu.polarity) {
		     consoleLog("   ->", s.id, "->", true);
		     disconnectNetFanins(s);
		     s.neutral = true;
	          } else {
		     // simply disconnect the two nets
		     consoleLog("   ->", s.id, "disconnect (const)", s.constructor.name);
		     disconnectNetFanin(s, fus);
	          }
	       }
	    });
         }

	 if (u.fanoutList.length === 0) {
            deleteNet(machine, u, "constant");
	 }
      } else if (u instanceof BottomNet) {
         u.fanoutList.forEach(fus => {
	    const s = fus.net;

            if (!s.maybeBottom) return;
	 })
      }
   });

   machine.nets = machine.nets.filter(n => !n.sweeped);
}

/*---------------------------------------------------------------------*/
/*    sweepWires ...                                                   */
/*---------------------------------------------------------------------*/
function sweepWires(machine) {
   const w = [];
   machine.nets.forEach(u => {
      if (u instanceof WireNet && u.sweepable) {
	 w.push(u.id + ":" + u.debugName);
      }
      u.fanoutList.forEach(f => {
	 if (f.net instanceof WireNet && f.net.sweepable) {
	    w.push("->" + f.net.id + ":" + f.net.debugName);
	 }
      });
   });

   if (w.length > 0) {
      throw new Error(`sweep left wires [${w.join(", ")}]`);
   }
}

/*---------------------------------------------------------------------*/
/*    sweep ...                                                        */
/*---------------------------------------------------------------------*/
function sweep(machine) {
   const l = machine.nets.length;
   const sweepstart = Date.now();
   K = 0;

   if (machine.dumpNets) {
      machine.dumpNets(machine, false, ".nets-.json");
   }

   machine.status.sweep.nets = l;

   unwire(machine);
   
   machine.status.sweep.wire = l - machine.nets.length;

   if (machine.sweep !== 0) {

      simplifyPureExpressionNets(machine);
      
      // run a first shallow sweep to remove constants
      sweepNets(machine, false);

      // run deep sweep to optimize to the max
      while (sweepNets(machine, true)) {
	 ;
      }

      machine.status.sweep.sweeped = machine.nets.length;
      
      if (machine.verbose && machine.verbose > 0) {
	 const nl = machine.nets.length;
	 machine.status.sweep.reduction = `${Math.round(100 * (1 - (nl /l)))}%`;
      }

      // debug
      if (machine.sweep < 0) {
	 // remove wires
	 sweepWires(machine);

	 if (machine.sweep < -1) {
	    // remove constants (for improved circuit display)
	    sweepConstants(machine);
	 }
      }
   }
   
   if (machine.unreachable) {
      unreachableNets(machine);
   }

   if (machine.dumpNets) {
      machine.nets.forEach(n => n.isInKnownList = false);
      machine.dumpNets(machine, true, ".nets+.json");
   }

   machine.status.sweep.time = Date.now() - sweepstart;
   return machine;
}
