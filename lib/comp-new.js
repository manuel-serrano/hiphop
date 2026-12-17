/*=====================================================================*/
/*    serrano/prgm/project/hiphop/hiphop/lib/comp-new.js               */
/*    -------------------------------------------------------------    */
/*    Author      :  Colin Vidal, Manuel Serrano                       */
/*    Creation    :  Mon Jul 16 18:06:28 2018                          */
/*    Last change :  Thu Dec 17 09:38:48 2026 (serrano)                */
/*    Copyright   :  2018-26 Inria                                     */
/*    -------------------------------------------------------------    */
/*    HipHop compiler                                                  */
/*    -------------------------------------------------------------    */
/*    The compilation of HipHop programs implements the translations   */
/*    of Chapter 11 & 12 of Berry's book:                              */
/*      The Constructive Semantics of Pure Esterel, Draft Version 3    */
/*      Dec 2022                                                       */
/*=====================================================================*/
"use strict";
"use hopscript";

/*---------------------------------------------------------------------*/
/*    es6 module                                                       */
/*---------------------------------------------------------------------*/
import { Process as process } from "./config.js";
import * as ast from "./ast.js";
import * as error from "./error.js";
import * as net from "./net.js";
import * as signal from "./signal.js";
import * as ccutils from "./comp-utils.js";
import * as sweep from "./sweep.js";
import * as causality from "./causality.js";
import { loopSafe } from "./loopsafe.js";
import * as config from "../lib/config.js";
import { assert, assertCircuitInterfaceConnections, assertCircuitInterface,
	 debugTrace, debugTraceCircuit, debugSynchronizer } from "./comp-common.js";
import { Circuit,
	 makeCircuitInterface,
	 connectTo, connectToList, connectToWire, connMode, unOptAxs,
	 bindSigAccessorList,
	 getSignalObject, signalGate,
	 makeExpressionNet, makeCounterNet } from "./comp-common.js";

/*---------------------------------------------------------------------*/
/*    makeSynchronizer ...                                             */
/*    -------------------------------------------------------------    */
/*    Fig 11.1, page 122                                               */
/*---------------------------------------------------------------------*/
function makeSynchronizer(astNode, cLength, rLevel) {
   const kLength = astNode.trapDepth + 2;
   
   // create a sync dummy node for debugging purposes
   const syncNode = new ast.Sync("Sync", rLevel, astNode);
   
   // "union" is a matrix (2d array) which is indexed by return code
   // and then by incarnation level
   const unions = Array.from({length: kLength}, (_, k) =>
      Array.from({length: rLevel + 1}, (_, i) =>
	 net.makeOr(syncNode, `UNION[${k}]`, i)));

   // "mins" is a cube (3D array) which is indexed by children,
   // by return code, and then by incarnation level
   const mins = Array.from({length: cLength}, (_, n) =>
      Array.from({length: kLength}, (_, k) =>
	 Array.from({length: rLevel + 1}, (_, i) =>
	    net.makeOr(syncNode, `${['L', 'R'][n] || n}MIN[${k}]`, i))));

   // build K output doors and connect unions to them
   const kMatrix = Array.from({length: kLength}, (_, k) =>
      Array.from({length: rLevel + 1}, (_, i) => 
	 net.makeAnd(syncNode, `K[${k}]`, i)));

   for (let k = 0; k < kLength; k++) {
      connectToList(unions[k], kMatrix[k], connMode.K);
      for (let n = 0; n < cLength; n++) {
	 connectToList(mins[n][k], kMatrix[k], connMode.K);
      }
      
      // MS FIX 17dec2026 (commit <= 99f6e6d)
      // The following connections seem to come from nowhere and have no
      // justification.
      // 
      // if (k < kLength - 1) {
      //    connectToList(kMatrix[k+1], kMatrix[k], connMode.CONNECT, net.FAN.NEG);
      // }
   }

   return { mins, unions, kMatrix };
}

/*---------------------------------------------------------------------*/
/*    makeForkCircuit ...                                              */
/*    -------------------------------------------------------------    */
/*    Fig 11.10, page 122, rules page 152                              */
/*---------------------------------------------------------------------*/
function makeForkCircuit(env, astNode, childCircuits) {
   // circuits common interface
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);
   const kLength = kMatrix.length;
   const lc = childCircuits[0].astNode.depth;

   let orKillList = [];

   // debug
   if (debugSynchronizer) {
      kMatrix.forEach(ns => ns[0].setDebugTrace());
   }
   
   // c.GO <- GO
   childCircuits.forEach(c => connectToList(goList, c.goList, connMode.RNCAGO));

   // c.RES <- RES
   childCircuits.forEach(c => connectTo(res, c.res));

   // c.SUSP <- SUSP
   childCircuits.forEach(c => connectTo(susp, c.susp));

   // c.KILL <- KILL
   childCircuits.forEach(c => connectToList(killList, c.killList, connMode.RNCAKILL));
   
   // SEL <- V c.SEL
   const or_sel = net.makeOr(astNode, "SEL", l);
   childCircuits.forEach(c => connectTo(c.sel, or_sel));
   connectTo(or_sel, sel);

   // build and connect the synchronizer
   const sync = makeSynchronizer(astNode, childCircuits.length, lc);
   
   // Union K of children
   childCircuits.forEach(c => {
      for (let k = 0; k < kLength; k++) {
	 connectToList(c.kMatrix[k], sync.unions[k], connMode.CONNECT);
      }
   });
   
   // Min of children
   childCircuits.forEach((c, n, _) => {
      const cmin = sync.mins[n];
      const forceOldSynchronizer = astNode.machine.synchronizer === "old";

      // MS 12 march 2026 c.astNode.depth === 0 is equivalent to
      // !astNode.machine.reincarnation
      // if (c.astNode.depth === 0) {
      if (!astNode.machine.reincarnation) {
	 // DO NOT CONNECT OR-NOT gate from LEM = !(GO ^ c.SEL) as
	 // shown in Fig 11.10 of the book. 
	 // The schema of the book is wrong, it handles incorrectly
	 // programs such as:
	 // loop {
	 //    fork {
	 //       yield;
	 //    } par {
	 //       ;
	 //    }
	 //  }
	 //
	 // See the test test/loop-par.hh.js
	 // Instead, use a variant suggested by Gerard:
	 //    LEM = RES ^ SEL ^ !c.SEL
	 const xem = net.makeAnd(astNode, "xem[" + n + "]", l);
	 
	 connectTo(sel, xem);
         // MS 16nov2026, as suggested by Lionel Rieg, there is no need
         // to connect res to lem and rem.
         //connectTo(res, xem);
	 connectTo(c.sel, xem, net.FAN.NEG);
	 
	 connectTo(xem, cmin[0][l], net.FAN.STD);
      } else {
	 //    LEM = !c.SEL
	 connectTo(c.sel, cmin[0][lc], net.FAN.NEG);
      }
      
      // connect all incarnations of K0 of child
      connectToList(c.kMatrix[0], cmin[0], connMode.CONNECT);

      // connect all incarnations of child min Kn-1 to child min Kn
      for (let k = 0; k < kLength - 1; k++) {
	 for (let i = 0; i <= lc; i++) {
	    connectTo(cmin[k][i], cmin[k + 1][i]);
	    if ((c.kMatrix.length > k+1) && c.kMatrix[k+1].length > i) {
	       connectTo(c.kMatrix[k+1][i], cmin[k+1][i]);
	    }
	 }
      }
   });
   
   // connect the synchronizer to the cicruit kMatrix
   sync.kMatrix.forEach((m, k, _) =>
      connectToList(m, kMatrix[k], connMode.RNCAKMATRIX));

   return assertCircuitInterfaceConnections(
      new Circuit(astNode,
		  // --
		  goList,    // GO
		  res,       // RES
		  susp,      // SUSP
		  killList,  // KILL
		  // --
		  sel,       // SEL
		  kMatrix)); // K
}

