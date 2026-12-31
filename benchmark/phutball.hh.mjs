#!/bin/env -S node --allow-natives-syntax --enable-source-maps --no-warnings --stack-size=4000 --loader @hop/hiphop/lib/hiphop-loader.mjs
import * as hh from "@hop/hiphop";
import { bench, report, paddingL, mergeResults } from "./benchmark.mjs";

//==============================================================================
const dirOffsets = {
    n:  [ 0, -1],
    s:  [ 0,  1],
    e:  [ 1,  0],
    w:  [-1,  0],
    nw: [-1, -1],
    ne: [ 1, -1],
    sw: [-1,  1],
    se: [ 1,  1],
}

function nextTurn(cur) {
    return cur === "left" ? "right" : "left"
}

hiphop module Start() {
    inout thisOccupant;
    inout nextOccupant;
    out nextMark;
    in valid;

    if (thisOccupant.preval == "ball") {
        if (nextOccupant.preval == "stone") {
            emit nextMark()
            if (valid.now) {
                emit thisOccupant("none")
                emit nextOccupant("none")
            }
        }
    }
}

hiphop module Continue() {
    in thisMark;
    inout nextOccupant;
    out nextMark;
    in valid;

    if (thisMark.now) {
        if (nextOccupant.preval == "stone") {
            emit nextMark()
            if (valid.now) {
                emit nextOccupant("none")
            }
        }
    }
}

hiphop module Land() {
    in thisMark;
    inout nextOccupant;
    out valid;

    if (thisMark.now) {
        if (nextOccupant.preval == "none") {
            emit valid()
            emit nextOccupant("ball")
        }
    }
}

hiphop module Win() {
    in thisMark;
    out valid;
    out win;

    if (thisMark.now) {
        emit valid()
        emit win()
    }
}

function stageGame(width, height) {
    const inXBounds = x => x >= 0 && x < width
    const inYBounds = y => y >= 0 && y < height
    const inBounds = (x, y) => inXBounds(x) && inYBounds(y)
    const acrossGoal = (x, y) => !inXBounds(x) && inYBounds(y)

    const centerX = Math.floor(width/2)
    const centerY = Math.floor(height/2)

    const xs = [...Array(width).keys()]
    const ys = [...Array(height).keys()]

    function jumpInsts(dir) {
        return hiphop {
            fork ${xs.map(x => ys.map(y => {
                const nextX = x + dirOffsets[dir][0]
                const nextY = y + dirOffsets[dir][1]

                const thisOccupant = `occupant_${x}_${y}`
                const thisMark = `mark_${x}_${y}`
                const nextOccupant = `occupant_${nextX}_${nextY}`
                const nextMark = `mark_${nextX}_${nextY}`

                if (inBounds(nextX, nextY)) {
                    return hiphop {
                        fork {
                            run Start() {
                                jumpValid as valid,
                                ${thisOccupant} as thisOccupant,
                                ${nextOccupant} as nextOccupant,
                                ${nextMark} as nextMark
                            }
                        } par {
                            run Continue() {
                                jumpValid as valid,
                                ${thisMark} as thisMark,
                                ${nextOccupant} as nextOccupant,
                                ${nextMark} as nextMark
                            }
                        } par {
                            run Land() {
                                jumpValid as valid,
                                ${thisMark} as thisMark,
                                ${nextOccupant} as nextOccupant
                            }
                        }
                    }
                }
                if (acrossGoal(nextX, nextY)) {
                    return hiphop {
                        run Win() {
                            jumpValid as valid,
                            ${thisMark} as thisMark,
                            ${nextX < 0 ? "winRight" : "winLeft"} as win
                        }
                    }
                }
                return []
            }))}
        }
    }

    return hiphop module() {
        // Core signals
        in command;
        out valid;
        out win;

        // More signals
        out ...${xs.flatMap(x => ys.map(y => `occupant_${x}_${y}`))};
        out whoseTurn;

        // Internal signals
        out ...${xs.flatMap(x => ys.flatMap(y => `mark_${x}_${y}`))};
        signal jumpValid;
        signal continuingJump;
        signal winLeft, winRight;

        loop {
            // Handle reset
            if (command.nowval === "reset") {
                emit continuingJump(false)
                emit win(undefined)
                emit whoseTurn("right")
                ${xs.map(x => ys.map(y => hiphop {
                    emit ${`occupant_${x}_${y}`}(
                        x === centerX && y === centerY
                            ? "ball"
                            : "none"
                    )
                }))}
            }

            if (continuingJump.preval) {
                // Handle endTurn
                if (command.nowval === "endTurn") {
                    emit valid()
                    emit continuingJump(false)
                    emit whoseTurn(nextTurn(whoseTurn.preval))

                    // Detect win due to ball position at end of turn
                    ${[0, width-1].map(x => ys.map(y => hiphop {
                        if (this[`occupant_${x}_${y}`].preval === "ball") {
                            emit win(x === 0 ? "right" : "left")
                        }
                    }))}
                }
            } else {
                // Handle placement
                ${xs.map(x => ys.map(y => hiphop {
                    if (command.nowval === `place_${x}_${y}`)
                        if (this[`occupant_${x}_${y}`].preval === "none") {
                            emit valid()
                            emit ${`occupant_${x}_${y}`}("stone")
                            emit whoseTurn(nextTurn(whoseTurn.preval))
                        }
                }))}
            }

            // Handle jumps: one branch per direction, in an if-else ladder
            fork {
                if (command.nowval == "jump_n") {
                    ${jumpInsts("n")}
                } else if (command.nowval == "jump_s") {
                    ${jumpInsts("s")}
                } else if (command.nowval == "jump_e") {
                    ${jumpInsts("e")}
                } else if (command.nowval == "jump_w") {
                    ${jumpInsts("w")}
                } else if (command.nowval == "jump_nw") {
                    ${jumpInsts("nw")}
                } else if (command.nowval == "jump_ne") {
                    ${jumpInsts("ne")}
                } else if (command.nowval == "jump_sw") {
                    ${jumpInsts("sw")}
                } else if (command.nowval == "jump_se") {
                    ${jumpInsts("se")}
                }
            } par {
                if (winLeft.now) {
                    emit win("left")
                }
            } par {
                if (winRight.now) {
                    emit win("right")
                }
            } par {
                if (jumpValid.now) {
                    emit valid()
                    emit continuingJump(true)
                }
            }

            yield
        }
    }
}

