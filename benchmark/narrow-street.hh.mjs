#!/bin/env -S node --allow-natives-syntax --enable-source-maps --no-warnings --loader @hop/hiphop/lib/hiphop-loader.mjs
import * as hh from "@hop/hiphop";
import { bench, report, paddingL, mergeResults } from "./benchmark.mjs";

/*

This program models a two-way street that has a narrow section of
street that is not wide enough for two cars to pass each other and yet
still allows cars to pass in both directions by taking turns. To
control the flow of traffic, there are two lights, one on each end of
the narrow section that lets cars only go in one direction at a time.

The simulation is organized according to this diagram with five
sections of road. There are two of those sections for each of the two
two-way portions of the road, one on the left and one on the right
with a single section of road in between them representing the narrow
part of the road.  Each of those section of road is drawn with a
series of alternating cells (written with the □ character) and
boundaries (written with the | character).  The arrows (hyphens,
greater thans, and less thans) on the top and bottom indicate the flow
of traffic for the corresponding portion of the road. The section in
the middle has flow both directions. The "RG" is where the red/green
lights that control the flow into the narrow section of the road.

   <------                        RG    <------
□ | □ | □ | □ |     <-------      | □ | □ | □ | □ |
                □ | □ | □ | □ | □
□ | □ | □ | □ |     ------->      | □ | □ | □ | □ |
   ------>   RG                         ------>

Each of the □ characters has a corresponding `Cell` object and each |
has a corresponding `Edge` object, which each generate Esterel code
based on a number of signals. Each `Cell` also has some (x,y)
coordinates and can compute a character based on the signals' values
to show the current state of the simulation. Those drawings look a bit
like the diagram above, except only the □ positions contribute to the
drawing. Two two RG each have a corresponding TrafficLight object.

The cells and edges coordinate to make collision detection work
well. In particular, in a single instant (assuming no collisions),
each car moves from a cell into an edge and then back out of the edge
to the next cell. So if two cars are in adjacent cells heading towards
each other, they'll crash in an edge and if they are separated by a
single cell, they'll crash in the cell between them.

Both cells and edges have a carSignal. These signals' values indicate
what is on that portion of the road and the values of the cell's
carSignals are the state of the simulation (and thus are what is
rendered after each instant). Each of these carSignals have four
possible values: empty (no car), left (a car moving to the left) right
(a car moving to the right), or crash (two cars crashed on this cell
or edge). The values are arranged in a lattice like this, so that if
both left and right are emitted in a single instant then the the cell
holds "crash". There is also a trap around the entire simulation that
detects any crash signals and exits the main simulation loop, going to
one that just holds the cells current values for all future instants.

     crash
     /   \
    /     \
  left   right
    \     /
     \   /
     empty


Beyond those signals there are three classes of signals that the cells
and edges maintain whose presence are used to determine if a car can
move. These signals help orchestrate the movement so that the cars
that are all in a line can move together if the frontmost car isn't
blocked. In more detail, each edge has two signals "leftOk" and
"rightOk" and each cell has a "move" signal. The move signal is
emitted when the car in the cell is going to leave the cell this
instant, so it will propagate from the frontmost car backwards across
the line of cards that are moving. Because of the edge cells, though
it propagates through the "leftOk" and "rightOk" cells. The rightOk
cell is emitted if the cell to the right of the edge is going to move
and leftOk cell is emitted if the if the cell to the left of the edge
is going to move.

Finally, the traffic lights have a number of signals that control
which light is which color; these are explained in the code for the
traffic light.

Each object also plays a role in the render of the state of the
simulation; it has (x,y) coordinates that determine which spot in the
diagram it controls and a `char` method that consumes the signals and
returns the character to print. The Esterel code for each of the
cells, edges, and lights are built in the `gen` methods of the objects
and the MachineCode function collects all of the code together,
declares the signals and monitors for a crash.

*/

