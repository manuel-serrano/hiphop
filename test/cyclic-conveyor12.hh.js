// The conveyor controller of cyclic-conveyor.lib.hh.js with N = 12, driven
// by 100 reactions of reproducible pseudo-random inputs.
import { make, random } from "./cyclic-conveyor.lib.hh.js";

const ex = make(12);

export const mach = ex.mach;
mach.outbuf = ex.drive(100, random(12345));
