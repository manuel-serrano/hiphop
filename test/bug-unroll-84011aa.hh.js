#!/bin/env -S node --enable-source-maps --no-warnings --loader @hop/hiphop/lib/hiphop-loader.mjs
import * as hh from "@hop/hiphop";

const events = [{I: true}, {I: true}];

const prg = hiphop module() {
   inout I;
   loop {
      abort {
         yield;
      } when immediate (I.now)
      fork {
         yield;
      } par {
         yield;
      }
   }
}

export const mach = new hh.ReactiveMachine(prg, { reincarnation: false });
mach.outbuf = "";

try {
   events.forEach((e, i) => {
      mach.outbuf += (mach.name() + '[' + i + ']: '
         + JSON.stringify(mach.reactDebug(e)) + '\n')
   });
} finally {
   if (process.env.HIPHOP_TEST) {
      console.log(mach.outbuf);
   }
}
