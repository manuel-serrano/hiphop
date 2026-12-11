// Circular baggage conveyor (carousel).
//
// N segments form a loop, each holding at most one bag. Every instant a
// bag moves to the next segment when that segment is empty or when its
// own bag moves on as well. Every third segment is a station where bags
// are loaded (into an empty segment that no bag is entering) and
// unloaded (a bag being unloaded stays in place this instant). Any
// segment can be halted by an emergency stop, which blocks the bags
// behind it.
//
// "Segment i moves if segment i+1 moves" goes around the loop, so the
// circuit is cyclic. At run time the chain is cut at the first empty
// segment; when the loop is completely full, all bags move together
// unless something halts, which is decided without the chain.
import * as hh from "@hop/hiphop";

export function make(N, opts = {}) {
   const iota = n => Array.from({ length: n }, (_, i) => i);
   const next = i => (i + 1) % N;
   const prev = i => (i - 1 + N) % N;
   const adv = i => `adv${i}`;
   const estop = i => `estop${i}`;
   const stations = iota(N).filter(i => i % 3 === 0);
   const load = s => `load${s}`;
   const unload = s => `unload${s}`;
   const loaded = s => `loaded${s}`;
   const delivered = s => `delivered${s}`;

   // the run starts with a full loop, as after clearing a jam (0 = empty)
   const S = { bag: iota(N).map(i => i + 1), nextId: N + 1 };
   const full = () => S.bag.every(b => b !== 0);

   // a bag that does not move this instant
   const held = i => stations.includes(i)
      ? hiphop { if (this[estop(i)].now) emit ${`held${i}`}(); if (this[unload(i)].now) emit ${`held${i}`}(); }
      : hiphop { if (this[estop(i)].now) emit ${`held${i}`}(); };

   const segment = i => hiphop {
      if (S.bag[i] !== 0) {
         if (!this[`held${i}`].now) {
            if (S.bag[next(i)] === 0) {
               emit ${adv(i)}();
            } else if (full()) {
               if (!this.halt.now) emit ${adv(i)}();
            } else {
               if (this[adv(next(i))].now) emit ${adv(i)}();
            }
         }
      }
   };

   const halt = i => hiphop { if (this[`held${i}`].now) emit halt(); };

   const station = s => hiphop {
      fork {
         if (this[load(s)].now) {
            if (S.bag[s] === 0) {
               if (!this[adv(prev(s))].now) emit ${loaded(s)}(S.nextId);
            }
         }
      } par {
         if (this[unload(s)].now) {
            if (S.bag[s] !== 0) emit ${delivered(s)}(S.bag[s]);
         }
      }
   };

   // the new contents of the segments, computed once all the moves are known
   const update = () => {
      const bag = S.bag.map((b, i) => (b !== 0 && !mach.signals[adv(i)].now) ? b : 0);
      S.bag.forEach((b, i) => { if (b !== 0 && mach.signals[adv(i)].now) bag[next(i)] = b; });
      stations.forEach(s => {
         if (mach.signals[delivered(s)].now) bag[s] = 0;
         if (mach.signals[loaded(s)].now) { bag[s] = S.nextId++; }
      });
      S.bag = bag;
   };

   const prg = hiphop module() {
      in ... ${iota(N).map(estop)};
      in ... ${stations.flatMap(s => [load(s), unload(s)])};
      out ... ${iota(N).map(adv)};
      out ... ${stations.flatMap(s => [loaded(s), delivered(s)])};
      signal halt;
      signal ... ${iota(N).map(i => `held${i}`)};

      loop {
         fork ${[...iota(N).map(held), ...iota(N).map(halt), ...iota(N).map(segment), ...stations.map(station)]};
         yield;
      }
   };

   const mach = new hh.ReactiveMachine(prg, Object.assign({ name: `conveyor-${N}` }, opts));

   // random operation: bags are loaded often (so the loop fills up),
   // unloaded sometimes, and segments are rarely halted
   function drive(steps, rnd) {
      let out = "";
      for (let t = 0; t < steps; t++) {
         const inputs = {};
         stations.forEach(s => {
            if (rnd() < 0.5) inputs[load(s)] = true;
            if (rnd() < 0.03) inputs[unload(s)] = true;
         });
         iota(N).forEach(i => { if (rnd() < 0.02) inputs[estop(i)] = true; });
         const before = S.bag.slice();
         mach.react(inputs);
         update();
         out += `${t} in=${Object.keys(inputs).sort()} bags=${before}`
            + ` adv=${iota(N).filter(i => mach.signals[adv(i)].now)}`
            + ` loaded=${stations.filter(s => mach.signals[loaded(s)].now)}`
            + ` delivered=${stations.filter(s => mach.signals[delivered(s)].now).map(s => mach.signals[delivered(s)].nowval)}\n`;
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
