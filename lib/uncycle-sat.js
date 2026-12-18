/*=====================================================================*/
/*    serrano/prgm/project/hiphop/hiphop/lib/uncycle-sat.js            */
/*    -------------------------------------------------------------    */
/*    Author      :  manuel serrano                                    */
/*    Creation    :  Wed Apr  8 15:59:55 2026                          */
/*    Last change :  Fri Nov 20 15:26:53 2026 (serrano)                */
/*    Copyright   :  2026 manuel serrano                               */
/*    -------------------------------------------------------------    */
/*    Remove cycles from net lists for duplication.                    */
/*    -------------------------------------------------------------    */
/*    The general algorithm is as follows:                             */
/*                                                                     */
/*      - find all the SCC of length > 1 (using Tarjan)                */
/*      - for each SCC, find the set of cuts that removes the          */
/*        all the SCC cycles, call this set CUTS                       */
/*      - collect all the nodes invovled in the cuts, call this        */
/*        set CYCLES.                                                  */
/*      - Removes all the CUTS edges and duplicates |CUTS| times       */
/*        the part of the original graph in CYCLES (don't duplicate    */
/*        nodes not involved in any cycle).                            */
/*      - Reconnect all the copies with: out(n) -> in(n+1)             */
/*      - Disconnect all actions and out signals of the CYCLES         */
/*        and from the |edges|-1 copies.                               */
/*      - When a SAT solver proves that a copy computes the same       */
/*        values as the previous one, stop copying (see unroll).       */
/*=====================================================================*/
"use strict"
"use hopscript"

/*---------------------------------------------------------------------*/
/*    es6 module                                                       */
/*---------------------------------------------------------------------*/
import * as config from "./config.js";
import * as ast from "./ast.js";
import * as error from "./error.js";
import { FAN, makeBottom, makeOr, RegisterNet, LogicalNet, BottomNet, SignalNet, WireNet, ActionNet, TestExpressionNet } from "./net.js";
import { CircuitSat } from "./sat.js";
import * as sweep from "./sweep.js";

export { uncycle };

/*---------------------------------------------------------------------*/
/*    Debug                                                            */
/*---------------------------------------------------------------------*/
const DEBUG =
   config.Process.env.HIPHOP_TRACE?.split(",")?.find?.(n => n === "uncycle"); 
const STATS =
   config.Process.env.HIPHOP_TRACE?.split(",")?.find?.(n => n === "uncycle-stats"); 

/*---------------------------------------------------------------------*/
/*    Minimum Feedback Edge Set algorithm                              */
/*---------------------------------------------------------------------*/
const MFES =
   config.Process.env.HIPHOP_MFES ?? "GreedyFAS";

/*---------------------------------------------------------------------*/
/*    connType ...                                                     */
/*---------------------------------------------------------------------*/
function connType(fan) {
   if (!fan.polarity) {
      return FAN.NEG;
   } else if (fan.dependency) {
      return FAN.DEP;
   } else {
      return FAN.STD;
   }
}

/*---------------------------------------------------------------------*/
/*    getBottomNet ...                                                 */
/*    -------------------------------------------------------------    */
/*    The original part of a cycle, starts the propagation with        */
/*    a bottom value. For that, a unique "bottom" net is created       */
/*    per machine and connected to all removed cycles.                 */
/*---------------------------------------------------------------------*/
function getBottomNet(machine) {
   if (!machine.bottomNet) {
      const net = makeBottom(machine.ast, "bottom", 0);
      net.connectTo(net, FAN.STD);
      net.maybeBottom = true;
      machine.bottomNet = net;
      
      if (DEBUG) {
         console.error("getBottomNet:", net.id);
      }
   }
   
   return machine.bottomNet;
}

