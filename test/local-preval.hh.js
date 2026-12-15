import * as hh from "@hop/hiphop";

// In the first instant, .preval of a local signal declared with an
// initial value must be that initial value, whether the machine runs
// natively compiled code or the interpreter.

// A counter held in a local signal: o is 0, 1, 2, ...
hiphop module counter() {
   out o;
   signal s = 0;
   loop {
      emit o(s.preval);
      emit s(s.preval + 1);
      yield;
   }
}

// The same counter beside a static cycle between a and b, which the test
// on k breaks in every instant. Native compilation rejects the cyclic
// netlist, so this machine falls back to the interpreter.
hiphop module cyclic() {
   out o;
   signal a, b;
   signal k = 0;
   signal s = 0;
   fork {
      if (k.nowval === 0) { emit a(); } else { if (b.now) { emit a(); } }
   } par {
      if (k.nowval === 1) { emit b(); } else { if (a.now) { emit b(); } }
   } par {
      loop {
         emit o(s.preval);
         emit s(s.preval + 1);
         yield;
      }
   }
}

function run(label, m) {
   const vals = [];
   m.addEventListener("o", evt => vals.push(evt.nowval));
   m.react();
   m.react();
   m.react();
   return label + ": " + vals.join(" ") + "\n";
}

export const mach = new hh.ReactiveMachine(counter, { native: "auto" });
mach.outbuf = run("native", mach)
   + run("interpreted", new hh.ReactiveMachine(counter, { native: "none" }))
   + run("cyclic", new hh.ReactiveMachine(cyclic));