class Cell {
  constructor (name, x, y, leftSignal, rightSignal) {
    this.carSignal = "cell_"+name;
    this.moveSignal = "move_"+name;
    this.signals = [this.moveSignal],
    this.x = x,
    this.y = y,
    // filled in after the fact, based on the cell's edges
    // (each cell has at least one edge)
    this.leftEdge = false,
    this.rightEdge = false
    this.leftSignal = leftSignal
    this.rightSignal = rightSignal
    this.name = name;
  }
  gen () {
    let code = [];
    let carSignal = this.carSignal;
    let moveSignal = this.moveSignal;
    if (this.rightEdge) {
      let rightEdgeSignal = this.rightEdge.carSignal;
      let rightOk = this.rightEdge.rightOk
      code.push(
        hiphop {
          if (this[carSignal].preval === "right")
            if (this[rightOk].now)
              emit ${moveSignal}(true);
        }
      )
      code.push(
        hiphop {
          if (this[carSignal].preval === "right")
            if (this[moveSignal].now) {
              emit ${rightEdgeSignal}("right");
            } else {
              emit ${carSignal}("right");
            }
        }
      )
    } else {
      code.push(
        hiphop {
          if (this[carSignal].preval === "right")
            emit ${moveSignal}(true);
        }
      )
    }
    if (this.leftEdge) {
      let leftEdgeSignal = this.leftEdge.carSignal;
      let leftOk = this.leftEdge.leftOk
      code.push(
        hiphop {
          if (this[carSignal].preval === "left")
            if (this[leftOk].now)
              emit ${moveSignal}(true);
        }
      )
      code.push(
        hiphop {
          if (this[carSignal].preval === "left")
            if (this[moveSignal].now) {
              emit ${leftEdgeSignal}("left");
            } else {
              emit ${carSignal}("left");
            }
        }
      )
    } else {
      code.push(
        hiphop {
          if (this[carSignal].preval === "left") {
            emit ${moveSignal}(true);
          }
        }
      )
    }
    if (this.leftSignal) {
      const x = this.x
      const y = this.y
      code.push(
        hiphop {
          if (this[carSignal].preval === "left") {
            emit ${this.leftSignal.redSignal}();
          }
        }
      )
    }
    if (this.rightSignal) {
      const x = this.x
      const y = this.y
      code.push(
        hiphop {
          if (this[carSignal].preval === "right") {
            emit ${this.rightSignal.redSignal}();
          }
        }
      )
    }
    return code;
  }
  char (signals) {
    switch (signals[this.carSignal].nowval) {
    case "crash": return "*";
    case "left": return "<";
    case "right": return ">";
    case "empty":
      // if there is a crash in adjacent edge, report it here
      if (this.leftEdge && signals[this.leftEdge.carSignal].nowval === "crash")
        return "*";
      if (this.rightEdge && signals[this.rightEdge.carSignal].nowval === "crash")
        return "*";
      return "-";
    }
  }
}

class Edge {
  constructor (name, trafficLight) {
    this.leftOk = "leftok_"+name;
    this.rightOk = "rightok_"+name;
    this.carSignal = "edge_"+name;
    this.signals = [this.leftOk,this.rightOk];
    this.x = false,
    this.y = false,
    this.trafficLight = trafficLight;

    // these are always filled in after creation;
    // edges always have two adjacent cells
    this.rightCell = false,
    this.leftCell = false
    this.name = name;
  }
  gen () {
    const carSignal = this.carSignal;
    const rightCellSignal = this.rightCell.carSignal;
    const leftCellSignal = this.leftCell.carSignal;
    const rightMoveSignal = this.rightCell.moveSignal;
    const leftMoveSignal = this.leftCell.moveSignal;
    const leftOk = this.leftOk;
    const rightOk = this.rightOk;
    const trafficLight = this.trafficLight
    const leftnoLightCode = hiphop {
      if (this[leftCellSignal].preval === "left") {
        if (this[leftMoveSignal].now)
          emit ${leftOk}(true);
      } else {
        emit ${leftOk}(true);
      }
    }
    const rightnoLightCode = hiphop {
      if (this[rightCellSignal].preval === "right") {
        if (this[rightMoveSignal].now)
          emit ${rightOk}(true);
      } else {
        emit ${rightOk}(true);
      }
    }
    return [
      trafficLight
        ? hiphop {
          if (this[trafficLight.greenSignal].now)
            ${leftnoLightCode}
        }
        : leftnoLightCode,
      trafficLight
      ? hiphop {
          if (this[trafficLight.greenSignal].now)
            ${rightnoLightCode}
        }
        : rightnoLightCode,
      hiphop {
        if (this[carSignal].nowval === "right") {
          emit ${rightCellSignal}("right");
        } else if (this[carSignal].nowval === "left") {
          emit ${leftCellSignal}("left");
        }
      }
    ]
  }
}