/*---------------------------------------------------------------------*/
/*    tarjan ...                                                       */
/*---------------------------------------------------------------------*/
function tarjan(nets) {
   // https://en.wikipedia.org/wiki/Tarjan%27s_strongly_connected_components_algorithm
   let index = 0;
   const stack = [];
   const indices = [];
   const lowLink = [];
   const onStack = new Set();
   const components = [];
   
   function strongconnect(v) {
      indices[v.id] = index;
      lowLink[v.id] = index;
      index++;
      stack.push(v);
      onStack.add(v);
      
      v.fanoutList.forEach(fan => {
         // ignore dependency links
         if (!fan.dependency) {
            const w = fan.net;
            
            if (!(w instanceof RegisterNet)) {
               if (indices[w.id] === undefined) {
                  strongconnect(w);
                  lowLink[v.id] = Math.min(lowLink[v.id], lowLink[w.id]);
               } else if (onStack.has(w)) {
                  lowLink[v.id] = Math.min(lowLink[v.id], indices[w.id]);
               }
            }
         }
      });
      
      if (lowLink[v.id] === indices[v.id]) {
         const component = [];
         let w;
         do {
            w = stack.pop();
            onStack.delete(w);
            component.push(w);
         } while (w !== v);
         components.push(component);
      }
   }
   
   nets.forEach(v => {
      // registers are _never_ part of a cycle because
      // they do not propagate in the same reaction
      if (!(v instanceof RegisterNet)) {
         if (indices[v.id] === undefined) {
            strongconnect(v);
         }
      }
   });
   
   return components;
}

/*---------------------------------------------------------------------*/
/*    findScc ...                                                      */
/*---------------------------------------------------------------------*/
function findScc(nets) {
   let sccs = tarjan(nets).filter(c => c.length > 1);
   
   if (sccs.length > 0) {
      sccs = sccs.sort((s1, s2) => s1.length > s2.length);
      
      const scc = sccs.find(s => s.length > 1);
      
      if (DEBUG) {
         console.error("# scc: ", sccs.length);
         console.error("scc=", scc.map(n => n.id).join(","));
      }
      
      return scc;
   } else {
      return false;
   }
}

/*---------------------------------------------------------------------*/
/*    disconnect ...                                                   */
/*---------------------------------------------------------------------*/
function disconnect(src, dst) {
   src.fanoutList = src.fanoutList.filter(fan => fan.net !== dst);
   dst.faninList = dst.faninList.filter(fan => fan.net !== src);
}

/*---------------------------------------------------------------------*/
/*    findCycle ...                                                    */
/*---------------------------------------------------------------------*/
function findCycle(nets, ignoredEdges) {
   const state = [];
   const parent = [];
   const ignored = [];
   
   function dfs(n) {
      state[n.id] = 1;
      
      for (const f of n.fanoutList) {
         if (!f.dependency && ignored[n.id].indexOf(f.net) < 0) {
            const d = f.net;
            
            if (state[d.id] === 0) {
               parent[d.id] = n;
               
               const cycle = dfs(d);
               
               if (cycle) {
                  return cycle;
               }
            } else if (state[d.id] === 1) {
               let cycle = [d];
               
               while (n !== d) {
                  cycle.push(n);
                  n = parent[n.id];
               }
               
               return cycle.reverse();
            }
         }
      }
      
      state[n.id] = 2;
   }
   
   nets.forEach(n => {
      if (!(n instanceof RegisterNet)) {
         state[n.id] = 0;
         parent[n.id] = undefined;
         ignored[n.id] = [];
      }
   });
   
   // mark the ignored edges
   ignoredEdges.forEach(({src, dst}) => {
      if (ignored[src.id]) {
         ignored[src.id].push(dst);
      }
   });
   
   for (const n of nets) {
      if (state[n.id] === 0) {
         const cycle = dfs(n);
         
         if (cycle) {
            return cycle;
         }
      }
   }
   
   return null;
}

/*---------------------------------------------------------------------*/
/*    debugCuts ...                                                    */
/*---------------------------------------------------------------------*/
function debugCuts(cuts) {
   if (DEBUG) {
      console.error(
         "cuts: ",
         cuts.map(c => `${c.src.id}->${c.dst.id}`).join(", "));
   }
   
   return cuts;
}


/*---------------------------------------------------------------------*/
/*    findCutsInLinearArrangement ...                                  */
/*---------------------------------------------------------------------*/
function findCutsInLinearArrangement(la) {
   const cuts = [];
   
   if (DEBUG) {
      console.error("findCutsinlineararrangement LA=", la.map(n => n.id).join(", "));
   }
   
// position of each net in the linear arrangement
   const pos = new Map(la.map((n, i) => [n, i]));

   for (let i = la.length - 1; i > 0; i--) {
      // remove all the backward edges in la (a net may have several
      // backward edges and each of them closes a cycle)
      la[i].fanoutList.forEach(fan => {
         if (pos.get(fan.net) < i) {
            cuts.push({ src: la[i], dst: fan.net, fan });
         }
      });
   }
   
   return debugCuts(cuts);
}

