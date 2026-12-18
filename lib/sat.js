/*=====================================================================*/
/*    hiphop/lib/sat.js                                                */
/*    -------------------------------------------------------------    */
/*    SAT encoding of net lists, used by the cycle removal             */
/*    (see uncycle-sat.js) to detect that two nets always carry the    */
/*    same value, or that a net is never bottom.                       */
/*    -------------------------------------------------------------    */
/*    Nets are 3-valued (true, false, bottom), so each net is          */
/*    encoded with two SAT literals ("dual-rail"):                     */
/*                                                                     */
/*      t  f                                                           */
/*      1  0    true                                                   */
/*      0  1    false                                                  */
/*      0  0    bottom                                                 */
/*                                                                     */
/*    Two nets are equivalent when the solver proves that their        */
/*    rails cannot differ. A net is encoded the first time it is       */
/*    queried, together with its (transitive) fanins, so the           */
/*    encoding always reflects the current shape of the circuit.       */
/*    Nets whose value is not determined by their fanins (registers,   */
/*    input signals, test expressions, ...) are free variables. The    */
/*    copies of an action or a test expression share its variables     */
/*    because they share its cache.                                    */
/*    Before calling the solver, the nets are simulated on random      */
/*    values of these variables and on the counter-examples found by   */
/*    the solver, which cheaply shows that most non-equivalent pairs   */
/*    can differ.                                                      */
/*    The bottom net is bottom, as in the interpreter, which never     */
/*    fires it. The unrolling is then a monotone iteration from        */
/*    bottom: a copy can only turn bottom points into true or false    */
/*    points, which keep their value in the next copies. So it         */
/*    reaches a fixpoint where every point is stable, even when the    */
/*    circuit is not constructive (the points that never get a value   */
/*    stay bottom).                                                    */
/*=====================================================================*/
"use strict"
"use hopscript"

/*---------------------------------------------------------------------*/
/*    es6 module                                                       */
/*---------------------------------------------------------------------*/
import { createRequire } from "module";
import * as minisat from "./minisat-budget.js";

// maximal total number of conflicts of the solver calls of one
// CircuitSat object, i.e., of one unrolling (0: no limit). Once it is
// spent, the queries get their worst answer without calling the
// solver, which bounds the compilation time.
const BUDGET = parseInt(process.env.HIPHOP_SAT_BUDGET ?? "100000");

// logic-solver must be loaded after the patch of its MiniSat
minisat.install();
const Logic = createRequire(import.meta.url)("logic-solver");

// a solver call that exceeded the budget
class BudgetError extends Error {}

// BUDGET.left is the number of conflicts the calls may still use,
// shared by the successive solvers of one CircuitSat object
function newSolver(budget) {
   const solver = new Logic.Solver();

   if (minisat.limited && budget.left < Infinity) {
      const m = solver._minisat;
      m.solveAssuming = v => {
         const n = Math.min(budget.left, 0x7fffffff);
         if (n <= 0) {
            throw new BudgetError();
         }
         const c0 = minisat.conflicts(m._C);
         const r = m._C._solveLimited(v, n);
         budget.left -= minisat.conflicts(m._C) - c0;
         if (r === 2) {
            throw new BudgetError();
         }
         return r === 0;
      };
   }
   return solver;
}
import * as ast from "./ast.js";
import { FAN, RegisterNet, LogicalNet, BottomNet, WireNet, SignalNet, ActionNet, TestExpressionNet } from "./net.js";

export { CircuitSat };

/*---------------------------------------------------------------------*/
/*    CircuitSat ...                                                   */
/*---------------------------------------------------------------------*/
class CircuitSat {
   #budget = { left: BUDGET > 0 ? BUDGET : Infinity };
   #solver = newSolver(this.#budget);
   #rails = new Map();      // net -> [t, f] SAT rails
   #sims = new Map();       // net -> [t, f] simulation words (topological order)
   #randoms = new Map();    // SAT variable -> random simulation words
   #seed = 0x9e3779b9;      // deterministic, for reproducible compilations
   #cexs = 0;               // number of counter-examples found by the solver
   #inputs = new Map();     // signal -> SAT variable prefix
   #queries = 0;
   #disabled = false;