class TrafficLight {
  constructor(name, x, y, thisLightCell, otherLightCell, mySignalTurn, startsWithTurn) {
    this.x = x;
    this.y = y
    this.redSignal = name+"SignalRed";
    this.greenSignal = name+"SignalGreen";
    this.countSignal = name+"TurnCount";
    this.signals = [this.redSignal, this.greenSignal, mySignalTurn];
    this.counterSignals = [this.countSignal];
    this.startsWithTurn = startsWithTurn;
    this.name = name;
    this.thisLightCell = thisLightCell;
    this.otherLightCell = otherLightCell;
    this.mySignalTurn = mySignalTurn;
  }
  gen() {
    const redSignal = this.redSignal;
    const greenSignal = this.greenSignal;
    const otherRedSignal = this.otherSignal.redSignal;
    const otherGreenSignal = this.otherSignal.greenSignal;
    const thisLightCellCarSignal = this.thisLightCell.carSignal;
    const otherLightCellCarSignal = this.otherLightCell.carSignal;
    const mySignalTurn = this.mySignalTurn;
    const otherSignalTurn = this.otherSignal.mySignalTurn;
    const countSignal = this.countSignal;
    const startsWithTurn = this.startsWithTurn;
    const myname = this.name
    const cellname = this.thisLightCell.name;
    const maxGreen = 6;

    /* the basic approach to the traffic lights is a number of
       conditions that force one or both of the lights to be red. If
       only one then we know the other must be green.

      One of the must-be-red conditions is in the Cell code; When a
      cells that are in the middle section has a car, the direction
      that car is moving forces the opposite light to be red.

      We need to break ties in some of the conditions, so we use two
      signals, otherSignalTurn and mySignalTurn which give a
      (changing) priority to the two lights. To resolve cycles, it is
      enough to just alternate turns between these two signals but we
      also use them for a form of flow control.
    */

    return [
      // in the first instant, both signals are red
      hiphop {
	if (!this[mySignalTurn].pre && !this[otherSignalTurn].pre) {
	  emit ${redSignal}();
	}
      },

      // give the turn in the first instant based on `startsWithTurn`
      startsWithTurn ?
	hiphop {
	  if (!this[mySignalTurn].pre && !this[otherSignalTurn].pre) {
            emit ${mySignalTurn}();
	  }
	}
      : hiphop{ },

      // the light with the turn decides if it gives the turn up or
      // not. It gives it up when we do not have a car waiting but the
      // other side does. If we've had the turn for too long and the
      // other side has a car that wants to go. Otherwise, the side
      // with the turn keeps it
      hiphop {
        if (this[mySignalTurn].pre) {
          if (this[otherLightCellCarSignal].preval !== "empty"
              && (this[thisLightCellCarSignal].preval === "empty")) {
            emit ${otherSignalTurn}();
            emit ${countSignal}(0);
	  } else if (this[countSignal].preval >= maxGreen
		     && this[otherLightCellCarSignal].preval !== "empty") {
            emit ${otherSignalTurn}();
            emit ${countSignal}(0);
          } else {
            emit ${mySignalTurn}();
            if (this[greenSignal].pre) {
              emit ${countSignal}(this[countSignal].preval + 1);
            }
	  }
	}
      },
      // defer to the other side when it isn't my turn by checking
      // the cell at the other light.
      hiphop {
	if (!this[mySignalTurn].now) {
	  if (this[otherLightCellCarSignal].preval !== "empty") {
	    emit ${redSignal}();
	  }
	}
      },
      // if the other side is green, we turn red; here the turn
      // breaks a nonconstructive cycle
      hiphop {
	if (!this[mySignalTurn].now) {
	  if (this[otherGreenSignal].now) {
	    emit ${redSignal}();
	  }
	}
      },
      // finally, we're green whenever nothing else made us red
      hiphop {
	if (!this[redSignal].now) {
	  emit ${greenSignal}();
	}
      },
    ];
  }
  char(signals) {
    const red = signals[this.name+"SignalRed"].now;
    const green = signals[this.name+"SignalGreen"].now;
    if (red && green) { return "*" }
    if (red) { return "R" }
    if (green) { return "G" }
    return ".";
  }
}

