#!/bin/env -S node --enable-source-maps --no-warnings --loader @hop/hiphop/lib/hiphop-loader.mjs
"use @hop/hiphop"
"use hopscript"

function plus( x, y ) { return x+y };

import * as hh from "@hop/hiphop";

hiphop module prg() {
   in I; in R; out O = 0;
   loop {
      abort {
	 await (I.now);
	 emit O(plus(O.preval, 1));
	 yield;
      } when (R.now)
   }
}

export const mach = new hh.ReactiveMachine(prg, "Incr");

if (process.env.HIPHOP_TEST) {
   console.log(mach.name() + "...");
   console.log(mach.outbuf);
}