function findCutsInLinearArrangementORIG(la) {
   const cuts = [];
   
   if (DEBUG) {
      console.error("findCutsinlineararrangement LA=", la.map(n => n.id).join(", "));
   }
   
   for (let i = la.length - 1; i > 0; i--) {
      // remove all the backward edges in la
      const fan = la[i].fanoutList.find(({net}) => {
         for (let j = i - 1; j >= 0; j--) {
            if (la[j] === net) {
               return true;
            }
         }
      });
      
      if (fan) {
         cuts.push({ src: la[i], dst: fan.net, fan });
      }
   }
   
   return debugCuts(cuts);
}

/*---------------------------------------------------------------------*/
/*    oneByOne ...                                                     */
/*---------------------------------------------------------------------*/
function oneByOne(cycle, optimize) {
   // remove edges one by one until there are no more cycle
   let cuts = [];
   
   ret: for (const src of cycle) {
      for (const fan of src.fanoutList) {
         const dst = fan.net;
         
         if (cycle.indexOf(dst) >= 0) {
            cuts.push({ src, dst, fan });
            
            if (optimize && !findCycle(cycle, cuts)) {
               break ret;
            }
         }
      }
   }
   
   return cuts;
}

/*---------------------------------------------------------------------*/
/*    greedyFas ...                                                    */
/*---------------------------------------------------------------------*/
function greedyFas(cycle) {
   
   function findSink(G) {
      return G.find(v => v.fanoutListGreedyFas.length === 0);
   }

   function findSource(G) {
      return G.find(v => v.faninListGreedyFas.length === 0);
   }
   
   let G = [...cycle];
   let s1 = [];
   let s2 = [];

   G.forEach(v => {
      v.fanoutListGreedyFas =
         v.fanoutList.filter(f => G.indexOf(f.net) >= 0);
      v.faninListGreedyFas =
         v.faninList.filter(f => G.indexOf(f.net) >= 0);
      
      v.deltaGreedyFas =
         v.fanoutListGreedyFas.length - v.faninListGreedyFas.length;
   })
   
   while (G.length > 0) {
      let u;
      
      while (u = findSink(G)) {
         // u is a sink
         s2 = [u].concat(s2);
         u.fanoutListGreedyFas.forEach(({net}) => net.deltaGreedyFas++);
         
         G.forEach(v => {
            v.fanoutListGreedyFas =
               v.fanoutListGreedyFas.filter(f => f.net !== u);
         });
         G = G.filter(n => n !== u);
      }
      
      while (u = findSource(G)) {
         // u is a source
         s1.push(u);
         
         u.fanoutListGreedyFas.forEach(({net}) => net.deltaGreedyFas--);
         
         G = G.filter(n => n !== u);
      }

      if (G.length > 0) {
         // compute u such as delta(u) is maximum
         for (let i = 0, m =  Number.MIN_SAFE_INTEGER; i< G.length; i++) {
            if (G[i].deltaGreedyFas > m) { 
               u = G[i];
               m = G[i].deltaGreedyFas;
            }
         }

         s1.push(u);
         G = G.filter(n => n !== u);
         G.forEach(v => {
            v.fanoutListGreedyFas =
               v.fanoutListGreedyFas.filter(f => f.net !== u);
            v.faninListGreedyFas =
               v.faninListGreedyFas.filter(f => f.net !== u);
            v.deltaGreedyFas =
               v.fanoutListGreedyFas.length - v.faninListGreedyFas.length;
         });
      }
   }
   
   cycle.forEach(v => {
      delete v.fanoutListGreedyFas;
      delete v.faninListGreedyFas;
      delete v.deltaFGreedyFas;
   });
   
   return findCutsInLinearArrangement(s1.concat(s2));
}

/*---------------------------------------------------------------------*/
/*    kwikSort ...                                                     */
/*---------------------------------------------------------------------*/
function kwikSort(cycle) {
   
   function arc(A, i, p) {
      const n = A[i];
      const m = A[p];
      
      return n.fanoutList.find(({net}) => net === m);
   }
   
   function swap(A, i, j) {
      const n = A[i];
      A[i] = A[j];
      A[j] = n;
   }
   
   function kwik(A, lo, hi) {
      if (lo < hi) {
         let lt = lo;
         let gt = hi;
         let i = lo;
         let p = Math.floor((hi-lo)/2) + lo;
         let swapMade = false;
         
         while (i <= gt) {
            if (arc(A, i, p)) {
               swap(A, lt, i);
               swapMade = true;
               lt++;
               i++;
            } else if (arc(A, p, i)) {
               swap(A, i, gt);
               swapMade = true;
               gt--;
            } else {
               i++;
            }
         }
         
         if (kwik(A, lo, lt-1)) {
            kwik(A, lt, gt);
         }
         kwik(A, gt+1, hi);
         
         return swapMade;
      } else {
         return false;
      }
   }
   
   kwik(cycle, 0, cycle.length - 1);
   
   return findCutsInLinearArrangement(cycle);
}