// This function builds the set of objects for the street, given the
// number of cells in the two-lane and one-lane portion of the street.
function Street(twoLaneSize, oneLaneSize) {
  // the two way sections of the street
  const ul = Strip("ul",twoLaneSize,0,1); // upper left
  const ll = Strip("ll",twoLaneSize,0,3); // lower left
  const ur = Strip("ur",twoLaneSize,twoLaneSize+oneLaneSize,1); // upper right
  const lr = Strip("lr",twoLaneSize,twoLaneSize+oneLaneSize,3); // lower right

  // the traffic lights
  const leftLightCell = ll.at(-1);
  const rightLightCell = ur[0];
  const leftLight =
	new TrafficLight("left", twoLaneSize-1, 4,
			 leftLightCell, rightLightCell, "leftSignalTurn", true);
  const rightLight =
	new TrafficLight("right", twoLaneSize+oneLaneSize, 0,
			 rightLightCell, leftLightCell, "rightSignalTurn", false);
  leftLight.otherSignal = rightLight
  rightLight.otherSignal = leftLight

  // the four edges between the two and one way sections
  const ulToOw = new Edge("ulToOw");
  const llToOw = new Edge("llToOw",leftLight);
  const urToOw = new Edge("urToOw",rightLight);
  const lrToOw = new Edge("lrToOw");

  // the one way section of the street
  const ow = Strip("ow",oneLaneSize,twoLaneSize,2,leftLight,rightLight);

  // wire two-way street on the left to the one way section
  ulToOw.leftCell = ul.at(-1);
  ulToOw.rightCell = ow[0];
  ul.at(-1).rightEdge = ulToOw;
  llToOw.leftCell = ll.at(-1);
  llToOw.rightCell = ow[0];
  ll.at(-1).rightEdge = llToOw;
  ow[0].leftEdge = ulToOw;

  // wire two-way street on the right to the one way section
  urToOw.leftCell = ow.at(-1);
  urToOw.rightCell = ur[0];
  ur[0].leftEdge = urToOw;
  lrToOw.leftCell = ow.at(-1);
  lrToOw.rightCell = lr[0];
  lr[0].leftEdge = lrToOw;
  ow.at(-1).rightEdge = lrToOw;

  return ul.concat(ll).concat(ow).concat(ur).concat(lr)
    .concat([ulToOw,llToOw,urToOw,lrToOw,leftLight,rightLight])

}

// name : string; size : int[>= 1]; dx, dy: int
// builds a section of road (that can be used as either 1/2 of a two way section or
// as the one-way section); the result list contains `size` cells and `size-1` edges,
// interleaved as they are connected (so starting with a cell and ending with a cell).
// leftLight and rightLight will be undefined unless this is the middle section
function Strip(name, size, dx, dy, leftLight, rightLight) {
  let objs = []
  let edge = false;
  for (const i = 0; i < size-1; i++) {
    const nextEdge = new Edge(name+i);
    const cell = new Cell(name+i, dx+i, dy, leftLight, rightLight);
    cell.leftEdge = edge;
    cell.rightEdge = nextEdge;
    if (edge) edge.rightCell = cell;
    nextEdge.leftCell = cell;
    edge = nextEdge;
    objs.push(cell);
    objs.push(nextEdge);
  }
  const lastCell = new Cell(name+(size-1),dx+size-1, dy, leftLight, rightLight);
  lastCell.leftEdge = edge;
  if (edge) edge.rightCell = lastCell;
  objs.push(lastCell);
  return objs;
}