/*---------------------------------------------------------------------*/
/*    makeTrapCircuit ...                                              */
/*    -------------------------------------------------------------    */
/*    Fig 11.12, page 124, rules page 153                              */
/*---------------------------------------------------------------------*/
function makeTrapCircuit(env, astNode, childCircuit) {
   // circuits common interface
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);

   // debug
   if (childCircuit.kMatrix.length <= 2) {
      throw new TypeError("makeTrapCircuit: illegal child circuit K length " +
	 childCircuit.kMatrix.length);
   }
   
   // c.GO <- GO
   //connectToList(goList, childCircuit.goList, connMode.GO);
   connectToList(goList, childCircuit.goList, connMode.RNCAGO);

   // c.RES <- RES
   connectTo(res, childCircuit.res);

   // c.SUSP <- SUSP
   connectTo(susp, childCircuit.susp);

   // c.KILL <- KILL v c.K2
   // MS22feb2025, I think this rule is wrong, it should be c.KILL <- KILL
   // Otherwise, the following program would execute only at the first
   // instant:
   //   LOOP { T1: { yield; break T1; } }
   if (!astNode.machine.reincarnationTrap) {
      const nkill = Array.from({length: l + 1}, (_, i) =>
         net.makeOr(astNode, "NKILL", i));

      connectToList(killList, nkill, connMode.CONNECT);
      connectToList(childCircuit.kMatrix[2], nkill, connMode.CONNECT);
      connectToList(nkill, childCircuit.killList, connMode.GO);
   } else {
      const nkill = Array.from({length: l + 2}, (_, i) =>
         net.makeOr(astNode, "NKILL", i));

      connectToList(killList, nkill, connMode.RNCAKILL);
      connectToList(childCircuit.kMatrix[2], nkill, connMode.CONNECT);
      connectToList(nkill, childCircuit.killList, connMode.GO);
   }

   // SEL <- c.SEL
   connectTo(childCircuit.sel, sel);

   // K0 <- c.K0 V c.K2
   const k0_or_k2 = Array.from({length: l + 1}, (_, i) =>
      net.makeOr(astNode, `K[0]`, i));

   const kmode = childCircuit.astNode.depth >= 1
      ? connMode.RNCAKMATRIX : connMode.CONNECT;
   
   connectToList(childCircuit.kMatrix[0], k0_or_k2, kmode);
   connectToList(childCircuit.kMatrix[2], k0_or_k2, kmode);

   connectToList(k0_or_k2, kMatrix[0], kmode);
   
   // K1 < c.K1
   connectToList(childCircuit.kMatrix[1], kMatrix[1], kmode);
   
   // Ki < c.Ki-1
   for (let k = 2; k < astNode.trapDepth + 2; k++) {
      connectToList(childCircuit.kMatrix[k + 1], kMatrix[k], kmode);
   }

   return assertCircuitInterfaceConnections(
      new Circuit(astNode,
		  // --
		  goList,     // GO
		  res,        // RES
		  susp,       // SUSP
		  killList,   // KILL
		  // --
		  sel,        // SEL
		  kMatrix));  // K
}

/*---------------------------------------------------------------------*/
/*    makeExitCircuit ...                                              */
/*    -------------------------------------------------------------    */
/*    Fig 11.2, page 115                                               */
/*---------------------------------------------------------------------*/
function makeExitCircuit(env, astNode) {
   // circuits common interface
   const retcode = astNode.returnCode;
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);
   const const0 = net.makeOr(astNode, "const0", 0);

   for (let k = 0; k < kMatrix.length; k++) {
      if (k === retcode) {
	 connectToList(goList, kMatrix[retcode], connMode.GO);
      } else {
	 for (let i = 0; i <= l; i++) {
	    connectTo(const0, kMatrix[k][i]);
	 }
      }
   }
   connectTo(net.makeOr(astNode, "const.0", 0), sel);
   
   return new Circuit(astNode,
		      // --
		      goList,    // GO
		      res,       // RES
		      susp,      // SUSP
		      killList,  // KILL
		      // --
		      sel,       // SEL
		      kMatrix);  // K
}

