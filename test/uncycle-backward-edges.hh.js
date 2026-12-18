#!/bin/env -S node --enable-source-maps --no-warnings --loader @hop/hiphop/lib/hiphop-loader.mjs
// Cycle removal must cut ALL the backward edges of the linear arrangement
// computed by the feedback-edge-set heuristics (GreedyFAS/KwikSort).  When a
// net has several backward edges, cutting only the first one leaves cycles
// in the "uncycled" circuit, which then fails the native compilation.
//
// The program is the F;G vs G;F example on 3-bit words:
//    Y = C ? G(F(X)) : F(G(X))   with F(x) = x + 1, G(x) = 3 * rev(x)
// F and G occur once, connected through a C-controlled multiplexer.
import * as hh from "@hop/hiphop";

const prg = hiphop module() {
   in C; in X0, X1, X2;
   out Y0, Y1, Y2;
   signal FI0, FI1, FI2, FO0, FO1, FO2, FK1, FK2;
   signal GI0, GI1, GI2, GO0, GO1, GO2, GK2;

   loop {
      fork {
	 // F(x) = x + 1
	 if (!FI0.now) emit FO0();
      } par {
	 if (FI0.now) emit FK1();
      } par {
	 if (FI1.now) { if (!FK1.now) emit FO1(); } else { if (FK1.now) emit FO1(); }
      } par {
	 if (FI1.now) { if (FK1.now) emit FK2(); }
      } par {
	 if (FI2.now) { if (!FK2.now) emit FO2(); } else { if (FK2.now) emit FO2(); }
      } par {
	 // G(x) = 3 * rev(x)
	 if (GI2.now) emit GO0();
      } par {
	 if (GI1.now) { if (!GI2.now) emit GO1(); } else { if (GI2.now) emit GO1(); }
      } par {
	 if (GI1.now) { if (GI2.now) emit GK2(); }
      } par {
	 if (GI0.now) {
	    if (GI1.now) { if (GK2.now) emit GO2(); } else { if (!GK2.now) emit GO2(); }
	 } else {
	    if (GI1.now) { if (!GK2.now) emit GO2(); } else { if (GK2.now) emit GO2(); }
	 }
      } par {
	 // routing: F;G or G;F
	 if (C.now) {
	    fork { if (X0.now) emit FI0(); } par { if (X1.now) emit FI1(); } par { if (X2.now) emit FI2(); }
	    par { if (FO0.now) emit GI0(); } par { if (FO1.now) emit GI1(); } par { if (FO2.now) emit GI2(); }
	    par { if (GO0.now) emit Y0(); } par { if (GO1.now) emit Y1(); } par { if (GO2.now) emit Y2(); }
	 } else {
	    fork { if (X0.now) emit GI0(); } par { if (X1.now) emit GI1(); } par { if (X2.now) emit GI2(); }
	    par { if (GO0.now) emit FI0(); } par { if (GO1.now) emit FI1(); } par { if (GO2.now) emit FI2(); }
	    par { if (FO0.now) emit Y0(); } par { if (FO1.now) emit Y1(); } par { if (FO2.now) emit Y2(); }
	 }
      }
      yield;
   }
}

export const mach = new hh.ReactiveMachine(prg, {
   name: "uncycle-backward-edges",
   uncycle: true, native: true, reincarnation: false
});
mach.outbuf = "";

for (const c of [false, true]) {
   for (let x = 0; x < 8; x++) {
      const inputs = { C: c, X0: !!(x & 1), X1: !!(x & 2), X2: !!(x & 4) };
      Object.keys(inputs).forEach(k => { if (!inputs[k]) delete inputs[k]; });
      mach.react(inputs);
      const y = (mach.signals.Y0.now ? 1 : 0)
	 + (mach.signals.Y1.now ? 2 : 0)
	 + (mach.signals.Y2.now ? 4 : 0);
      mach.outbuf += `C=${c ? 1 : 0} X=${x} Y=${y}\n`;
   }
}
