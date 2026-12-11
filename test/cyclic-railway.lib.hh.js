// Single-track railway line with block signalling in both directions.
//
// The line is divided into N blocks, each holding at most one train. The
// dispatcher sets the direction of traffic (eastbound or westbound) and
// can change it at any time; trains then run in that direction. The
// signal at the exit of block i shows green (the train in block i moves
// on) when the next block in the direction of traffic is free or when its
// own train moves on as well. A train in the last block leaves the line.
// The signalman can hold any signal at red. New trains enter at the end
// of the line the traffic comes from, when the first block is free or
// its train moves on.
//
// green[i] depends on green[i+1] for eastbound traffic and on green[i-1]
// for westbound traffic, so the circuit has a cycle between any two
// adjacent blocks. At run time only one direction is active, so the
// dependencies are acyclic.
import * as hh from "@hop/hiphop";

export function make(N, opts = {}) {
   const iota = n => Array.from({ length: n }, (_, i) => i);
   const green = i => `green${i}`;
   const hold = i => `hold${i}`;

   const S = { train: iota(N).map(() => 0), nextId: 1 };   // 0 = free

   const block = i => hiphop {
      if (S.train[i] !== 0) {
         if (!this[hold(i)].now) {
            if (this.east.now) {
               ${i === N - 1
                  ? hiphop { emit ${green(i)}(); }
                  : hiphop {
                     if (S.train[i + 1] === 0) {
                        emit ${green(i)}();
                     } else {
                        if (this[green(i + 1)].now) emit ${green(i)}();
                     }
                  }}
            } else {
               ${i === 0
                  ? hiphop { emit ${green(i)}(); }
                  : hiphop {
                     if (S.train[i - 1] === 0) {
                        emit ${green(i)}();
                     } else {
                        if (this[green(i - 1)].now) emit ${green(i)}();
                     }
                  }}
            }
         }
      }
   };

   // entrance of a new train at the west end (eastbound) or the east end
   const entry = hiphop {
      if (this.arrive.now) {
         if (this.east.now) {
            if (S.train[0] === 0) {
               emit enter();
            } else {
               if (this[green(0)].now) emit enter();
            }
         } else {
            if (S.train[N - 1] === 0) {
               emit enter();
            } else {
               if (this[green(N - 1)].now) emit enter();
            }
         }
      }
   };

   const update = east => {
      const d = east ? 1 : -1;
      const train = S.train.map((t, i) => (t !== 0 && !mach.signals[green(i)].now) ? t : 0);
      const left = [];
      S.train.forEach((t, i) => {
         if (t !== 0 && mach.signals[green(i)].now) {
            if (i + d >= 0 && i + d < N) train[i + d] = t; else left.push(t);
         }
      });
      if (mach.signals.enter.now) train[east ? 0 : N - 1] = S.nextId++;
      S.train = train;
      return left;
   };

   const prg = hiphop module() {
      in east;
      in arrive;
      in ... ${iota(N).map(hold)};
      out ... ${iota(N).map(green)};
      out enter;

      loop {
         fork ${[...iota(N).map(block), entry]};
         yield;
      }
   };

   const mach = new hh.ReactiveMachine(prg, Object.assign({ name: `railway-${N}` }, opts));

   // random operation: the direction changes now and then, trains arrive
   // often, and signals are sometimes held at red
   function drive(steps, rnd) {
      let out = "";
      let east = true;
      for (let t = 0; t < steps; t++) {
         if (rnd() < 0.05) east = !east;
         const inputs = {};
         if (east) inputs.east = true;
         if (rnd() < 0.4) inputs.arrive = true;
         iota(N).forEach(i => { if (rnd() < 0.1) inputs[hold(i)] = true; });
         const before = S.train.slice();
         mach.react(inputs);
         const left = update(east);
         out += `${t} in=${Object.keys(inputs).sort()} trains=${before}`
            + ` green=${iota(N).filter(i => mach.signals[green(i)].now)}`
            + ` enter=${mach.signals.enter.now} left=${left}\n`;
      }
      return out;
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