/*---------------------------------------------------------------------*/
/*    makeSequenceCircuit ...                                          */
/*    -------------------------------------------------------------    */
/*    Fig. 11.8, page 120 and rules page 150                           */
/*---------------------------------------------------------------------*/
function makeSequenceCircuit(env, astNode, childCircuits) {
   // circuits common interface
   const kmaxlen =
      Math.max.apply(undefined, childCircuits.map(c => c.kMatrix.length));
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);
   const len = childCircuits.length;

   // debug assertion
   if (assert) childCircuits.forEach(assertCircuitInterface);

   // c[0].GO <- GO
   connectToList(goList, childCircuits[0].goList, connMode.GO);
   
   // direct children connections
   childCircuits.forEach(c => {
      // c.RES <- RES
      connectTo(res, c.res);
      // c.SUSP <- SUSP
      connectTo(susp, c.susp);
      // c.KILL <- KILL
      connectToList(killList, c.killList, connMode.GO);
   });

   // SEL <- V c.SEL
   const orSel = net.makeOr(astNode, "SEL", l);
   connectTo(orSel, sel);
   childCircuits.forEach(c => connectTo(c.sel, orSel));

   // connect each KO incarnation of child[N] to each GO
   // incarnation of child[N + 1]
   for (let i = 0; i < len - 1; i++) {
      const cur = childCircuits[i];
      const next = childCircuits[i + 1];
      connectToList(cur.kMatrix[0], next.goList, connMode.K);
   }
   
   // get K0 of last child
   connectToList(childCircuits[len - 1].kMatrix[0], kMatrix[0], connMode.K);

   // kn, n > 0 connections
   for (let k = 1; k < kMatrix.length; k++) {
      const kk_list = Array.from({length: l + 1}, (_, i) =>
	 net.makeOr(astNode, `K${k}`, i));

      childCircuits.forEach(c => {
	 if (c.kMatrix.length > k) {
	    connectToList(c.kMatrix[k], kk_list, connMode.K);
	 }
      });

      connectToList(kk_list, kMatrix[k], connMode.K);
   }
			    
   return assertCircuitInterfaceConnections(
      new Circuit(astNode,
		  // --
		  goList,     // GO
		  res,        // RES
		  susp,       // SUSP
		  killList,   // KILL
		  // --
		  sel,        // SEL
		  kMatrix));  // K
}
 
/*---------------------------------------------------------------------*/
/*    makePauseCircuit ...                                             */
/*    -------------------------------------------------------------    */
/*    Fig 11.3, page 115 and Rules page 149                            */
/*---------------------------------------------------------------------*/
function makePauseCircuit(env, astNode) {
   // circuits common interface
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);

   const or = net.makeOr(astNode, "REG", l)
   const reglhs = net.makeAnd(astNode, "REG.lhs", l);
   const regrhs = net.makeOr(astNode, "REG.rhs", l);
   const reg = new net.RegisterNet(astNode, "reg", l);

   // debug
   if (debugTrace || debugTraceCircuit.indexOf(astNode.ctor) >= 0) {
      reg.setDebugTrace();
   }
   
   // reglhs = (SUS ^ REG ^ !KILL[l])
   connectTo(susp, reglhs);
   connectTo(reg, reglhs);
   connectTo(killList[l], reglhs, net.FAN.NEG);

   // regrhs = V (GO[i] ^ !KILL[i])
   for (let i = 0; i <= l; i++) {
      // GO[i] ^ !KILL[i]
      const and = net.makeAnd(astNode, `REG.rsh[${i}]`, i);
      connectTo(goList[i], and);
      connectTo(killList[i], and, net.FAN.NEG);
      connectTo(and, regrhs);
   }

   // REG := reglhs v regrhs
   connectTo(reglhs, or);
   connectTo(regrhs, or);
   connectTo(or, reg);

   // SEL <= REG
   connectTo(reg, sel);

   // K[1, i] <= GO[i]
   connectToList(goList, kMatrix[1], connMode.CONNECT);

   // K[0,l] <= REG ^ RES
   const res_and_reg = net.makeAnd(astNode, `K[0]`, l);
   connectTo(reg, res_and_reg);
   connectTo(res, res_and_reg);
   connectTo(res_and_reg, kMatrix[0][l]);

   return new Circuit(astNode,
		      // --
		      goList,    // GO
		      res,       // RES
		      susp,      // SUSP
		      killList,  // KILL
		      // --
		      sel,       // SEL
		      kMatrix);  // K
}

/*---------------------------------------------------------------------*/
/*    makeAwaitCircuit ...                                             */
/*---------------------------------------------------------------------*/
function makeAwaitCircuit(env, astNode) {
   const chalt = makeHaltCircuit(env, astNode);
   return makeAbortCircuit(env, astNode, chalt, false);
}

/*---------------------------------------------------------------------*/
/*    makeLoopeachCircuit ...                                          */
/*---------------------------------------------------------------------*/
function makeLoopeachCircuit(env, astNode, childCircuit) {
   const halt = makeHaltCircuit(env, astNode);
   const seq = makeSequenceCircuit(env, astNode, [childCircuit, halt])
   const abort = makeAbortCircuit(env, astNode, seq, true);

   return makeLoopCircuit(env, astNode, abort);
}

