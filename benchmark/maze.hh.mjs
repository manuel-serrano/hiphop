#!/bin/env -S node --allow-natives-syntax --enable-source-maps --no-warnings --loader @hop/hiphop/lib/hiphop-loader.mjs
import * as hh from "@hop/hiphop";
import { bench, report, paddingL } from "./benchmark.mjs";

/*

The idea with this program is that we have a person (the caret)
exploring a maze and, as they walk around in the maze, more of the
maze is revealed. The output shows the person as the `^` character and
they move left to right across the top of the maze, with `*` showing
dark squares and `w` showing the walls.

The signal `wall(x,y)` is true if there is a wall on that spot in the
grid. The signals `px` and `py` are the current position of the person
(the caret). The signal `light(x,y)` is emitted in the current
reaction if that cell is visible with the person at their current
position and false if not. The `seen(x,y)` signals carry the light
forward from reaction to reaction.

This should be a cyclic circuit because the light could be coming from
any of the directions and it needs to be propagated so (statically)
the lit signal both goes up to down and down to up. Dynamically,
however, there is never a cycle because light is always propagated
away from the person. That is, light is propagated only from adjacent
cells (of the 8 neighbors) that would be visible according to the
`alongRay` predicate and there is always only one or two of those and
they never form a cycle (e.g. the light doesn't "turn around" and
mirrors aren't considered).

*/

function lit(x,y) { return `lit${x},${y}` }
function seen(x,y) { return `seen${x},${y}` }
function wall(x,y) { return `wall${x},${y}` }
function iota(size) { return Array.from({length: size}, (_, i) => i) }

// This function determines information about the straight line path from
// (x,y) to (px,py). In particular, if we take a step from (x,y) to
// (nx,ny), are we on that straight line (or is one of the other
// neighbors of (x,y) on that line instead)? If it is, then we want to
// propagate the light signals and if not, we don't want to.
// 
// Usually, there is just one neighbor that is on the line but in the
// special case that there is a line of slope 1 (or -1) between (x,y) and
// (px,py) there are two cells that are both on the line so we accept
// both of them.
function alongLine(nx, ny, x, y, px, py) {
  const dx = x - px, dy = y - py;
  const m = Math.max(Math.abs(dx), Math.abs(dy));
  const steps = d => 2 * Math.abs(d) === m ? [0, Math.sign(d)] : [Math.round(d / m)];
  return steps(dx).includes(x - nx) && steps(dy).includes(y - ny);
}

function Illumination(w,h) {
  return hiphop module() {
    inout ... ${iota(w).flatMap(x => iota(h).map(y => lit(x,y)))} = false combine (x, y) => x || y;
    inout ... ${iota(w).flatMap(x => iota(h).map(y => seen(x,y)))} = false combine (x, y) => x || y;
    in ... ${iota(w).flatMap(x => iota(h).map(y => wall(x,y)))};
    in px, py;
    loop {
      fork ${iota(w).map(x => iota(h).map(y => {
	let dirs = [[x-1,y],[x+1,y],[x,y-1],[x,y+1],[x-1,y-1],[x+1,y+1],[x-1,y+1],[x+1,y-1]]
	    .filter(([x,y]) => x >= 0 && x < w && y >= 0 && y < h);
	let dist = (x1,y1,x2,y2) => Math.max(Math.abs(x1 - x2),Math.abs(y1 - y2));
	return hiphop {
	  if (x === this.px.nowval && y === this.py.nowval) {
	    emit ${lit(x,y)}(true);
	  } else {
	    let minDist = Math.min(...dirs.map(([x,y]) => dist(x,y,px.nowval,py.nowval)));
	    fork ${dirs.map(([nx,ny]) => hiphop {
	      if (alongLine(nx, ny, x, y, this.px.nowval, this.py.nowval)) {
		if (!this[wall(nx,ny)].nowval) {
		  if (!this[wall(x,y)].nowval) {
		    if (this[lit(nx,ny)].now) {
		      emit ${lit(x,y)}(true)
		    }
		  }
		}
	      }
	    })}
	  }
	}
      }))} ;
      fork ${iota(w).map(x => iota(h).map(y => 
	hiphop {
	  if (this[lit(x,y)].now) {
	    emit ${seen(x,y)}(true);
	  }
	  if (this[seen(x,y)].preval) {
	    emit ${seen(x,y)}(true);
	  }
	}
      ))} ;
      yield;
    }
  }
}

function show(size,signals) {
  let output = "";
  let line = "";
  for (let y=0; y<size; y++) {
    line = "";
    for (let x=0; x<size; x++) {
      if (signals.px === x && signals.py === y) {
	line += "^";
      } else if (signals[wall(x,y)] === true) {
	line += "w";
      } else if (signals[seen(x,y)] === true) {
	line += " ";
      } else {
	line += "*";
      }
    }
    output += line + "\n";
  }
  return output;
}

function run(size, opts) {
   const mkPrgm = () => Illumination(size,size);
   const mkMach = (prgm) => new hh.ReactiveMachine(prgm, opts);
   const run = (mach) => {
      mach.outbuf = "";
      const signals = {px: 0, py: 0};
      
      signals[wall(1,2)]=true;
      signals[wall(2,1)]=true;
      signals[wall(2,3)]=true;
      mach.outbuf = show(size, signals);
      
      for (let i=0; i<size; i++) {
         mach.react(signals);
         mach.outbuf += ("\nreaction " + i + "\n");
         mach.outbuf += show(size, Object.assign({},signals));
         signals.px++;
      }
   }

   process.stdout.write(paddingL(opts.name, 10) + "... ");
   
   const res = bench(mkPrgm, mkMach, run);
   
   console.log(report(res));
   console.error(JSON.stringify(res))
}

console.log("maze...");
run(4, { name: "nonative", native: "none" });
run(4, { name: "native", native: "force", "%forceJit": true });
run(4, { name: "uncycle", uncycle: true, native: "auto", "%forceJit": true });
run(4, { name: "sat", uncycleSat: true, native: "auto", "%forceJit": true });