/*---------------------------------------------------------------------*/
/*    kwikSortAilon ...                                                */
/*    -------------------------------------------------------------    */
/*    This algorithm seems wrong as it may "forget" nodes of the       */
/*    orignal cycle.                                                   */
/*---------------------------------------------------------------------*/
function kwikSortAilon(cycle) {
   
   function kwik(cycle) {
      if (cycle.length === 0) {
         return cycle;
      } else {
         let vl = [];
         let vr = [];
         let i = cycle[Math.floor(cycle.length / 2)];
         
         console.log("i=", i.id);
         
         cycle.forEach(j => {
            console.log("  j=", j.id, j.fanoutList.map(({net}) => net.id));
            if (j !== i) {
               if (j.fanoutList.find(({net}) => net === i)) {
                  vl = [j].concat(vl);
               } else if (i.fanoutList.find(({net}) => net === j)) {
                  vr = vr.concat([j]);
               }
            }
         });
         
         return kwik(vl).concat([i],kwik(vr));
      }
   }
   
   return findCutsInLinearArrangement(kwik(cycle));
}

/*---------------------------------------------------------------------*/
/*    minimumFeedbackEdgeSet ...                                       */
/*    -------------------------------------------------------------    */
/*    Returns a set of edges that break the cycle.                     */
/*---------------------------------------------------------------------*/
function minimumFeedbackEdgeSet(cycle, algorithm = false) {
   
   if (DEBUG) {
      console.error(algorithm, "scc=", cycle.map(n => n.id).join(", "));
   }
   
   switch (algorithm) {
      case "GreedyFAS": return greedyFas(cycle);
      case "KwikSort": return kwikSort(cycle);
      case "KwikSortAilon": return kwikSortAilon(cycle);
      case "OneByOne": return oneByOne(cycle, true);
      case "OneByOneNoOpt": return oneByOne(cycle, false);
      default: throw Error("unknown uncycle algorithm \"" + algorithm + "\"");
   }
}

/*---------------------------------------------------------------------*/
/*    duplicateAcyclicCircuit ...                                      */
/*---------------------------------------------------------------------*/
function duplicateAcyclicCircuit(cycle, connectOutputs) {
   
   const incycle = [];
   
   function duplicateNet(net) {
      if (!(incycle[net.id])) {
         return net;
      } else if (net.duplicate) {
         return net.duplicate;
      } else {
         if (net instanceof RegisterNet) {
            throw new TypeError("Illegal RegisterNet: " + net.id +
               " cycle: " + cycle.map(n=> n.id).join(","));
         }
         
         const dup = net.dup();
         
         net.duplicate = dup;
         dup.origin = net;
         
         if (DEBUG) {
            console.error(`  dup ${net.id} => ${dup.id} (${net.constructor.name} ${net.faninList.length})`);
         }
         
         net.fanoutList.forEach(fan => {
            if (incycle[fan.net.id] || connectOutputs) {
               const dtgt = duplicateNet(fan.net);
               
               if ((dtgt.faninList.length > 0)
                  && ((dtgt instanceof WireNet) || (dtgt instanceof RegisterNet))) {
                  const lg = dtgt.promoteAsLogicalGate();
                  dup.connectTo(lg, connType(fan));
               } else {
                  dup.connectTo(dtgt, connType(fan));
               }
            }
         });
         net.faninList.forEach(fan => {
            if (!(incycle[fan.net.id]) && !(fan.net instanceof BottomNet)) {
               if (DEBUG) {
                  console.error(`    ${fan.net.id} -> ${dup.id} (${connType(fan)})`);
               }

               if (!fan.dependency) {
                  // fan dependencies are automatically handled in the net duplication
                  fan.net.connectTo(dup, connType(fan));
               }
            }
         });
         
         if (DEBUG) {
            console.error("    in:", dup.faninList.map(f=> f.net.id),
                          "out:", dup.fanoutList.map(f=> f.net.id));
         }

         return dup;
      }
   }
   
   // mark all the nets in the cycle to avoid copying the nets
   // that are not in any cycle
   cycle.forEach(n => incycle[n.id] = true);
   cycle.forEach(n => n.duplicate = undefined);

   if (DEBUG) {
      console.error("== copying cycle:", cycle.map(n => n.id));
   }
   
   return cycle.map(duplicateNet);
}