/*---------------------------------------------------------------------*/
/*    makeLoopCircuit ...                                              */
/*    -------------------------------------------------------------    */
/*    Fig 11.9, page 121 and rules page 151                            */
/*---------------------------------------------------------------------*/
function makeLoopCircuit_nodup(env, astNode, childCircuit) {
   // circuits common interface
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);

   function instantaneousLoopError(i) {
      return new net.ActionNet(
         astNode, "error", i,
	 function() {
	    throw error.TypeError("Instantaneous loop.", astNode.loc) },
	 []);
   }

   // Error on instantaneous loop: the body is started at a level
   // i < l (c.GO[i] <- GO[i]) and it is not restarted there, so any
   // c.K0[i] means that it terminated in the instant it was started.
   for (let i = 0; i < l; i++) {
      if (childCircuit.kMatrix[0].length > i) {
	 connectTo(childCircuit.kMatrix[0][i], instantaneousLoopError(i));
      }
   }

   // c.GO[n] < GO[n], for n < l
   for (let i = 0; i < l; i++) {
      connectTo(goList[i], childCircuit.goList[i]);
   }
   
   // c.GO[l] <- GO v (c.K0[l] ^ c.SEL)
   //
   // Only a body that was selected at the beginning of the instant
   // can legitimately terminate and be restarted. Gating the feedback
   // with c.SEL (a function of registers only) breaks the
   // combinational cycle GO[l] -> c.K0[l] -> GO[l] that otherwise
   // evaluates to bottom when the body can terminate instantaneously
   // and the loop is not started.
   const go_or_k0 = net.makeOr(astNode, "INLOOP", l);
   const k0_and_sel = net.makeAnd(astNode, "K0^SEL", l);
   connectTo(goList[l], go_or_k0);
   connectTo(childCircuit.kMatrix[0][l], k0_and_sel);
   connectTo(childCircuit.sel, k0_and_sel);
   connectTo(k0_and_sel, go_or_k0);
   connectTo(go_or_k0, childCircuit.goList[l]);

   // Error on instantaneous loop: a body that was not selected at the
   // beginning of the instant and terminates was started and
   // terminated in the same instant.
   const k0_and_nsel = net.makeAnd(astNode, "K0^!SEL", l);
   connectTo(childCircuit.kMatrix[0][l], k0_and_nsel);
   connectTo(childCircuit.sel, k0_and_nsel, net.FAN.NEG);
   connectTo(k0_and_nsel, instantaneousLoopError(l));
   
   // c.RES <- RES
   connectTo(res, childCircuit.res);
   
   // c.SUSP <- c.SUSP
   connectTo(susp, childCircuit.susp);
   
   // c.KILL <- KILL
   connectToList(killList, childCircuit.killList, connMode.CONNECT);
   
   // SEL <- c.SEL
   connectTo(childCircuit.sel, sel);
   
   // K0 <- 0
   const const0 = net.makeOr(astNode, "const.0");
   for (let i = 0; i <= l; i++) {
      connectTo(const0, kMatrix[0][i]);
   }
   
   // Kn <- c.Kn
   for (let k = 1; k < childCircuit.kMatrix.length; k++) {
      connectToList(childCircuit.kMatrix[k], kMatrix[k], connMode.CONNECT);
   }
   
   return assertCircuitInterfaceConnections(
      new Circuit(astNode,
		  // --
		  goList,     // GO
		  res,        // RES
		  susp,       // SUSP
		  killList,   // KILL
		  // --
		  sel,        // SEL
		  kMatrix));  // K
}

function makeLoopCircuit_nodup_loopsafe(env, astNode, childCircuit) {
   // circuits common interface
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);

   // Error on instantaneous loop, and connect K0[depth2] on K0[depth1]
   if (!astNode.machine.loopSafe) {
      for (let i = 0; i < l; i++) {
	 if (childCircuit.kMatrix[0].length > i) {
	    connectTo(
	       childCircuit.kMatrix[0][i],
	       new net.ActionNet(astNode, "error", i,
				 function() {
				    throw error.TypeError("Instantaneous loop.", astNode.loc) },
				 []));
	 }
      }
   }

   // c.GO[n] < GO[n], for n < l
   for (let i = 0; i < l; i++) {
      connectTo(goList[i], childCircuit.goList[i]);
   }
   
   // c.GO[l] <- GO v c.k0[l]
   const go_or_k0 = net.makeOr(astNode, "INLOOP", l);
   connectTo(goList[l], go_or_k0);
   connectTo(childCircuit.kMatrix[0][l], go_or_k0);
   connectTo(go_or_k0, childCircuit.goList[l]);
   
   // c.RES <- RES
   connectTo(res, childCircuit.res);
   
   // c.SUSP <- c.SUSP
   connectTo(susp, childCircuit.susp);
   
   // c.KILL <- KILL
   connectToList(killList, childCircuit.killList, connMode.CONNECT);
   
   // SEL <- c.SEL
   connectTo(childCircuit.sel, sel);
   
   // K0 <- 0
   const const0 = net.makeOr(astNode, "const.0");
   for (let i = 0; i <= l; i++) {
      connectTo(const0, kMatrix[0][i]);
   }
   
   // Kn <- c.Kn
   for (let k = 1; k < childCircuit.kMatrix.length; k++) {
      connectToList(childCircuit.kMatrix[k], kMatrix[k], connMode.CONNECT);
   }
   
   return assertCircuitInterfaceConnections(
      new Circuit(astNode,
		  // --
		  goList,     // GO
		  res,        // RES
		  susp,       // SUSP
		  killList,   // KILL
		  // --
		  sel,        // SEL
		  kMatrix));  // K
}

