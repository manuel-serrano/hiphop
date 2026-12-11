// The pumping-station controller of cyclic-pumps.lib.hh.js with N = 1,
// driven by 100 reactions of reproducible pseudo-random inputs.
import { make, random } from "./cyclic-pumps.lib.hh.js";

const ex = make(1);

export const mach = ex.mach;
mach.outbuf = ex.drive(100, random(12345));
