/*=====================================================================*/
/*    serrano/prgm/project/hiphop/hiphop/testrandom/prop.mjs           */
/*    -------------------------------------------------------------    */
/*    Author      :  robby findler & manuel serrano                    */
/*    Creation    :  Tue May 27 16:44:27 2025                          */
/*    Last change :  Thu Dec 17 09:07:16 2026 (serrano)                */
/*    Copyright   :  2025-26 robby findler & manuel serrano            */
/*    -------------------------------------------------------------    */
/*    Testing execution engines and compilers                          */
/*=====================================================================*/
import * as hh from "../lib/hiphop.js";
import * as hhapi from "../lib/ast.js";
import { jsonToHiphop } from "./hiphop.mjs";
import * as config from "./config.mjs";
import { filterinstantaneous } from "./filters.mjs";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";

export { Prop };

/*---------------------------------------------------------------------*/
/*    Prop ...                                                         */
/*---------------------------------------------------------------------*/
class Prop {
   #systems = [];
   config = {
      minSize: config.MINSIZE,
      maxSize: config.MAXSIZE,
      maxLoop: config.MAXLOOP,
      maxSignals: config.MAXSIGNALS,
      maxTry: config.MAXTRY,
      expr: 1,
      pre: 1,
      present: 3,
      stdlib: 0,
      localSignalsVisible: true,
      filters: [ filterinstantaneous ]
   };
   
   constructor(...systems) {
      this.#systems = systems.filter(s => config.SYSTEMS.indexOf(s.name) >= 0);

      if (this.#systems.length === 0) {
	 throw new TypeError("Prop: no system defined");
      } else {
	 console.log("Testing:", this.#systems.map(({name}) => name).join(", "));
      }
      
      this.#systems.forEach(s => {
	 for (const k in this.config) {
	    if (typeof this.config[k] === "number") {
	       this.config[k] =
		  Math.min(this.config[k], s?.config?.[k] ?? this.config[k]);
	    } else if (Array.isArray(this.config[k])) {
	       this.config[k] =
		  this.config[k].concat(s?.config?.[k] ?? []);
	    } else if (typeof this.config[k] === "boolean") {
               this.config[k] = this.config[k] &&
                  (s?.config?.[k] ?? this.config[k]);
            }
	 }
      });
   }

   run(conf, debug = false) {
      let f;

      if (!conf.prog) {
	 console.error("*** ERROR: configuration has no prog!");
	 throw new TypeError("not a prog");
      }
      
      // check the program
      if (f = this.config.filters.find(f => f.check(this, conf.prog))) {
	 return { status: "reject", reason: f.name() };
      }

      if (debug) {
         console.log(">>> creating all machines...(" + memAvailable() + "mb)");
      }
      
      // construct all the reactive machines
      const machs = this.#systems.map(sys => {
         
	 try {
            if (debug) {
               writeFileSync(1, `   + creating ${sys.name}...`);
               writeFileSync(`/tmp/shrink-${sys.name}.hh.mjs`, jsonToHiphop(conf.prog.tojson()));
            }
            
            const mach = sys.ctor(conf.prog);
            
            if (debug) {
               writeFileSync(1, "done [#" + mach.nets.length + "]\n");
            }
            
            return mach;
	 } catch (e) {
	    return {
	       reactDebug(_) {
		  throw {
		     status: "error",
		     reason: "compilation",
		     message: e.toString(),
		  }
	       },
	       outConf(dir, suf, conf) {
		  const mach = sys.ctor(hh.MODULE({}, hh.NOTHING()));
		  return mach.outConf(dir, suf, conf);
	       },
	       name() {
		  return sys.name;
	       }
	    }
	 }
      });
      if (debug) {
         console.log("<<< all machines created (" + memAvailable() + "mb)");
         console.log(">>> running all machines...");
      }

      // run all the machines
      const runs = machs.map(mach => {
         if (debug) {
            writeFileSync(1, `   * running "${mach.name()}"...`);
         }
	 const res = runMach(mach, conf, this.config);

         if (debug) {
            writeFileSync(1, "done.\n");
         }
	 if (config.VERBOSE >= 2) {
	    console.log(
	       `  |   | ${mach.name()}: `
		  + res[res.length-1].status + ` (${res.map(v => JSON.stringify(v))})`);
	 } else if (config.VERBOSE >= 1) {
	    console.log(
	       `  |   | ${mach.name()}: `
		  + res[res.length-1].status + ` (${res.length})`);
	 }
	 return res;
      });
      if (debug) {
         console.log("<<< all machines ran " + memAvailable() + "mb)");
         console.log(">>> comparing results...");
      }

      try {
	 // compare the execution results
         if (runs.find(r => r.find(e => e.status === 'gaveup'))) {
            if (debug) {
               console.log("<<< gave up.");
            }
	    return {
	       status: "gaveup",
	       systems: this.#systems,
	       machines: machs,
	       conf,
	       runs
	    }
	 }
	 if (runs.find(r => r.length !== runs[0].length)) {
            if (debug) {
               console.log("<<< compared failure reactions.");
            }
            
	    return {
	       status: "failure",
	       reason: reactionReason(runs),
	       systems: this.#systems,
	       machines: machs,
	       conf,
	       runs
	    };
	 } else if (runs.find(r => r[r.length - 1].status !== runs[0][runs[0].length - 1].status)) {
	    const [ r0, r1 ] = runs;

            if (debug) {
               console.log("<<< compared failure runs.");
            }
            
	    return {
	       status: "failure",
	       reason: statusesReason(runs),
	       systems: this.#systems,
	       machines: machs,
	       conf,
	       runs
	    };
	 } else if (runs.find(r => r.find((e, i) => !signalsEqual(e.signals, runs[0][i].signals)))) {
            if (debug) {
               console.log("<<< compared failure signals.");
            }
            
	    return {
	       status: "failure",
	       reason: signalsReason(runs),
	       systems: this.#systems,
	       machines: machs,
	       conf,
	       runs
	    };
	 } else {
            if (debug) {
               console.log("<<< compared success.");
            }
            
	    return {
	       status: "success",
	       systems: this.#systems,
	       machines: machs,
	       conf,
	       runs
	    }
	 }
      } catch (e) {
	 console.error("*** ERROR while comparing results");
	 runs.forEach(r => console.error(r));
	 throw e;
      }
   }
}