/*---------------------------------------------------------------------*/
/*    makeLoopCircuit_dup ...                                          */
/*---------------------------------------------------------------------*/
function makeLoopCircuit_dup(env, astNode, childCircuit) {
   
   function dup(env, from, to) {
      let o;

      if (from instanceof net.RegisterNet) {
	 return from;
      } else if (o = env.get(from.id)) {
	 return o;
      } else {
	 let n = from.dup();
	 env.set(from.id, n);
	 
	 if (from !== to) {
	    from.faninList.forEach(f => {
	       const a = dup(env, f.net, to);

	       if (!f.polarity) {
		  n = connectToWire(a, n, net.FAN.NEG);
	       } else if (f.dependency) {
		  n = connectToWire(a, n, net.FAN.DEP);
	       } else {
		  n = connectToWire(a, n, net.FAN.STD);
	       }
	       env.set(from.id, n);
	    });
	 }
	 return n;
      }
   }
   
   // circuits common interface
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);
   const l2 = childCircuit.astNode.depth;
   const const0 = net.makeOr(astNode, "const.0");

   // c.GO[n] < GO[n], for n < l
   for (let i = 0; i < l; i++) {
      connectTo(goList[i], childCircuit.goList[i]);
   }
   
   // circuit duplication
   // MS 15feb2025, should govtk0 be defined at level -
   const netenv = new Map();
   const cgo = childCircuit.goList[0];
   const ck0 = childCircuit.kMatrix[0][0];
   const nk0 = dup(netenv, ck0, cgo);
   const ngo = netenv.get(cgo.id);

   if (ngo) {
      // the GO wire has been reached so a real duplication is needed
      const go_or_k0 = net.makeOr(astNode, "go_or_k0", l2);

      connectTo(goList[0], go_or_k0);
      
      connectTo(go_or_k0, cgo);
      connectTo(const0, go_or_k0);
      connectTo(go_or_k0, ngo);
      connectToWire(nk0, go_or_k0, net.FAN.STD);
   } else {
      // the GO wire has not been reached, don't copy
      const go_or_k0 = net.makeOr(astNode, "go_or_k0", l2);
      
      connectTo(goList[l], go_or_k0);
      connectTo(childCircuit.kMatrix[0][l2], go_or_k0);
      connectTo(go_or_k0, childCircuit.goList[l]);
   }
   
   // c.RES <- RES
   connectTo(res, childCircuit.res);
   
   // c.SUSP <- c.SUSP
   connectTo(susp, childCircuit.susp);
   
   // c.KILL <- KILL
   connectToList(killList, childCircuit.killList, connMode.GO);
   
   // SEL <- c.SEL
   connectTo(childCircuit.sel, sel);
   
   // K0 <- 0
   for (let i = 0; i <= l; i++) {
      connectTo(const0, kMatrix[0][i]);
   }
   
   // Kn <- c.Kn
   for (let k = 1; k < childCircuit.kMatrix.length; k++) {
      connectToList(childCircuit.kMatrix[k], kMatrix[k], connMode.K);
   }
   
   // instantaenous check (GO xor k0)
   if (l === 0) {
      const err = new net.ActionNet(astNode, "error", 0,
				    function() {
				       throw error.TypeError("Instantaneous loop.", astNode.loc) },
				    []);
   }
      
   return assertCircuitInterfaceConnections(
      new Circuit(astNode,
		  // --
		  goList,     // GO
		  res,        // RES
		  susp,       // SUSP
		  killList,   // KILL
		  // --
		  sel,        // SEL
		  kMatrix));  // K
}

/*---------------------------------------------------------------------*/
/*    makeLoopCircuit ...                                              */
/*---------------------------------------------------------------------*/
function makeLoopCircuit(env, astNode, childCircuit) {
   if (astNode.machine.loopDup) {
      return makeLoopCircuit_dup(env, astNode, childCircuit);
   } else  {
      return makeLoopCircuit_nodup(env, astNode, childCircuit);
   }
}

/*---------------------------------------------------------------------*/
/*    makeNothingCircuit ...                                           */
/*---------------------------------------------------------------------*/
function makeNothingCircuit(env, astNode) {
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);
   const const0 = net.makeOr(astNode, "const0", 0);

   connectToList(goList, kMatrix[0], connMode.GO);
   connectTo(const0, sel);
   
   for (let i = 0; i <= l; i++) {
      for (let k = 1; k < kMatrix.length; k++) {
	 connectTo(const0, kMatrix[k][i]);
      }
   }

   return new Circuit(astNode,
		      // --
		      goList,    // GO
		      res,       // RES
		      susp,      // SUSP
		      killList,  // KILL
		      // --
		      sel,       // SEL
		      kMatrix);  // K
}

/*---------------------------------------------------------------------*/
/*    makeAtomCircuit ...                                              */
/*---------------------------------------------------------------------*/
function makeAtomCircuit(env, astNode) {
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);
   const atomFunc = astNode.func;
   const frame = astNode.frame;
   const func = frame ? function() { atomFunc(frame) } : atomFunc;
   const const0 = net.makeOr(astNode, "const.0", 0);
   
   for (let i = 0; i <= l; i++) {
      bindSigAccessorList(env, astNode.accessor_list, astNode, false);

      const actionNet =
	 new net.ActionNet(astNode, "action", i, func, astNode.accessor_list);

      connectTo(goList[i], actionNet);
      connectTo(actionNet, kMatrix[0][i]);
      for (let k = 1; k < kMatrix.length; k++) {
	 connectTo(const0, kMatrix[k][i]);
      }
   }

   connectTo(const0, sel);
   
   return new Circuit(astNode,
		      // --
		      goList,    // GO
		      res,       // RES
		      susp,      // SUSP
		      killList,  // KILL
		      // --
		      sel,       // SEL
		      kMatrix);  // K
}

/*---------------------------------------------------------------------*/
/*    makeSuspendCircuit ...                                           */
/*    -------------------------------------------------------------    */
/*    Fig 11.6, page 119, rules page 150                               */
/*---------------------------------------------------------------------*/
function makeSuspendCircuit(env, astNode, childCircuit) {
   // circuits common interface
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);

   const s = makeExpressionNet(env, astNode, l);
   const res_and_sel = net.makeAnd(astNode, "res_and_sel");
   const res_and_sel_and_s = net.makeAnd(astNode, "res_and_sel_and_s");
   const res_and_sel_and_not_s = net.makeAnd(astNode, "res_and_sel_and_not_s");

   // res_and_sel
   connectTo(res, res_and_sel);
   connectTo(childCircuit.sel, res_and_sel);

   // res_and_sel_and_s
   connectTo(res_and_sel, res_and_sel_and_s);
   connectTo(s, res_and_sel_and_s);

   if (!(astNode.func instanceof ast.$Delay)) {
      // see makeIfCircuit
      connectTo(res_and_sel, s);
   }

   // res_and_sel_and_not_s
   connectTo(res_and_sel, res_and_sel_and_not_s);
   connectTo(s, res_and_sel_and_not_s, net.FAN.NEG);
   
   // c.GO <- GO
   connectToList(goList, childCircuit.goList, connMode.GO);

   // c.RES <- !s ^ RES ^ c.SEL
   connectTo(res_and_sel_and_not_s, childCircuit.res);
   
   // c,SUSP <- SUSP v (s ^ RES ^ c.SEL)
   const c_susp = net.makeOr(astNode, "susp");
   connectTo(susp, c_susp);
   connectTo(res_and_sel_and_s, c_susp);
   connectTo(c_susp, childCircuit.susp);
   
   // c,KILL <- KILL
   connectToList(killList, childCircuit.killList, connMode.GO);

   // SEL <- c.SEL
   connectTo(childCircuit.sel, sel);
   
   // K0 <- c.K0
   connectToList(childCircuit.kMatrix[0], kMatrix[0], connMode.K);

   // k1 <- c.K1 v s ^ RES ^ c.SEL
   const k1l = net.makeOr(astNode, `k1/${l}`);
   for (let i = 0; i < l; i++) {
      connectTo(childCircuit.kMatrix[1][i], kMatrix[1][i]);
   }
   connectTo(res_and_sel_and_s, k1l);
   connectTo(childCircuit.kMatrix[1][l], k1l);
   connectTo(k1l, kMatrix[1][l]);

   // Kn <- c.Kn, n >= 2
   for (let k = 2; k < childCircuit.kMatrix.length; k++) {
      connectToList(childCircuit.kMatrix[k], kMatrix[k], connMode.K);
   }
   
   return assertCircuitInterfaceConnections(
	 new Circuit(astNode,
		     // --
		     goList,     // GO
		     res,        // RES
		     susp,       // SUSP
		     killList,   // KILL
		     // --
		     sel,        // SEL
		     kMatrix));  // K
}