/*---------------------------------------------------------------------*/
/*    cutEdges ...                                                     */
/*---------------------------------------------------------------------*/
function cutEdges(cycle, edges) {
   // remove all the edges from the graph to produce an acyclic graph
   edges.forEach(e => disconnect(e.src, e.dst));
}

/*---------------------------------------------------------------------*/
/*    pointGraph ...                                                   */
/*    -------------------------------------------------------------    */
/*    The points are the sources of the cut edges. In a copy, point    */
/*    J depends on point K when a cut edge from K enters the copy at   */
/*    a net from which the source of J is reachable. Returns the       */
/*    successors of each point.                                        */
/*---------------------------------------------------------------------*/
function pointGraph(points, edges, index, incycle) {
   const reach = new Map();
   const succs = points.map(() => new Set());

   edges.forEach(({src, dst}) => {
      if (!reach.has(dst)) {
         const seen = new Set([dst]);
         const work = [dst];

         while (work.length > 0) {
            work.pop().fanoutList.forEach(({net}) => {
               if (incycle.has(net) && !seen.has(net)) {
                  seen.add(net);
                  work.push(net);
               }
            });
         }
         reach.set(dst, [...seen].filter(n => index.has(n)).map(n => index.get(n)));
      }
      reach.get(dst).forEach(j => succs[index.get(src)].add(j));
   });

   return succs;
}

/*---------------------------------------------------------------------*/
/*    longestPaths ...                                                 */
/*    -------------------------------------------------------------    */
/*    For each point of ACTIVE, an upper bound of the number of        */
/*    points of the longest simple path starting from it in the        */
/*    point graph restricted to ACTIVE: a path can go through all      */
/*    the points of each strongly connected component it enters.      */
/*---------------------------------------------------------------------*/
function longestPaths(active, succs) {
   const comp = new Map();
   const comps = [];
   const low = new Map();
   const stack = [];
   let index = 0;

   function strongconnect(v) {
      const i = index++;
      low.set(v, i);
      comp.set(v, -1 - i);
      stack.push(v);
      succs[v].forEach(w => {
         if (active.has(w)) {
            if (!comp.has(w)) {
               strongconnect(w);
               low.set(v, Math.min(low.get(v), low.get(w)));
            } else if (comp.get(w) < 0) {
               low.set(v, Math.min(low.get(v), -1 - comp.get(w)));
            }
         }
      });
      if (low.get(v) === i) {
         const c = [];
         let w;
         do {
            w = stack.pop();
            comp.set(w, comps.length);
            c.push(w);
         } while (w !== v);
         comps.push(c);
      }
   }

   active.forEach(v => comp.has(v) || strongconnect(v));

   // components are found in reverse topological order
   const lp = comps.map(c => c.length);
   comps.forEach((c, i) => {
      c.forEach(v => succs[v].forEach(w => {
         if (active.has(w) && comp.get(w) !== i) {
            lp[i] = Math.max(lp[i], c.length + lp[comp.get(w)]);
         }
      }));
   });

   return v => lp[comp.get(v)];
}

