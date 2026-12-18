/*=====================================================================*/
/*    hiphop/lib/minisat-budget.js                                     */
/*    -------------------------------------------------------------    */
/*    The MiniSat of logic-solver with a conflict budget.              */
/*                                                                     */
/*    logic-solver runs MiniSat compiled to asm.js, and only exports   */
/*    a solveAssuming that switches the budgets off (budgetOff is      */
/*    inlined) and reports l_Undef as unsatisfiable. This module      */
/*    loads the same code with one more exported function,             */
/*    _solveLimited(v, n), a copy of _solveAssuming that sets the      */
/*    conflict budget to the current number of conflicts + n and      */
/*    returns the lbool of the search: 0 (true), 1 (false) or 2        */
/*    (undef, the budget is exhausted). The patched code is installed  */
/*    in the require cache, in place of logic-solver's minisat.js,     */
/*    before logic-solver is loaded, so that every Logic.Solver uses   */
/*    it.                                                              */
/*                                                                     */
/*    The patch depends on the exact build of minisat.js. If it does  */
/*    not apply, the original code is used and budgets are ignored.    */
/*=====================================================================*/
"use strict";

import { createRequire } from "module";
import { readFileSync } from "fs";
import { dirname, join } from "path";

const require = createRequire(import.meta.url);
const dir = dirname(require.resolve("logic-solver"));
const path = join(dir, "minisat.js");

// address of the pointer to the Minisat::Solver object, and offsets
// in that object, of this build (see search())
const SOLVER = 3856;
const CONFLICTS = 192;        // uint64_t conflicts
const BUDGET = 664;           // int64_t conflict_budget

// the solveAssuming of this build
const SOLVE_ASSUMING_RE = /function (\w+)\(b\)\{b=b\|0;var d=0,e=0,f=0,g=0,h=0,j=0;(.*?)j=b\+664\|0;c\[j\+0>>2\]=-1;c\[j\+4>>2\]=-1;(c\[j\+8>>2\]=-1;c\[j\+12>>2\]=-1;ld\(f,b\+304\|0\);Bc\(h,b,1,0\);)b=\(a\[h>>0\]\|0\)==0;(.*?)\}function /;

function patch(src) {
   const m = src.match(SOLVE_ASSUMING_RE);

   if (!m || CONFLICTS !== 192 || BUDGET !== 664) {
      return null;
   }

   const [all, name, prologue, call, epilogue] = m;
   const limited =
      `function ${name}L(b,n){b=b|0;n=n|0;var d=0,e=0,f=0,g=0,h=0,j=0,k=0;`
      + prologue
      + `j=b+${BUDGET}|0;k=(c[b+${CONFLICTS}>>2]|0)+n|0;c[j+0>>2]=k;`
      + `c[j+4>>2]=(c[b+${CONFLICTS + 4}>>2]|0)+((k>>>0)<(n>>>0)|0)|0;`
      + call
      + `b=a[h>>0]|0;`
      + epilogue + "}";
   const exp = `_solveAssuming:${name},`;
   const wire = `_solveAssuming=Module["_solveAssuming"]=asm["_solveAssuming"];`;

   if (src.split(exp).length !== 2 || src.split(wire).length !== 2) {
      return null;
   }

   return src
      .replace(all, all.replace(/function $/, "") + limited + "function ")
      .replace(exp, exp + `_solveLimited:${name}L,`)
      .replace(wire, wire + `Module["_solveLimited"]=asm["_solveLimited"];`);
}

export let limited = false;

// the low word of the number of conflicts of the solver of the
// emscripten module C
export function conflicts(C) {
   return C.getValue(C.getValue(SOLVER, "i32") + CONFLICTS, "i32");
}

export function install() {
   if (require.cache[path]) {
      return limited;
   }

   const out = patch(readFileSync(path, "utf8"));

   if (out) {
      const module = { exports: {} };
      new Function("module", "exports", out)(module, module.exports);
      require.cache[path] = {
         id: path, filename: path, loaded: true, exports: module.exports
      };
      limited = true;
   }
   return limited;
}
