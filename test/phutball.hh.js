import * as hh from "@hop/hiphop";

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

    // The instantiations of the rules for a jump in direction `dir`, one set per
    // cell, and what a successful jump does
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
const width = 9
const height = 7

export const mach = new hh.ReactiveMachine(stageGame(width, height))
mach.outbuf = ""

function dumpState() {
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

function endTurn() {
    mach.outbuf += `> endTurn()\n`
    mach.react({ command: `endTurn` })
    dumpState()
}

function place(x, y) {
    mach.outbuf += `> place(${x}, ${y})\n`
    mach.react({ command: `place_${x}_${y}` })
    dumpState()
}

function jump(...dirs) {
    mach.outbuf += `> jump(${dirs.join(", ")})\n`
    for (let dir of dirs) {
        mach.react({ command: `jump_${dir}` })
        dumpState()
    }
    endTurn()
}

//==============================================================================
// Run the example game from the slides
mach.react({ command: "reset" })
dumpState()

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
