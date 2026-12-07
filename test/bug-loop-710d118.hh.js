import * as hh from "@hop/hiphop";

export let mach = undefined;

// Two loops nested in a fork, i.e., at incarnation level 1, compiled
// without the static loop-safety check (loopSafe: false). The dynamic
// instantaneous-loop check must not fire on the loop whose body
// always pauses, and it must fire on the loop whose body terminates
// instantaneously (Berry, Constructive Semantics of Pure Esterel, 13.4).
const safe = hiphop module() {
   fork {
      loop {
         yield;
      }
   }
}

const unsafe = hiphop module() {
   fork {
      loop {
         ;
      }
   }
}

function run(name, m) {
   for (let i = 0; i < 3; i++) {
      try {
         m.react({});
         mach.outbuf += `${name}[${i}]: ok\n`;
      } catch (e) {
         mach.outbuf += `${name}[${i}]: `
            + (e.message.startsWith("Instantaneous loop")
               ? "instantaneous loop" : "error") + "\n";
         return;
      }
   }
}

const opts = {
   loopSafe: false, compiler: "new", reincarnation: true, verbose: 0 };

mach = new hh.ReactiveMachine(safe, opts);
mach.outbuf = "";

run("safe", mach);
const outbuf = mach.outbuf;

mach = new hh.ReactiveMachine(unsafe, opts);
mach.outbuf = outbuf;

run("unsafe", mach);

if (process.env.HIPHOP_TEST) {
   console.log(mach.name() + "...");
   console.log(mach.outbuf);
}