/*---------------------------------------------------------------------*/
/*    makeAbortNonImmediateCircuit ...                                 */
/*    -------------------------------------------------------------    */
/*    Fig 11.7, page 120 and Rules page 150                            */
/*---------------------------------------------------------------------*/
function makeAbortNonImmediateCircuit(env, astNode, childCircuit) {
   // circuits common interface
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);
   const res_and_sel = net.makeAnd(astNode, "res^sel");
   let s;

   // debug assertion
   if (assert) assertCircuitInterface(childCircuit);
   
   if (astNode instanceof ast.Exec) {
      s = astNode.exec_status.callback_wire;
   } else if (astNode.func_count) {
      // counter test expression
      // when a counter must be created, AND and AND-not gates must be
      // connected only on the counter output (and not on expr test)
      const e = makeExpressionNet(env, astNode, l);
      if (!(astNode.func instanceof ast.$Delay)) {
	 // see makeIfCircuit
	 connectTo(res_and_sel, e);
      }
      
      const { cnt, reset } = makeCounterNet(env, astNode);
      goList.forEach(n => connectTo(n, reset));
      connectTo(e, cnt);
      connectTo(res_and_sel, cnt);
      s = cnt;
   } else {
      // regular test expression
      s = makeExpressionNet(env, astNode, l);
      if (!(astNode.func instanceof ast.$Delay)) {
	 // see makeIfCircuit
	 connectTo(res_and_sel, s);
      }
   }
   
   connectTo(res, res_and_sel);

   connectTo(childCircuit.sel, res_and_sel);
   connectTo(childCircuit.sel, sel);
   
   // NRES = RES ^ !S[l(s)]
   const res_and_sel_and_not_s = net.makeAnd(astNode, "res^sel^!s");
   connectTo(res_and_sel, res_and_sel_and_not_s);
   connectTo(s, res_and_sel_and_not_s, net.FAN.NEG);

   connectTo(res_and_sel_and_not_s, childCircuit.res);
   
   // K[0,l] <= RES ^ S[l(s)]
   const res_and_sel_and_s = net.makeAnd(astNode, "res^sel^s");
   const res_and_sel_and_s_or_k0 = net.makeOr(astNode, "res^sel^svk0");
   connectTo(res_and_sel, res_and_sel_and_s);
   connectTo(s, res_and_sel_and_s);

   connectTo(res_and_sel_and_s, res_and_sel_and_s_or_k0);
   connectTo(childCircuit.kMatrix[0][l], res_and_sel_and_s_or_k0);
   
   connectTo(res_and_sel_and_s_or_k0, kMatrix[0][l]);

   // direct connections from the parent to the child circuit
   connectToList(goList, childCircuit.goList, connMode.GO);
   connectToList(killList, childCircuit.killList, connMode.GO);
   connectTo(susp, childCircuit.susp);

   // K0 <- c.K0, for i < l
   for (let i = 0; i < l; i++) {
      connectTo(childCircuit.kMatrix[0][i], kMatrix[0][i]);
   }

   // kn <- c.Kn
   for (let k = 1; k < childCircuit.kMatrix.length; k++) {
      connectToList(childCircuit.kMatrix[k], kMatrix[k], connMode.K);
   }
   
   return assertCircuitInterfaceConnections(
      new Circuit(astNode,
		  // --
		  goList,    // GO
		  res,       // RES
		  susp,      // SUSP
		  killList,  // KILL
		  // --
		  sel,       // SEL
		  kMatrix)); // K
}

/*---------------------------------------------------------------------*/
/*    makeAbortCircuit ...                                             */
/*---------------------------------------------------------------------*/
function makeAbortCircuit(env, astNode, childCircuit, force_non_immediate) {
   if (!force_non_immediate && astNode.immediate) {
      const abortc = makeAbortNonImmediateCircuit(env, astNode, childCircuit);
      const ifc = [ makeNothingCircuit(env, astNode), abortc ];
      
      return makeIfCircuit(env, astNode, ifc);
   } else {
      return makeAbortNonImmediateCircuit(env, astNode, childCircuit);
   }
}

