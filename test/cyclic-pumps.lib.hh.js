// Pump station duty/standby controller.
//
// N pumps feed a common header. The demand input says how many pumps
// must run (0..3). Pumps are taken in a ring order starting at the lead
// pump, which rotates (wear leveling) when the operator asks for it.
// Faulty pumps are skipped, and the next healthy pumps in the ring take
// over. If not enough healthy pumps exist, a shortage alarm is raised.
//
// The ring order makes the circuit cyclic: whether pump i runs depends on
// how many pumps before it in the ring run, and "before" wraps around.
// At run time the ring is cut at the lead pump, so the program is
// constructive.
import * as hh from "@hop/hiphop";

const K = 3;   // maximal demand

export function make(N, opts = {}) {
   const run = i => `run${i}`;
   const fault = i => `fault${i}`;
   const cnt = (k, i) => `c${k}_${i}`;   // at least k pumps from lead to i run
   const prev = i => (i - 1 + N) % N;
   const iota = n => Array.from({ length: n }, (_, i) => i);
   const S = { lead: 0, hours: iota(N).map(() => 0) };

   const node = i => hiphop {
      if (S.lead === i) {
         fork {
            if (!this[fault(i)].now) { if (this.demand.nowval > 0) emit ${run(i)}(); }
         } par {
            if (this[run(i)].now) emit ${cnt(1, i)}();
         }
      } else {
         fork {
            if (!this[fault(i)].now) {
               if (this.demand.nowval === 1) {
                  if (!this[cnt(1, prev(i))].now) emit ${run(i)}();
               } else if (this.demand.nowval === 2) {
                  if (!this[cnt(2, prev(i))].now) emit ${run(i)}();
               } else if (this.demand.nowval >= 3) {
                  if (!this[cnt(3, prev(i))].now) emit ${run(i)}();
               }
            }
         } par {
            if (this[cnt(1, prev(i))].now) emit ${cnt(1, i)}();
         } par {
            if (this[run(i)].now) emit ${cnt(1, i)}();
         } par {
            if (this[cnt(2, prev(i))].now) emit ${cnt(2, i)}();
         } par {
            if (this[cnt(1, prev(i))].now) { if (this[run(i)].now) emit ${cnt(2, i)}(); }
         } par {
            if (this[cnt(3, prev(i))].now) emit ${cnt(3, i)}();
         } par {
            if (this[cnt(2, prev(i))].now) { if (this[run(i)].now) emit ${cnt(3, i)}(); }
         }
      }
   };

   // the last pump of the ring (just before the lead) knows the total
   const alarm = i => hiphop {
      if (S.lead === (i + 1) % N) {
         if (this.demand.nowval === 1) {
            if (!this[cnt(1, i)].now) emit shortage();
         } else if (this.demand.nowval === 2) {
            if (!this[cnt(2, i)].now) emit shortage();
         } else if (this.demand.nowval >= 3) {
            if (!this[cnt(3, i)].now) emit shortage();
         }
      }
   };

   const count = i => hiphop {
      if (this[run(i)].now) host { S.hours[i]++; }
   };

   const prg = hiphop module() {
      in demand = 0;
      in rotate;
      in ... ${iota(N).map(fault)};
      out ... ${iota(N).map(run)};
      out shortage;
      signal ... ${[1, 2, 3].flatMap(k => iota(N).map(i => cnt(k, i)))};

      loop {
         fork ${[...iota(N).map(node), ...iota(N).map(alarm), ...iota(N).map(count)]};
         if (this.rotate.now) host { S.lead = (S.lead + 1) % N; }
         yield;
      }
   };

   const mach = new hh.ReactiveMachine(prg, Object.assign({ name: `pumps-${N}` }, opts));

   // random operation: demand changes slowly, pumps fail and get repaired
   function drive(steps, rnd) {
      let out = "";
      let demand = 1;
      const faulty = iota(N).map(() => false);
      for (let t = 0; t < steps; t++) {
         if (rnd() < 0.2) demand = Math.min(K, Math.max(0, demand + (rnd() < 0.5 ? -1 : 1)));
         iota(N).forEach(i => { if (rnd() < (faulty[i] ? 0.15 : 0.1)) faulty[i] = !faulty[i]; });
         const inputs = { demand };
         if (rnd() < 0.1) inputs.rotate = true;
         iota(N).forEach(i => { if (faulty[i]) inputs[fault(i)] = true; });
         mach.react(inputs);
         out += `${t} demand=${demand} lead=${S.lead} faulty=${iota(N).filter(i => faulty[i])}`
            + ` run=${iota(N).filter(i => mach.signals[run(i)].now)}`
            + (mach.signals.shortage.now ? " SHORTAGE" : "") + "\n";
      }
      return out + `hours=${S.hours}\n`;
   }

   return { mach, drive };
}

// fixed-seed pseudo-random inputs (Park-Miller), so the run is reproducible
export function random(seed) {
   let x = seed;
   return () => {
      x = (x * 16807) % 2147483647;
      return x / 2147483647;
   };
}
