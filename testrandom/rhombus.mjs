/*=====================================================================*/
/*    hiphop/testrandom/rhombus.mjs                                    */
/*    -------------------------------------------------------------    */
/*    Testing HipHop programs with the Rhombus circuit compiler        */
/*    (udem-dlteam/circuit-compilation, its `hiphop` package)          */
/*=====================================================================*/

/*---------------------------------------------------------------------*/
/*    The module                                                       */
/*    -------------------------------------------------------------    */
/*    Each program becomes a Rhombus module that imports the           */
/*    installed `hiphop` and `hiphop/testrandom` packages (`make       */
/*    install` in circuit-compilation) and prints the reactions as     */
/*    JSON. Only the subset of the language that the circuits          */
/*    support is generated: see the `config` of the "rhombus" system   */
/*    in test.mjs.                                                     */
/*---------------------------------------------------------------------*/
export { ReactiveMachine };
import { writeFileSync } from "node:fs";
import { spawnSync } from "child_process";

/*---------------------------------------------------------------------*/
/*    indent ...                                                       */
/*---------------------------------------------------------------------*/
function indent(lines) {
   return lines.map(l => "  " + l);
}

/*---------------------------------------------------------------------*/
/*    alternative ...                                                  */
/*    -------------------------------------------------------------    */
/*    `| first line`, the next lines aligned with the first one.       */
/*---------------------------------------------------------------------*/
function alternative(lines) {
   return ["| " + lines[0], ...indent(lines.slice(1))];
}

/*---------------------------------------------------------------------*/
/*    block ...                                                        */
/*    -------------------------------------------------------------    */
/*    The statements of `children` in sequence, as lines (never        */
/*    empty).                                                          */
/*---------------------------------------------------------------------*/
function block(children) {
   const lines = children.flatMap(json2rhombus);
   return lines.length === 0 ? ["nothing"] : lines;
}

/*---------------------------------------------------------------------*/
/*    json2rhombus ...                                                 */
/*    -------------------------------------------------------------    */
/*    A statement of the JSON program as lines of the `hiphop`         */
/*    syntax, indented relative to the statement.                      */
/*---------------------------------------------------------------------*/
function json2rhombus(o) {
   switch (o.node) {
      case "nothing":
      case "atom": // with `expr: 0`, an atom computes a constant: nothing
	 return ["nothing"];
      case "pause":
	 return ["pause"];
      case "emit":
	 return [`emit ${o.signame}`];
      case "exit":
	 return [`exit ${o.trapName}`];
      case "seq":
	 return o.children.flatMap(json2rhombus);
      case "loop":
	 return ["loop:", ...indent(block(o.children))];
      case "trap":
	 return [`trap ${o.trapName}:`, ...indent(block(o.children))];
      case "local":
	 return o.signals.reduceRight(
	    (body, s) => [`signal ${s}:`, ...indent(body)],
	    block(o.children));
      case "par":
	 switch (o.children.length) {
	    case 0: return ["nothing"];
	    case 1: return block(o.children);
	    default: return ["fork", ...o.children.flatMap(c => alternative(block([c])))];
	 }
      case "if":
	 if (o.func?.node === "sig" && o.func.prop === "now") {
	    return [`present ${o.func.value}`,
		    ...alternative(block([o.children[0]])),
		    ...alternative(block([o.children[1]]))];
	 } else {
	    throw new TypeError("Rhombus: unsupported test " + JSON.stringify(o.func));
	 }
      default:
	 throw new TypeError("Rhombus: unsupported node " + o.node);
   }
}

/*---------------------------------------------------------------------*/
/*    rhombusBool ...                                                  */
/*---------------------------------------------------------------------*/
function rhombusBool(b) {
   return b ? "#true" : "#false";
}

/*---------------------------------------------------------------------*/
/*    makeProg ...                                                     */
/*    -------------------------------------------------------------    */
/*    The module running `prog` on `events`. Every signal of the       */
/*    module is given both ways (HipHop's INOUT): in an event, a       */
/*    signal is present when it is a key, whatever its value.          */
/*---------------------------------------------------------------------*/
function makeProg(o, events) {
   const signals = o.signals;
   const decl = signals.length > 0 ? [`  out: ${signals.join("; ")}`] : [];
   const io = signals.length > 0
      ? ["def_hiphop_io io:", `  inout: ${signals.join("; ")}`]
      : ["def_hiphop_io io"];
   const evts = events.map(e =>
      "{" + signals.map(s => `"${s}": ${rhombusBool(e && (s in e))}`).join(", ") + "}");
   return [
      "#lang rhombus",
      "// generated by testrandom",
      "import:",
      "  hiphop open",
      "  hiphop/testrandom open",
      "",
      "hiphop prog:",
      ...decl,
      ...indent(block(o.children)),
      "",
      ...io,
      "",
      "run(Program(prog, io),",
      `    [${evts.join(",\n     ")}])`,
      ""
   ].join("\n");
}

/*---------------------------------------------------------------------*/
/*    ReactiveMachine ...                                              */
/*---------------------------------------------------------------------*/
class ReactiveMachine {
   #rhmfile = "/tmp/prog.hh.rhm";

   events = [];
   opts = {};
   file;
   prog;

   constructor(prog, opts) {
      this.file = opts?.file || this.#rhmfile;
      this.opts = opts;
      this.prog = prog.tojson();
      // fail now (a "compilation" error) on what the circuits don't support
      block(this.prog.children);
   }

   name() {
      return this.opts?.name || "rhombus";
   }

   react(e) {
      this.events.push(e);
   }

   reactDebug(e) {
      return this.react(e);
   }

   end() {
      writeFileSync(this.file, makeProg(this.prog, this.events));
      this.events = [];
      return this.run(this.file);
   }

   run(file) {
      const racket = process.env.HIPHOP_RT_RACKET || "racket";
      const child = spawnSync(racket, [file]);
      if (child.error) {
	 throw new Error(`Rhombus: cannot run "${racket}" (set HIPHOP_RT_RACKET): ${child.error}`);
      }
      const out = child.stdout.toString();
      try {
	 return JSON.parse(out);
      } catch (e) {
	 // the program does not compile or run: a failure to shrink
	 const msg = child.stderr.toString().split("\n")[0];
	 return [{ status: "error", reason: "racket", msg, signals: {} }];
      }
   }

   outConf(dir, suffix, { prog, events }) {
      const target = `${dir}/${this.name()}${suffix}.hh.rhm`;
      writeFileSync(target, makeProg(prog.tojson(), events) + `\n// racket ${target}\n`);
      return target;
   }
}
