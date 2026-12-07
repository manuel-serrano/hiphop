"use @hop/hiphop";
"use strict";
"use hopscript";

import * as hh from "@hop/hiphop";

hiphop module prg() {
   out O;
   signal L;

   fork {
      loop {
	 emit L();
	 yield;
      }
   } par {
      loop {
	 await immediate(L.now);
	 emit O();
      }
   }
}

export let mach = {};
mach.outbuf = "";

try {
   mach = new hh.ReactiveMachine(prg, { name: "sync-err", verbose: -1});
   mach.outbuf = "";

   try {
      mach.react();
      mach.react();
      mach.react();
      mach.react();
   } catch( e ) {
      mach.outbuf += "error!" + "\n";
   }
} catch (e) {
   const dummy = hiphop module() { };
   mach = new hh.ReactiveMachine(dummy);
   mach.outbuf = "error!" + "\n";
}