/*---------------------------------------------------------------------*/
/*    memAvailable ...                                                 */
/*---------------------------------------------------------------------*/
function memAvailable() {
   const { heapUsed, heapTotal } = process.memoryUsage();

   return ((heapTotal - heapUsed) / 1024 / 1024).toFixed(2);
}

/*---------------------------------------------------------------------*/
/*    reactionReason ...                                               */
/*---------------------------------------------------------------------*/
function reactionReason(runs) {
   return `numbers of reactions: ${runs.map(r => r.length).join("/")}`;
}

/*---------------------------------------------------------------------*/
/*    signalsReason ...                                                 */
/*---------------------------------------------------------------------*/
function signalsReason(runs) {
   const run = runs.find(r => r.find((e, i) => !signalsEqual(e.signals, runs[0][i].signals)));
   const i = run.findIndex((e, i) => !signalsEqual(e.signals, runs[0][i].signals));
   return `signals[${i}]: ${JSON.stringify(runs[0][i].signals)}/${JSON.stringify(run[i].signals)}`;
}

/*---------------------------------------------------------------------*/
/*    statusesReason ...                                               */
/*---------------------------------------------------------------------*/
function statusesReason(runs) {
   return `statuses: ${runs.map(r => r.map(e => e.status || e)).join("/")}`;
}

/*---------------------------------------------------------------------*/
/*    signalsEqual ...                                                 */
/*---------------------------------------------------------------------*/
function signalsEqual(x, y) {
   
   function equal(x, y) {
      if ((x instanceof Array) && (y instanceof Array)) {
	 if (x.length === y.length) {
	    for (let j = 0; j < x.length; j++) {
	       if (!equal(x[j], y[j])) {
		  return false;
	       }
	    }
	    return true;
	 } else {
	    return false;
	 }
      } else if ((x instanceof Object) && (y instanceof Object)) {
	 for (let k in x) {
	    if (!equal(x[k], y[k])) {
	       return false;
	    }
	 }
	 for (let k in y) {
	    if (!equal(x[k], y[k])) {
	       return false;
	    }
	 }
	 return x.constructor === y.constructor;
      } else {
	 return x === y;
      }
   }

   if (x === undefined) {
      return y === undefined;
   } else if (y === undefined) {
      return false;
   }
   
   const kx = Object.keys(x);
   const ky = Object.keys(y);

   if (kx.length !== ky.length) {
      return false;
   } else {
      return equal(kx.sort(), ky.sort());
   }
}

/*---------------------------------------------------------------------*/
/*    runMach ...                                                      */
/*---------------------------------------------------------------------*/
function runMach(mach, conf, config) {
   const events = conf.events;
   let res = [];
   for (let i = 0; i < events.length; i++) {
      try {
	 const signals = config.localSignalsVisible ?
            mach.reactDebug(events[i]) : mach.react(events[i]);
	 res.push({ status: "success", signals });
      } catch (e) {
	 if (e.message !== "Causality error.") {
	    e.signals = {};
	    res.push(e);
	 } else {
	    res.push({ status: "causality", msg: e.toString(), signals: {} });
	 }
	 return res;
      }
   }
   if ("end" in mach) {
      res = mach.end();
   }

   return res;
}