function MachineCode(objs) {
  function cellCombine(l,r) {
    if (l === r) return l;
    if (l === "empty") return r;
    if (r === "empty") return l;
    return "crash";
  }
  const carSignals = objs.map(obj => obj.carSignal).filter(s => s !== undefined);
  return hiphop module () {
    inout ... ${objs.flatMap(obj => obj.signals)};
    inout ... ${carSignals} = "empty" combine cellCombine;
    inout ... ${objs.flatMap(obj => obj.counterSignals ?? [])} = 0;
    crash: {
      loop {
        // reset all the car signals to "empty" in the current instant
        ${carSignals.map(s => hiphop {
          emit ${s}("empty");
        })};
        fork {
          // run the simulation,
          fork ${objs.map(o => o.gen())};
        } par {
          // watching for a crash.
          ${carSignals.map(s => hiphop {
            if (this[s].nowval === "crash")
              break crash;
          })};
        }
        yield;
      }
    }
    yield;
    // after a crash, we freeze all the car signals
    // at their values when the crash happened.
    loop {
      ${carSignals.map(s => hiphop {
        emit ${s}(this[s].preval);
      })}
      yield;
    }
  }
}

function show(mach, streetObjs) {
  function iota(size) { return Array.from({length: size}, (_, i) => i) }
  let xsize = 0;
  let ysize = 0;
  streetObjs.map(obj => {
    xsize = Math.max(xsize,obj.x || 0);
    ysize = Math.max(ysize,obj.y || 0);
  })
  xsize++; ysize++;
  const strs = iota(ysize).map(y => iota(xsize).map(y => ' '))
  streetObjs.map(obj => {
    if (obj.x !== false && obj.x !== false) {
      strs[obj.y][obj.x] = obj.char(mach.signals);
    }
  })
  for (const i = 0; i < ysize; i++) {
    strs[i] = strs[i].join("");
  }
  return strs.join("\n") + "\n";
}

function run(opts) {
   
   function runexample(description, twoLaneSize, oneLaneSize, initialSignals, reactions) {
      const streetObjs = Street(twoLaneSize, oneLaneSize);
      const mkPrgm = () => {
         return MachineCode(streetObjs);
      };
      const mkMach = (prgm) => new hh.ReactiveMachine(prgm, opts);
      const run = (mach) => {
         mach.outbuf = description + "\n";
         mach.react(initialSignals);
         mach.outbuf += show(mach, streetObjs);
         for (const i = 0; i < reactions-1; i++) {
            mach.outbuf += "\n";
            mach.react();
            mach.outbuf += show(mach, streetObjs);
         }
      };

      return bench(mkPrgm, mkMach, run);
   }

   process.stdout.write(paddingL(opts.name, 10) + "... ");
   
   const run1 = runexample(
      "three cars navigate the narrow section", 3, 3,
      {"cell_ll1": "right", "cell_ur1": "left", "cell_ur2": "left"},
      14);
   const run2 = runexample(
      "a crash", 1,5,
      {"cell_ow0": "right", "cell_ow4": "left"},
      4);

   const res = mergeResults(run1, run2);
   
   console.log(report(res));
   console.error(JSON.stringify(res))
}

console.log("narrow-street...");
run({ name: "nonative", native: "none" });
run({ name: "native", native: "force", "%forceJit": true });
run({ name: "uncycle", uncycle: true, native: "auto", "%forceJit": true });
run({ name: "sat", uncycleSat: true, native: "auto", "%forceJit": true });

