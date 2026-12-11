// The railway controller of cyclic-railway.lib.hh.js with N = 2, driven
// by 100 reactions of reproducible pseudo-random inputs.
import { make, random } from "./cyclic-railway.lib.hh.js";

const ex = make(2);

export const mach = ex.mach;
mach.outbuf = ex.drive(100, random(12345));