   // returns true iff the two points (net + connection type) are
   // proved to always carry the same value
   equivalent(p1, p2) {
      return this.#guard(false, () => {
         if (differ(this.#simPoint(p1), this.#simPoint(p2))) {
            return false;
         }

         const [t1, f1] = this.#point(p1);
         const [t2, f2] = this.#point(p2);

         if (t1 === t2 && f1 === f2) {
            return true;
         } else {
            return !this.#satisfiable(
               Logic.or(Logic.xor(t1, t2), Logic.xor(f1, f2)));
         }
      });
   }

   // returns false iff P2 is proved to equal P1, assuming P1 <= P2 in
   // the information order (bottom < true, false), as for two steps of
   // a monotone iteration: it suffices to show that P2 is bottom when
   // P1 is
   mayChange(p1, p2) {
      return this.#guard(true, () => {
         const [t1, f1] = this.#simPoint(p1);
         const [t2, f2] = this.#simPoint(p2);

         if (t1.some((x, i) => (~(x | f1[i]) & (t2[i] | f2[i])) !== 0)) {
            return true;
         }

         const [a1, b1] = this.#point(p1);
         const [a2, b2] = this.#point(p2);

         if (a1 === a2 && b1 === b2) {
            return false;
         } else {
            return this.#satisfiable(Logic.and(Logic.not(a1), Logic.not(b1),
                                               Logic.or(a2, b2)));
         }
      });
   }

   // returns false iff the point is proved to never be bottom
   canBeBottom(p) {
      return this.#guard(true, () => {
         const [t, f] = this.#simPoint(p);

         if (t.some((x, i) => ~(x | f[i]) !== 0)) {
            return true;
         } else {
            const [tp, fp] = this.#point(p);
            return this.#satisfiable(Logic.and(Logic.not(tp), Logic.not(fp)));
         }
      });
   }

   // the answer is DFLT when the solver cannot be used
   #guard(dflt, query, retried = false) {
      if (this.#disabled) {
         return dflt;
      }

      try {
         return query();
      } catch (e) {
         if (e instanceof BudgetError) {
            // the answer is unknown, assume the worst; once the
            // budget is spent, do not call the solver anymore
            if (this.#budget.left <= 0) {
               this.#disabled = true;
            }
            return dflt;
         } else if (e instanceof CycleError) {
            // the encoding is only meaningful for acyclic circuits
            this.#disabled = true;
            return dflt;
         } else if (typeof e === "string" && e.startsWith("abort(")) {
            // MiniSat has a fixed size heap, filled by the encodings
            // of all the previous queries. Each solver has its own
            // heap, so retry with a fresh solver, which only encodes
            // the cones of the next queries. If the query alone does
            // not fit, continue unrolling without the solver.
            if (!retried) {
               this.#solver = newSolver(this.#budget);
               this.#rails = new Map();
               return this.#guard(dflt, query, true);
            }
            console.error("*** WARNING: SAT solver out of memory, cycle removal continues without it");
            this.#disabled = true;
            return dflt;
         } else {
            throw e;
         }
      }
   }

   // the formula is only required under a fresh assumption, so that
   // it does not constrain the next queries
   #satisfiable(formula) {
      const d = "d" + this.#queries++;
      this.#solver.require(Logic.implies(d, formula));
      const sol = this.#solver.solveAssuming(d);

      if (sol === null) {
         return false;
      } else {
         this.#counterExample(sol.getMap());
         return true;
      }
   }

   #point({net, type}) {
      const [t, f] = this.#encode(net);
      return type === FAN.NEG ? [f, t] : [t, f];
   }

   #fan(fan) {
      return this.#point({ net: fan.net, type: fan.polarity ? FAN.STD : FAN.NEG });
   }

   // visit net and its fanins in topological order (iteratively,
   // circuits can be deep)
   #visit(net, done, visit) {
      const stack = [net];
      const onstack = new Set(stack);

      while (stack.length > 0) {
         const n = stack[stack.length - 1];

         if (done.has(n)) {
            stack.pop();
            onstack.delete(n);
         } else {
            const fan = this.#fanins(n).find(f => !done.has(f.net));

            if (!fan) {
               visit(n);
            } else if (onstack.has(fan.net)) {
               throw new CycleError();
            } else {
               stack.push(fan.net);
               onstack.add(fan.net);
            }
         }
      }
   }

   // encode net and its fanins
   #encode(net) {
      this.#visit(net, this.#rails, n => this.#rails.set(n, this.#gate(n)));
      return this.#rails.get(net);
   }

   // the fanins that define the value of a net
   #fanins(n) {
      if (isBuffer(n)) {
         return n.faninList;
      } else if (n instanceof BottomNet || n instanceof RegisterNet
         || !(n instanceof LogicalNet)
         || !n.faninList.find(f => !f.dependency)) {
         return [];
      } else if (n instanceof ActionNet) {
         return n.faninList;
      } else {
         return n.faninList.filter(f => !f.dependency);
      }
   }

   #gate(n) {
      if (n instanceof BottomNet) {
         return [Logic.FALSE, Logic.FALSE];
      } else if (n instanceof RegisterNet) {
         return this.#bool("r" + n.id);
      } else if (isBuffer(n)) {
         return this.#fan(n.faninList[0]);
      } else if (!(n instanceof LogicalNet)) {
         return this.#free(n);
      } else if (this.#fanins(n).length === 0) {
         if (n.faninList.length > 0) {
            // dependencies only
            return this.#free(n);
         } else if (n instanceof SignalNet || n instanceof ActionNet) {
            return this.#bool("c" + n.id);
         } else {
            return n.neutral ? [Logic.TRUE, Logic.FALSE] : [Logic.FALSE, Logic.TRUE];
         }
      } else {
         const ins = n.faninList.filter(f => !f.dependency).map(f => this.#fan(f));

         if (n instanceof SignalNet && (n.accessibility & ast.IN)) {
            // input signals are also set by the environment
            ins.push(this.#bool(this.#input(n)));
         }

         // c: rail of the controlling value, u: rail of the neutral value
         const c = n.neutral ? 1 : 0;
         const u = 1 - c;
         const out = ["t" + n.id, "f" + n.id];
         const all = Logic.and(ins.map(r => r[u]));

         this.#solver.require(Logic.equiv(out[c], Logic.or(ins.map(r => r[c]))));

         if (n instanceof ActionNet) {
            // the interpreter waits for the dependencies before
            // propagating the neutral value, the native code does not
            // (the dependencies are fanins, so they are already encoded)
            const defs = n.faninList.filter(f => f.dependency)
               .map(f => Logic.or(this.#rails.get(f.net)));
            this.#solver.require(Logic.equiv(out[u],
               Logic.and(all, Logic.or(Logic.and(defs), "a" + root(n).id))));
         } else {
            this.#solver.require(Logic.equiv(out[u], all));
         }

         if (n instanceof TestExpressionNet) {
            // the test is evaluated when the gate is true
            const v = "v" + root(n).id;
            return [Logic.and(out[0], v), Logic.or(out[1], Logic.and(out[0], Logic.not(v)))];
         } else {
            return out;
         }
      }
   }

   /*------------------------------------------------------------------*/
   /*    Simulation                                                    */
   /*    --------------------------------------------------------      */
   /*    Each bit position of the simulation words is an assignment    */
   /*    of the free variables of the encoding (named as in #gate),    */
   /*    so each bit position is a model of the encoding. Most are     */
   /*    random, the bits of the last word are the last 32 counter-    */
   /*    examples found by the solver.                                 */
   /*------------------------------------------------------------------*/
   #simPoint({net, type}) {
      this.#visit(net, this.#sims, n => {
         const t = new Int32Array(SIMWIDTH);
         const f = new Int32Array(SIMWIDTH);

         for (let k = 0; k < SIMWIDTH; k++) {
            [t[k], f[k]] = this.#simulate(n, k);
         }
         this.#sims.set(n, [t, f]);
      });

      const [t, f] = this.#sims.get(net);
      return type === FAN.NEG ? [f, t] : [t, f];
   }

   #simFan(fan, k) {
      const [t, f] = this.#sims.get(fan.net);
      return fan.polarity ? [t[k], f[k]] : [f[k], t[k]];
   }

   // simulation word k of a net (see #gate)
   #simulate(n, k) {
      if (n instanceof BottomNet) {
         return [0, 0];
      } else if (n instanceof RegisterNet) {
         return this.#simBool("r" + n.id, k);
      } else if (isBuffer(n)) {
         return this.#simFan(n.faninList[0], k);
      } else if (!(n instanceof LogicalNet)) {
         return this.#simFree(n, k);
      } else if (this.#fanins(n).length === 0) {
         if (n.faninList.length > 0) {
            return this.#simFree(n, k);
         } else if (n instanceof SignalNet || n instanceof ActionNet) {
            return this.#simBool("c" + n.id, k);
         } else {
            return n.neutral ? [-1, 0] : [0, -1];
         }
      } else {
         const c = n.neutral ? 1 : 0;
         const u = 1 - c;
         const out = [0, 0];
         let any = 0, all = -1;

         n.faninList.forEach(f => {
            if (!f.dependency) {
               const r = this.#simFan(f, k);
               any |= r[c];
               all &= r[u];
            }
         });

         if (n instanceof SignalNet && (n.accessibility & ast.IN)) {
            const r = this.#simBool(this.#input(n), k);
            any |= r[c];
            all &= r[u];
         }

         out[c] = any;

         if (n instanceof ActionNet) {
            // the neutral value is free when a dependency is bottom
            let defs = -1;

            n.faninList.forEach(f => {
               if (f.dependency) {
                  const [t, f_] = this.#sims.get(f.net);
                  defs &= t[k] | f_[k];
               }
            });
            out[u] = all & (defs | this.#random("a" + root(n).id, k));
         } else {
            out[u] = all;
         }

         if (n instanceof TestExpressionNet) {
            const v = this.#random("v" + root(n).id, k);
            return [out[0] & v, out[1] | (out[0] & ~v)];
         } else {
            return out;
         }
      }
   }

   #random(v, k) {
      if (!this.#randoms.has(v)) {
         this.#randoms.set(v, Int32Array.from({ length: SIMWIDTH }, () => this.#next()));
      }
      return this.#randoms.get(v)[k];
   }

   // xorshift32
   #next() {
      this.#seed ^= this.#seed << 13;
      this.#seed ^= this.#seed >>> 17;
      this.#seed ^= this.#seed << 5;
      return this.#seed;
   }

   #simBool(v, k) {
      const r = this.#random(v, k);
      return [r, ~r];
   }

   #simFree(n, k) {
      const t = this.#random("t" + n.id, k);
      return [t, this.#random("f" + n.id, k) & ~t];
   }

   // store a model of the solver in the counter-example word and
   // simulate it
   #counterExample(model) {
      const bit = 1 << (this.#cexs++ % 32);

      this.#randoms.forEach((words, v) => {
         if (v in model) {
            words[CEXWORD] = model[v]
               ? words[CEXWORD] | bit : words[CEXWORD] & ~bit;
         }
      });
      this.#sims.forEach(([t, f], n) => {
         [t[CEXWORD], f[CEXWORD]] = this.#simulate(n, CEXWORD);
      });
   }

   #input(n) {
      if (!this.#inputs.has(n.signal)) {
         this.#inputs.set(n.signal, "i" + this.#inputs.size + "_");
      }
      return this.#inputs.get(n.signal) + n.lvl;
   }

   #bool(v) {
      return [v, Logic.not(v)];
   }

   #free(n) {
      const t = "t" + n.id;
      const f = "f" + n.id;
      this.#solver.forbid(Logic.and(t, f));
      return [t, f];
   }
}

/*---------------------------------------------------------------------*/
/*    simulation words                                                 */
/*---------------------------------------------------------------------*/
const SIMWIDTH = 8;
const CEXWORD = SIMWIDTH - 1;

function differ([t1, f1], [t2, f2]) {
   return t1.some((x, i) => x !== t2[i] || f1[i] !== f2[i]);
}

/*---------------------------------------------------------------------*/
/*    root ...                                                         */
/*    -------------------------------------------------------------    */
/*    The copies of an action or a test expression made by the cycle   */
/*    removal share its cache, so they all see the same value.         */
/*---------------------------------------------------------------------*/
function root(n) {
   while (n.origin) {
      n = n.origin;
   }
   return n;
}

/*---------------------------------------------------------------------*/
/*    isBuffer ...                                                     */
/*    -------------------------------------------------------------    */
/*    Wires are only removed by the sweep optimization.                */
/*---------------------------------------------------------------------*/
function isBuffer(n) {
   return n instanceof WireNet
      && n.faninList.length === 1 && !n.faninList[0].dependency;
}

/*---------------------------------------------------------------------*/
/*    CycleError ...                                                   */
/*---------------------------------------------------------------------*/
class CycleError extends Error {
}