//==============================================================================
function run(opts) {
    const runGame = (width, height, moves) => {
        const mkPrgm = () => stageGame(width, height)
        const mkMach = (prgm) => new hh.ReactiveMachine(prgm, opts)
        const run = (mach) => {
            const dumpState = () => {
                const occupants = []
                for (let y = 0; y < height; y++) {
                    const row = []
                    for (let x = 0; x < width; x++) {
                        const occupant = mach.signals[`occupant_${x}_${y}`].nowval
                        row.push(occupant)
                    }
                    occupants.push(row)
                }

                const state = JSON.stringify({
                    valid: mach.signals.valid.now,
                    win: mach.signals.win.nowval ?? null,
                    whoseTurn: mach.signals.whoseTurn.nowval,
                    occupants
                })

                mach.outbuf += `< ${state}\n`
            }

            const checkValid = () => {
                if (!mach.signals.valid.now) {
                    throw Error("move was unexpectedly marked invalid")
                }
            }

            const checkNotWin = () => {
                if (mach.signals.win.nowval ?? false) {
                    throw Error("mid-game move was marked as a win")
                }
            }

            const endTurn = () => {
                checkNotWin()
                mach.outbuf += `> endTurn()\n`
                mach.react({ command: `endTurn` })
                checkValid()
                dumpState()
            }

            const place = (x, y) => {
                checkNotWin()
                mach.outbuf += `> place(${x}, ${y})\n`
                mach.react({ command: `place_${x}_${y}` })
                checkValid()
                dumpState()
            }

            const jump = (...dirs) => {
                mach.outbuf += `> jump(${dirs.join(", ")})\n`
                for (let dir of dirs) {
                    checkNotWin()
                    mach.react({ command: `jump_${dir}` })
                    checkValid()
                    dumpState()
                }
                if (!mach.signals.win.nowval) {
                    endTurn()
                }
            }

            mach.outbuf = ""
            mach.react({ command: "reset" })
            dumpState()

            moves(place, jump)

            if (!mach.signals.win.nowval) {
                throw Error("no winner at end of game")
            }
        }

        return bench(mkPrgm, mkMach, run)
    }

    process.stdout.write(paddingL(opts.name, 10) + "... ");

    // The game from my SYNCHRON talk
    const slideshow = runGame(9, 7, (place, jump) => {
        place(3, 3)
        place(5, 3)
        jump("w")

        place(3, 3)
        place(1, 3)
        jump("e", "e")

        place(5, 2)
        place(7, 3)
        jump("nw")

        place(5, 1)
        place(3, 2)
        jump("e")

        place(5, 2)
        place(7, 2)

        jump("se", "w", "nw", "sw", "w")
    })

    const robby_v_adam = runGame(19, 15, (place, jump) => {
        place(6, 9)
        place(11, 6)
        place(10, 4)
        place(10, 3)
        place(11, 7)
        place(12, 3)
        place(12, 8)
        place(13, 9)
        place(13, 11)
        place(14, 7)
        place(8, 6)
        place(8, 3)
        jump("nw")
        place(14, 5)
        place(5, 5)
        place(7, 4)
        place(6, 6)
        jump("n", "e", "se", "s", "e", "ne")
        jump("nw", "nw", "sw")
        place(11, 4)
        place(8, 5)
        place(6, 5)
        jump("sw", "w", "n", "se")
        place(9, 5)
        place(1, 6)
        place(10, 4)
        place(2, 4)
        place(13, 4)
        place(6, 5)
        place(6, 4)
        place(4, 3)
        jump("nw", "e")
        place(2, 8)
        place(8, 4)
        place(12, 7)
        jump("e", "e", "e")
        place(13, 4)
        place(13, 5)
        jump("sw", "s", "se", "sw")
        place(17, 12)
        place(11, 11)
        place(11, 10)
        place(10, 9)
        jump("nw", "e")
        place(11, 10)
        place(11, 9)
        jump("nw", "s")
        place(13, 10)
        jump("e", "e")
        place(15, 10)
        place(16, 10)
        place(15, 11)
        place(16, 12)
        place(17, 10)
        jump("se", "n", "n", "sw", "n")
        place(16, 9)
        place(16, 7)
        jump("e")
        place(16, 9)
        place(16, 8)
        jump("w", "ne", "w")
        place(16, 7)
        place(15, 8)
        jump("e")
        place(16, 8)
        place(16, 6)
        place(13, 10)
        place(18, 7)
        jump("nw")
        place(16, 6)
        jump("se", "sw", "n")
        place(16, 7)
        place(15, 6)
        jump("e", "e")
    })

    const adam_v_zc = runGame(19, 15, (place, jump) => {
        place(8, 7)
        place(9, 8)
        jump("w")
        place(8, 8)
        place(6, 7)
        jump("se", "n")
        place(8, 7)
        place(10, 6)
        jump("w", "w")
        place(6, 8)
        place(6, 10)
        place(8, 10)
        jump("se", "sw")
        place(6, 10)
        place(5, 10)
        jump("n", "se", "ne")
        place(0, 12)
        place(12, 8)
        place(0, 11)
        place(14, 7)
        place(8, 9)
        place(10, 9)
        jump("w")
        place(8, 9)
        place(11, 9)
        jump("e", "e")
        place(11, 7)
        jump("n", "w", "n")
        place(0, 10)
        place(13, 5)
        place(7, 5)
        place(15, 6)
        place(5, 6)
        place(11, 5)
        place(14, 5)
        jump("e", "e")
        jump("s")
        place(17, 8)
        place(12, 7)
        place(13, 8)
        jump("w", "w")
        place(15, 8)
        place(10, 7)
        place(9, 8)
        place(8, 10)
        place(11, 9)
        jump("w", "s", "sw")
        place(8, 11)
        place(0, 9)
        jump("e")
        place(8, 11)
        place(10, 10)
        jump("w")
        place(8, 10)
        place(10, 11)
        jump("ne")
        place(8, 11)
        place(12, 10)
        jump("se", "w")
        place(10, 10)
        jump("w")
        place(8, 11)
        place(12, 8)
        jump("e", "ne", "s")
        place(2, 9)
        place(14, 9)
        jump("sw")
        place(17, 6)
        place(10, 10)
        place(10, 9)
        jump("nw")
        place(12, 9)
        place(15, 6)
        jump("e", "e", "e", "n")
        place(14, 5)
        place(14, 4)
        place(12, 5)
        jump("n", "w", "ne")
        place(14, 4)
        place(12, 6)
        jump("sw", "sw")
        place(13, 7)
        place(10, 6)
        place(10, 4)
        place(9, 5)
        place(15, 6)
        place(3, 6)
        place(3, 5)
        place(1, 6)
        jump("nw", "sw", "w", "w", "ne")
        place(4, 5)
        place(5, 6)
        place(5, 7)
        jump("s", "se")
        place(5, 9)
        place(5, 8)
        jump("sw")
        place(7, 6)
        place(3, 10)
        place(3, 7)
        place(2, 10)
        jump("w", "ne")
        place(2, 6)
        place(3, 6)
        jump("n", "sw")
        place(2, 5)
        place(2, 6)
        jump("n", "se")
        place(2, 8)
        place(1, 9)
        jump("sw")
    })

    const res = mergeResults(mergeResults(slideshow, robby_v_adam), adam_v_zc)
    console.log(report(res))
    console.error(JSON.stringify(res))
}

console.log("phutball...")
run({ name: "nonative", native: "none" });
run({ name: "auto", native: "force", "%forceJit": true });
// run({ name: "uncycle", uncycle: true, native: "auto", "%forceJit": true });