/*---------------------------------------------------------------------*/
/*    makeEmit ...                                                     */
/*    -------------------------------------------------------------    */
/*    Fig 11.4, page 116                                               */
/*---------------------------------------------------------------------*/
function makeEmitCircuit(env, astNode, signame) {
   // circuits common interface
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);

   for (let i = 0; i <= l; i++) {
      const sig = getSignalObject(env, signame, astNode);
      const sig_gate = signalGate(sig, i);

      connectTo(goList[i], sig_gate);

      // exec nodes
      if (astNode instanceof ast.Exec) {
	 astNode.signal = sig;
	 // MS 20jan2025: fix, exec signals are sent during the
	 // machine.update operation (see machine.js)
	 // This fixes causal-artist-player.hh.js, depnowval.hh.js,
	 // and depnowval-local.hh.js bugs
	 // sig.set_value(astNode.exec_status.value, i, astNode.loc);
	 const exec_emission_func = function() {
	    astNode.exec_status.value = undefined;
	 }

	 const anet = new net.ActionNet(
	    astNode, "_exec_return_sig",
	    i, exec_emission_func, []);

	 connectTo(goList[i], anet);
	 connectTo(anet, kMatrix[0][i]);
      } else {
	 // regular nodes
	 // Warning: the key must be signame and *not* sig.name, in
	 // case of bouded signals.
	 astNode.signal_map[signame] = sig;

	 if (astNode.func || astNode.accessor_list.length > 0) {
	    bindSigAccessorList(env, astNode.accessor_list, astNode, false);
	    const expr = new net.EmitNet(
	       astNode, sig, signame + "_sig_expr", i,
	       astNode.func, astNode.accessor_list);
	    connectTo(expr, sig.dependency_netSigList[expr.min_lvl], net.FAN.DEP);
	    connectTo(goList[i], expr);
	    connectTo(expr, kMatrix[0][i]);
	 } else {
	    connectTo(goList[i], kMatrix[0][i]);
	 }
      }
   }

   return new Circuit(astNode,
		      // --
		      goList,    // GO
		      res,       // RES
		      susp,      // SUSP
		      killList,  // KILL
		      // --
		      sel,       // SEL
		      kMatrix);  // K
}

/*---------------------------------------------------------------------*/
/*    makeEmitIfCircuit ...                                            */
/*---------------------------------------------------------------------*/
function makeEmitIfCircuit(env, astNode) {
   let emit_node;

   if (astNode.signame_list.length === 1) {
      emit_node = makeEmitCircuit(env, astNode, astNode.signame_list[0]);
   } else {
      emit_node = makeSequenceCircuit(
	 env, astNode, astNode.signame_list.map(
	    (el, i, arr)  => makeEmitCircuit(env, astNode, el)));
   }

   // Basically, we build a dummy If AST node, giving it if_func and
   // if_accessor_list of the Emit node, to be able to build an if
   // circuit, with the emit in then branch.
   if (astNode.if_func) {
      let if_circuit;
      let nothing_circuit;
      const if_ast = new ast.If("IF", undefined, astNode.loc,
				true, [], false,
				astNode.if_func, astNode.if_accessor_list);

      if_ast.machine = astNode.machine;
      if_ast.depth = astNode.depth;
      nothing_circuit = makeNothingCircuit(if_ast, astNode);
      if_circuit = makeIfCircuit(env, if_ast, [emit_node, nothing_circuit]);

      return if_circuit;
   }

   return emit_node;
}

/*---------------------------------------------------------------------*/
/*    makeIfCircuit ...                                                */
/*    -------------------------------------------------------------    */
/*    Figure 11.5, page 117, rules page 150                            */
/*---------------------------------------------------------------------*/
function makeIfCircuit(env, astNode, childCircuits) {
   const kmaxlen =
      Math.max.apply(undefined, childCircuits.map(c => c.kMatrix.length));
   // circuits common interface
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);

   // ct,GO <- GO ^ s
   // cf,GO <- GO ^ !s
   for (let i = 0; i <= l; i++) {
      const s = makeExpressionNet(env, astNode, i);
      const go_and_s = net.makeAnd(astNode, "go^s", i);
      const go_and_not_s = net.makeAnd(astNode, "go^!s", i);

      if (!(astNode.func instanceof ast.$Delay)) {
	 // MS 1 Dec 2025
	 // connect the GO to the test only for true expression
	 connectTo(goList[i], s);
      }
      
      connectTo(goList[i], go_and_s);
      connectTo(goList[i], go_and_not_s);

      connectTo(s, go_and_s, astNode.not ? net.FAN.NEG : net.FAN.STD);
      connectTo(s, go_and_not_s, astNode.not ? net.FAN.STD : net.FAN.NEG);

      connectTo(go_and_s, childCircuits[0].goList[i]);
      connectTo(go_and_not_s, childCircuits[1].goList[i]);
   }

   // c.RES <- RES
   childCircuits.forEach(c => connectTo(res, c.res));

   // c.SUSP <- SUSP
   childCircuits.forEach(c => connectTo(susp, c.susp));

   // c.KILL <- KILL
   childCircuits.forEach(c => connectToList(killList, c.killList, connMode.GO));

   // SEL <- c.SEL
   const or_sel = net.makeOr(astNode, "Vsel");

   childCircuits.forEach(c => connectTo(c.sel, or_sel));
   connectTo(or_sel, sel);
   
   // Kn <- ct.Kn v cf.Kn
   for (let k = 0; k < kmaxlen; k++) {
      if (!childCircuits[0].kMatrix[k]) {
	 // then child has no kn
	 connectToList(childCircuits[1].kMatrix[k], kMatrix[k], connMode.K);
      } else if (!childCircuits[1].kMatrix[k]) {
	 // else child has no kn
	 connectToList(childCircuits[0].kMatrix[k], kMatrix[k], connMode.K);
      } else {
	 const orKiList = Array.from({length: l + 1}, (_, i) => {
	    return net.makeOr(astNode, `Vk[${k}]`, i);
	 });
	 childCircuits.forEach(c => connectToList(c.kMatrix[k], orKiList, connMode.K));
	 connectToList(orKiList, kMatrix[k], connMode.K);
      }
   }

   return assertCircuitInterfaceConnections(
      new Circuit(astNode,
		  // --
		  goList,    // GO
		  res,       // RES
		  susp,      // SUSP
		  killList,  // KILL
		  // --
		  sel,       // SEL
		  kMatrix)); // K
}

/*---------------------------------------------------------------------*/
/*    makeHaltCircuit ...                                              */
/*---------------------------------------------------------------------*/
function makeHaltCircuit(env, astNode) {
   return makeLoopCircuit(env, astNode, makePauseCircuit(env, astNode));
}