/*---------------------------------------------------------------------*/
/*    unroll ...                                                       */
/*    -------------------------------------------------------------    */
/*    Generate copies of the acyclic graph. The points are the         */
/*    sources of the cut edges, and the vector x[s] of their values    */
/*    in copy s-1 feeds copy s. x[0] is bottom and x[s+1] = F(x[s]),   */
/*    for a monotone F in the 3-valued semantics (see sat.js): each    */
/*    step can only turn bottom points into true or false points.      */
/*    The unrolling stops at the least fixpoint of F.                  */
/*                                                                     */
/*    At step s, a point is either:                                    */
/*      - changed: x[s] can differ from x[s-1] (proved otherwise by    */
/*        the solver, or because no point it depends on changed at     */
/*        step s-1);                                                   */
/*      - final: x[s] is the value of the fixpoint, because x[s]       */
/*        cannot be bottom (solver), or because all the points it      */
/*        depends on are final at step s-1.                            */
/*    A change at step s+1 needs a change of a point it depends on     */
/*    at step s, and a point changes at most once, so the changes      */
/*    after step s follow a simple path of non-final points, starting  */
/*    from a successor of a changed point. The fixpoint is reached     */
/*    after the longest of these paths, so no change means that       */
/*    x[s] is the fixpoint.                                            */
/*    The changed points are the only ones that feed the next copy     */
/*    with new nets, the others keep their previous net.               */
/*---------------------------------------------------------------------*/
function unroll(mach, edges, cycle) {
   const incycle = new Set(cycle);
   const bottom = getBottomNet(mach);
   const copies = [];
   const std = net => ({ net, type: FAN.STD });

   // the net constructors may connect the cycle to the copies
   const duplicate = connectOutputs => {
      const copy = duplicateAcyclicCircuit(cycle, connectOutputs);
      copy.forEach(n => n.faninList.filter(f => incycle.has(f.net))
         .forEach(f => disconnect(f.net, n)));
      return new Map(copy.map(n => [n.origin, n]));
   };

   // the last copy is created first, before the unrolling adds
   // edges from the cycle to the copies
   const final = duplicate(true);
   const points = [...new Set(edges.map(e => e.src))];
   const index = new Map(points.map((p, j) => [p, j]));
   const succs = pointGraph(points, edges, index, incycle);
   const preds = points.map(() => []);
   const cur = points.map(() => bottom);   // nets holding x[s]

   succs.forEach((s, k) => s.forEach(j => preds[j].push(k)));
   
   const connect = (copy, cur) => edges.forEach(({src, dst, fan}) => {
      const ddst = copy.get(dst);

      if (!ddst) {
         throw new TypeError(`Cannot find copy of ${dst.id}`);
      }
      cur[index.get(src)].connectTo(ddst, connType(fan));
   });

   // copy 0 is the cycle, fed by bottom
   connect(new Map(cycle.map(n => [n, n])), cur);

   const sat = new CircuitSat();
   let active = new Set(points.keys());
   let changed = new Set(points.keys());  // x[0] to x[1], all can change
   let deadline = Infinity;
   let xs = p => p;                       // the nets computing x[s]
   let queries = 0;
   let copy;

   for (let s = 1; ; s++) {
      const before = active;
      const now = new Set();

      active = new Set(before);
      before.forEach(j => {
         if (preds[j].some(k => changed.has(k))) {
            const x = xs(points[j]);

            queries++;
            if (sat.mayChange(std(cur[j]), std(x))) {
               cur[j] = x;
               now.add(j);
               queries++;
               if (!sat.canBeBottom(std(x))) {
                  active.delete(j);
               }
            }
         }
         if (preds[j].every(k => !before.has(k))) {
            active.delete(j);
         }
      });
      
      changed = now;
      
      const longest = longestPaths(active, succs);
      let rest = 0;
      
      // the path starts with a changed point, so it cannot come back
      changed.forEach(k => {
         if (active.has(k)) {
            rest = Math.max(rest, longest(k) - 1);
         } else {
            succs[k].forEach(j => active.has(j) && (rest = Math.max(rest, longest(j))));
         }
      });
      deadline = Math.min(deadline, s + rest);

      if (s >= deadline) {
         connect(final, cur);
         copies.push([...final.values()]);

         if (STATS) {
            console.error("unroll: points=", points.length,
                          "steps=", s, "queries=", queries);
         }
         return copies;
      }
      
      copy = duplicate(false);
      connect(copy, cur);
      copies.push([...copy.values()]);

      const m = copy;
      xs = p => m.get(p);
   }
}

/*---------------------------------------------------------------------*/
/*    unaction ...                                                     */
/*    -------------------------------------------------------------    */
/*    Replace action/signals nets with logical nets (in the replicas). */
/*---------------------------------------------------------------------*/
function unaction(nets, sigp) {
   return nets.forEach(n => {
      if ((n instanceof TestExpressionNet) || (n instanceof ActionNet)) {
         // Actions and test expressions must be evaluated at most once during
	 // the reaction. This is implemented by forcing all the replicas
	 // to share a unique cache
	 if (n.origin) {
            n.cache = n.origin.cache;
	 }
      } else if (sigp && (n instanceof SignalNet && n.accessibility === ast.LOCAL)) {
         const m = new LogicalNet(n.astNode, n.debugName + "!", n.lvl, n.neutral);
         const fin = n.faninList;
         const fout = n.fanoutList;
         
         n.neutral = false;
         m.maybeBottom = true;
         
         if (DEBUG) {
            console.error("**** unaction", n.id, n.constructor.name, n.signal?.name, "=>", m.id);
         }
         
         fin.forEach(fan => {
            disconnect(fan.net, n);
            fan.net.connectTo(m, fan.dependency ? FAN.STD : connType(fan));
         });
         
         fout.forEach(fan => {
            disconnect(n, fan.net);
            m.connectTo(fan.net, connType(fan));
         });
      }
   });
}

