/*=====================================================================*/
/*    serrano/prgm/project/hiphop/hiphop/benchmark/benchmark.mjs       */
/*    -------------------------------------------------------------    */
/*    Author      :  manuel serrano                                    */
/*    Creation    :  Thu Dec 17 10:48:56 2026                          */
/*    Last change :  Thu Dec 17 13:33:02 2026 (serrano)                */
/*    Copyright   :  2026 manuel serrano                               */
/*    -------------------------------------------------------------    */
/*    benchmark harness for HipHop                                     */
/*=====================================================================*/
import { performance } from "node:perf_hooks";

export { Chronometer, bench, mergeResults, report, paddingL, paddingR };

/*---------------------------------------------------------------------*/
/*    Chronometer ...                                                  */
/*---------------------------------------------------------------------*/
class Chronometer {
   #elapsed = 0;
   #count = 0;
   #name;
   
   constructor(name) {
      this.#name = name;
   }

   result() {
      return {
         name: this.#name,
         elapsed: this.#elapsed,
         count: this.#count
      }
   }
   
   run(proc, ...args) {
      this.#count++;

      const start = performance.now();
      const res = proc(...args);
      const end = performance.now();

      this.#elapsed = (end - start);
      return res;
   }
   
   reset() {
      this.elapsed = 0;
   }
}

/*---------------------------------------------------------------------*/
/*    bench ...                                                        */
/*---------------------------------------------------------------------*/
function bench(mkPrgm, mkMach, run) {
   const prgmChrono = new Chronometer("prgm");
   const machChrono = new Chronometer("machine");
   const reactChrono = new Chronometer("react");

   const prgm = prgmChrono.run(mkPrgm);
   const mach = machChrono.run(mkMach, prgm);
   const react = reactChrono.run(run, mach);

   return {
      prgm: prgmChrono.result(),
      mach: machChrono.result(),
      react: reactChrono.result(),
      gates: { length: mach.nets.length },
      output: mach.outbuf
   }
}

/*---------------------------------------------------------------------*/
/*    mergeResults ...                                                 */
/*---------------------------------------------------------------------*/
function mergeResults(r1, r2) {
   const merge = {};
   
   for (let k of Object.keys(r1)) {
      const o = {};
      
      for (let l of Object.keys(r1[k])) {
         o[l] = r1[k][l] + r2[k][l];
      }

      merge[k] = o;
   }

   return merge;
}

/*---------------------------------------------------------------------*/
/*    paddingL ...                                                     */
/*---------------------------------------------------------------------*/
function paddingL(str, padding) {
   if (str.length < padding) {
      return " ".repeat(padding - str.length) + str;
   } else {
      return str;
   }
}
      
/*---------------------------------------------------------------------*/
/*    paddingR ...                                                     */
/*---------------------------------------------------------------------*/
function paddingR(str, padding) {
   if (str.length < padding) {
      return str + " ".repeat(padding - str.length);
   } else {
      return str;
   }
}
      
/*---------------------------------------------------------------------*/
/*    report ...                                                       */
/*---------------------------------------------------------------------*/
function report(res) {
   return "prgm: " + paddingR(res.prgm.elapsed.toFixed(2), 8)
      + " mach: " + paddingR(res.mach.elapsed.toFixed(2), 8)
      + " react: " + paddingR(res.react.elapsed.toFixed(2), 8)
      + " size: " + paddingR(res.gates.length, 8);
}