/*---------------------------------------------------------------------*/
/*    makeLocalCircuit ...                                             */
/*    -------------------------------------------------------------    */
/*    Fig 11.14, page 125, rules page 153                              */
/*---------------------------------------------------------------------*/
function makeLocalCircuit(comp, env, astNode, sigtable) {
   const { l, goList, res, susp, killList, kMatrix, sel } =
      makeCircuitInterface(astNode);
   const child = astNode.children[0];
   const lc = child.depth;
   const mach = astNode.machine;

   if (astNode.children.length > 1) {
      throw new Error("makeLocalCircuit: too many children for local");
   }

   // As child circuit can use signal declared in astNode local, they must
   // be built first.
   const initList = [];

   // Generation of signal in the local scope. For now, only
   // unbound signals are created, and `accessibility` is ignored.
   astNode.sigDeclList.forEach(sigprop => {

      if (!sigprop.alias) {
	 const axs = mach.sigPre ? sigtable.get(sigprop.name) : unOptAxs;
	 const sig = new signal.Signal(
	    astNode, sigprop, axs?.get_pre, kMatrix[1], killList, susp, lc);

	 sigprop.signal = sig;
	 astNode.machine.local_signal_list.push(sig);

	 // Reinstantiation of local signal. Involves the call to
	 // reset function and the call of init function (which has
	 // dependencies). Same of reinit happens on RES, or GO if no
	 // init provided).
	 for (let i = 0; i <= lc; i++) {
	    if (sig.init_func) {
	       bindSigAccessorList(env, sig.init_accessor_list, astNode, false);
	       const action_init = new net.ActionNet(
		  astNode, "init", i, function() {
		     signal.create_scope.call(this, sig, i);
		  }, sig.init_accessor_list);
	       if (i > l) {
		  if (astNode.machine.compiler === "new") {
		     connectTo(goList[i - 1], action_init);
		  } else {
		     throw new TypeError(`HipHop:makeLocalCircuit: goList and children incompatible length (${l}/${lc})`);
		  }
	       } else {
		  connectTo(goList[i], action_init);
	       }
	       // MS9mar2025 to fix bug-dep-73dc062.hh.js
	       // see runtimeSignalAccessor
	       sig.init_gates[i] = action_init;
	       initList.push(action_init);
	    }

	    if (sig.reinit_func) {
	       bindSigAccessorList(env, sig.reinit_accessor_list, astNode, false);
	       const action_reinit = new net.ActionNet(
		  astNode, "reinit", i, function() {
		     signal.resume_scope.call(this, sig, i);
		  }, sig.reinit_accessor_list);
	       connectTo(res, action_reinit);
	    }
	 }
	 if( mach.compiler === "new" && sig.toPre) {
	    goList[l].connectTo(sig.toPre, net.FAN.NEG);
	 }
      } else {
	 // The signal is aliased. Hence, we have to reference the
	 // signal attribute of the signal property to the signal
	 // object. This attribute is empty when the signal property
	 // comes from module used in a run statement.
	 if (!sigprop.signal) {
	    sigprop.signal = getSignalObject(env, sigprop.alias, astNode);
	 }
      }

      
   });

   // Child circuit iteration and connexion
   const c = child.makeCircuit(comp, env.concat(astNode.sigDeclList), sigtable);

   // debug
   if (assert) {
      if (kMatrix.length !== c.kMatrix.length) {
	 throw new Error(`makeLocalCircuit: wrong kMatrix length ${kMatrix.length}/${c.kMatrix.length}`);
      }
   }

   // if child as a kMatrix.length > 1, connect the const0 to
   // the LOCAL kmatrix[1]
   if (c.kMatrix.length < 2) {
      for (let i = 0; i <= l; i++) {
	 const const0 = net.makeOr(astNode, "const.0", i);
	 connectTo(const0, kMatrix[1][i]);
      }
   }

   // c.RES <= RES
   connectTo(res, c.res);

   // c.SUSP <= SUSP
   connectTo(susp, c.susp);

   // SEL <- c.SEL
   connectTo(c.sel, sel);
   
   // c.KILL <- KILL
   connectToList(killList, c.killList, connMode.RNCAKILL);

   // K <- c.K
   for (let k = 0; k < c.kMatrix.length; k++) {
      connectToList(c.kMatrix[k], kMatrix[k], connMode.K);
   }

   // connect go to child
   //
   // Signal initialization net (if exists) is connected to
   // child, this ensures that local signal is initialized before
   // starting the body.
   //
   // Another possibilitie would be to add the initialization net to
   // the dependency list of the signal, but it may lead to cycle
   // error (making an embed emission to depends of the go, but also
   // the local k0 depends of the emission...)
   for (let i = 0; i <= l; i++) {
      const go = initList[i] ? initList[i] : goList[i];
      connectTo(go, c.goList[i]);
   }

   return assertCircuitInterfaceConnections(
      new Circuit(astNode,
		  // --
		  goList,     // GO
		  res,        // RES
		  susp,       // SUSP
		  killList,   // KILL
		  // --
		  sel,        // SEL
		  kMatrix));  // K
}

/*---------------------------------------------------------------------*/
/*    nodeDepth ...                                                    */
/*---------------------------------------------------------------------*/
function nodeDepth(astNode) {
   
   function rec(astNode, depth) {
      astNode.depth = depth;

      if (astNode instanceof ast.Fork
	 || astNode instanceof ast.Local
	 || (astNode instanceof ast.Trap && astNode.machine.reincarnationTrap)) {
	 astNode.children.forEach(c => rec(c, depth + 1));
      } else {
	 astNode.children.forEach(c => rec(c, depth));
      }
   }
   return rec(astNode, 0);
}

/*---------------------------------------------------------------------*/
/*    Export                                                           */
/*---------------------------------------------------------------------*/
const comp = {
   makeForkCircuit, makeTrapCircuit, makeExitCircuit,
   makeSequenceCircuit, makePauseCircuit, makeAwaitCircuit,
   makeLoopeachCircuit, makeLoopCircuit, makeNothingCircuit,
   makeAtomCircuit, makeSuspendCircuit, makeAbortNonImmediateCircuit,
   makeAbortCircuit, makeEmitCircuit, makeEmitIfCircuit, makeIfCircuit,
   makeHaltCircuit, makeLocalCircuit };

export { comp, nodeDepth };