/*---------------------------------------------------------------------*/
/*    reconnect ...                                                    */
/*---------------------------------------------------------------------*/
function reconnect(mach, edges, cycle) {
   const incycle = [];
   cycle.forEach(n => incycle[n.id] = true);
   
   const copies = unroll(mach, edges, cycle);
   const incopy = new Set(copies.flat());
   
   // remove the out edges of the nodes of the cycle
   // to the others part of the original graph
   cycle.forEach(n => {
      if (DEBUG) {
         console.error("RECONN.beg", n.id, n.faninList.map(f => f.net.id));
      }
      
      n.fanoutList = n.fanoutList.filter(fan => {
         if (incycle[fan.net.id] || incopy.has(fan.net)) {
            return true;
         } else {
            disconnect(n, fan.net);
            return false;
         }
      });
   });
   
   // mark that all the nets but those of the last copy
   // can be bottom at the end of the reaction
   cycle.forEach(n => n.maybeBottom = true);
   for (let i = 0; i < copies.length - 1; i++) {
      copies[i].forEach(n => n.maybeBottom = true);
   }
   
   // connect the last copies to the output signal of the machines
   copies[copies.length - 1].forEach(n => {
      const o = n.origin;
      
      if ((o instanceof SignalNet) && o.signal.netSigList) {
         o.signal.netSigList[0] = n;
         if (DEBUG) {
            console.error("RECONN.out n=" + n.id, n.constructor.name,
                          "o=" + o.id, o.constructor.name,
                          "sig=" + o.signal.name);
         }
      }
   });
   
   if (DEBUG) {
      cycle.forEach(n => {
         console.error("RECONN.end", n.id, n.faninList.map(f => f.net.id));
      });
   }
   
   return copies;
}

/*---------------------------------------------------------------------*/
/*    uncycleAuto ...                                                  */
/*---------------------------------------------------------------------*/
function uncycleAuto(machine) {
   // tarjan returns the sccs in reverse topological order, uncycle the
   // upstream ones first so that the fanins of an scc are acyclic (see unroll)
   let sccs = tarjan(machine.nets).filter(c => c.length > 1).reverse();
   
   if (DEBUG) {
      console.error("#nets:", machine.nets.length, "#scc:", sccs.length);
   }
   
   sccs.forEach(scc => {
      const cuts = minimumFeedbackEdgeSet(scc, MFES);
      cutEdges(scc, cuts);
      const copies = reconnect(machine, cuts, scc);
      
      if (STATS) {
         console.error("uncycle: scc size=", scc.length,
                       "cuts=", cuts.length, "copies=", copies.length);
      }
      
      if (DEBUG) {
         console.error("scc=", scc.map(n => n.id));
         if (findCycle(copies[copies.length - 1], [])) {
            console.error("last copy cycle=", findCycle(copies[copies.length - 1], []).map(n => n.id));
            throw new TypeError("Find cycle in last copy...");
         }
      }
      
      unaction(scc, true);
      for (let i = 0; i < copies.length - 1; i++) {
         unaction(copies[i], true);
      }
      unaction(copies[copies.length - 1], false);
   });
}

/*---------------------------------------------------------------------*/
/*    uncycleUser ...                                                  */
/*---------------------------------------------------------------------*/
function uncycleUser(machine, cycle) {
   const cuts = cycle.map(scc => minimumFeedbackEdgeSet(scc, MFES)).flat();
   const cycles = [... new Set(cuts.map(({src, dst}) => [src, dst]).flat())];
   cutEdges(cycles, cuts);
   const copies = reconnect(machine, cuts, cycles);
   
   if (DEBUG) {
      console.error("cycles=", cycles.map(n => n.id));
   }
   
   unaction(cycles, true);
   for (let i = 0; i < copies.length - 1; i++) {
      unaction(copies[i], false);
   }
}

/*---------------------------------------------------------------------*/
/*    normalizeCircuit ...                                             */
/*    -------------------------------------------------------------    */
/*    The standard HipHop compiler may have connected two nodes        */
/*    with two edgets, for instance when compiling expressions         */
/*    such as: X <- Y || !Y                                            */
/*                                                                     */
/*    The graph algorithms needed for the cycle removal are unable     */
/*    to cope with nodes connected by two edges. Then, the             */
/*    normalizeCircuit insert a "dummy" node for the second edge.      */
/*---------------------------------------------------------------------*/
function normalizeCircuit(nets) {
   
   function normalizeNet(n) {
      let keep;
      
      do {
         keep = false;
         n.fanoutList.forEach((f, i) => {
            const j = n.fanoutList.findLastIndex(g => g.net === f.net);
            
            if (i < j) {
               // j is the index of a double edges
               const fan = n.fanoutList[j];
               keep = true;

               if (DEBUG) {
                  console.error(">>> NORM n=" + n.id, i, j, n.fanoutList.map(f => { return {id: f.net.id, pol: f.polarity, dep: f.dependency}}));
               }

               n.fanoutList = n.fanoutList.filter(f => f !== fan);
               fan.net.faninList = fan.net.faninList.filter(f => f !== fan.antagonist);
               
               // redirect n->tgt.net to n->tmp->tgt.net
               const tmp = makeOr(n.astNode, n.debugName + "'", n.lvl, n.ctor);
               n.connectTo(tmp, connType(fan));
               tmp.connectTo(fan.net, FAN.STD);

               if (DEBUG) {
                  console.error("NORMALIZE n=" + n.id, "ntgt=" + fan.net.id, "tmp=" + tmp.id);
                  console.error("<<< NORM n=" + n.id, i, j, n.fanoutList.map(f => { return {id: f.net.id, pol: f.polarity, dep: f.dependency}}));
               }
            }
         })
      } while (keep)
   }

   nets.forEach(normalizeNet);
}

/*---------------------------------------------------------------------*/
/*    removeDeadNets ...                                               */
/*    -------------------------------------------------------------    */
/*    The cycle removal leaves dead gates behind (e.g., the copy       */
/*    computing the values of a fixpoint, see unroll). Remove the      */
/*    logical gates with no fanout, until no more can be removed.      */
/*---------------------------------------------------------------------*/
function removeDeadNets(machine) {
   const dead = n => n.fanoutList.length === 0 && n.sweepable && !n.sweeped
      && Object.getPrototypeOf(n) === LogicalNet.prototype;
   const work = machine.nets.filter(dead);
   
   while (work.length > 0) {
      const n = work.pop();
      
      if (dead(n)) {
         const fanins = n.faninList.map(f => f.net);
         
         n.sweeped = true;
         fanins.forEach(m => disconnect(m, n));
         fanins.forEach(m => dead(m) && work.push(m));
      }
   }
   
   machine.nets = machine.nets.filter(n => !n.sweeped);
}

/*---------------------------------------------------------------------*/
/*    uncycle ...                                                      */
/*---------------------------------------------------------------------*/
function uncycle(machine) {
   const uncyclestart = Date.now();
   const length = machine.nets.length;
   
   const unets = config.Process.env.HIPHOP_UNCYCLE_NETS?.split(",")
      .map(s => parseInt(s.trim()));

   normalizeCircuit(machine.nets);

   if (unets) {
      uncycleUser(machine, unets);
   } else {
      uncycleAuto(machine);
   }
   
   if (machine.sweep !== 0) {
      removeDeadNets(machine);
   }
   
   machine.nets = machine.nets.filter(n => {
      if (n.neutral !== false || n.faninList.length > 0 || n.fanoutList.length > 0) {
         return true;
      } else {
         if (DEBUG) {
            console.error("FILTER out:", n.id,
                          n.constructor.name, n.signal?.name);
         }
         n.sweeped = true;
         return false;
      }
   });

   sweep.sweep(machine);

   if (machine.dumpNets) {
      machine.dumpNets(machine, true, ".nets~.json");
   }
   
   machine.status.uncycle = {
      status: "success",
      growthFactor: machine.nets.length / length,
      sizeBefore: length,
      sizeAfter: machine.nets.length,
      time: Date.now() - uncyclestart
   }
   
   if (STATS) {
      if (machine.nets.length > length) {
         const fname = machine.ast.loc.filename;
         const i = fname.lastIndexOf("/");
         
         console.error(fname.substring(i+1),
                       ": uncycle size before=",
                       length, "size after=", machine.nets.length);
      }
   }
   
   return machine;
}
