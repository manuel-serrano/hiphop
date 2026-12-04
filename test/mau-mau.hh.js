import * as hh from "@hop/hiphop";

/*

This simulates a game of Mau-Mau, following the rules on Wikipedia
(https://en.wikipedia.org/wiki/Mau-Mau_(card_game)). The code is
organized as a single loop containing a sequential composition of the
four players. For most turns, each player plays a card matching either
the suit or the value of the top card of the discard pile (or if they
cannot, draws) and then pauses, where they read the previous instant's
values of the discardPile, the drawPile, their hand, compuate a legal
play and then enact it, emitting updated values to those same signals.

Each of the draw pile, discard pile, and the hand signals hold an
array (the top card in the draw and discard piles are at the front of
the array) of objects that contain two properties: `suit` and
`value`. The suit property must be one of the strings "♥", "♠", "♦",
or "♣", and the value field must be "K" (for king), "Q" (for queen),
"J" (for jack), "A" (for ace), 10, 9, 8, or 7.

There are a few special situations, based on the rules of Mau-Mau:

- When a 7 is played, the next player has to draw two cards (but can
  still play); this is handled by the player doing the draws themselves.

- When an 8 is played, the player that plays the 8 sets the skip
  signal for the player downstream of them, causing that player to do
  nothing (so play passes to the player afterwards in the same
  instant).

- When a Jack is played, the protocol is that the player that plays
  the Jack adjusts to be the suit they want the next player to follow
  with. That is, if one player has the Jack of diamonds, and they want
  the next player to play with hearts, they just adjust the card they
  play to be the Jack of hearts before playing it. In the current
  version, however, the player never changes the suit of the Jack,
  just making the next player follow whatever suit the Jack they
  happen to have is.

- When a player plays an Ace, they have to play two cards and the
  second card must also be from the same suit as the Ace. One
  interpretation of the rules on Wikipedia suggest that a second Ace
  could also be played but that seems questionable so we don't do it
  here.

The business about saying "mau" or "mau mau" is not modelled, neither
is the scoring; a player wins when they go out.

*/

function MauMau(random) {
  return hiphop module Main() {
    out p1Skip, p2Skip, p3Skip, p4Skip;
    out p1DrawTwo, p2DrawTwo, p3DrawTwo, p4DrawTwo;
    out p1Hand, p2Hand, p3Hand, p4Hand;
    out discardPile, drawPile;
    out winner;
    let initialCards = shuffledDeck(random);
    let handSize = 5;
    emit p1Hand(initialCards.slice(handSize*0,handSize*1));
    emit p2Hand(initialCards.slice(handSize*1,handSize*2));
    emit p3Hand(initialCards.slice(handSize*2,handSize*3));
    emit p4Hand(initialCards.slice(handSize*3,handSize*4));
    emit discardPile([initialCards[handSize*4]]);
    emit drawPile(initialCards.slice(handSize*4+1));
    yield;
    gameOver: fork {
      loop {
        run ${Player(random)}() {
          p1Skip as meSkip,
          p2Skip as nextSkip,
          p1DrawTwo as meDrawTwo,
          p2DrawTwo as nextDrawTwo,
          p1Hand as myHand,
          discardPile, drawPile
        };
        run ${Player(random)}() {
          p2Skip as meSkip,
          p3Skip as nextSkip,
          p2DrawTwo as meDrawTwo,
          p3DrawTwo as nextDrawTwo,
          p2Hand as myHand,
          discardPile, drawPile
        };
        run ${Player(random)}() {
          p3Skip as meSkip,
          p4Skip as nextSkip,
          p3DrawTwo as meDrawTwo,
          p4DrawTwo as nextDrawTwo,
          p3Hand as myHand,
          discardPile, drawPile
        };
        run ${Player(random)}() {
          p4Skip as meSkip,
          p1Skip as nextSkip,
          p4DrawTwo as meDrawTwo,
          p1DrawTwo as nextDrawTwo,
          p4Hand as myHand,
          discardPile, drawPile
        };
      }
    } par {
      loop {
        fork {
          if (p1Hand.nowval.length === 0) { emit winner("p1"); break gameOver; }
        } par {
          if (p2Hand.nowval.length === 0) { emit winner("p2"); break gameOver; }
        } par {
          if (p3Hand.nowval.length === 0) { emit winner("p3"); break gameOver; }
        } par {
          if (p4Hand.nowval.length === 0) { emit winner("p4"); break gameOver; }
        };
        yield;
      }
    }
  }
}


function Player(random) {
  return hiphop module () {
    in meSkip, nextSkip, meDrawTwo, nextDrawTwo;
    inout myHand, discardPile, drawPile;
    out won;
    if (! meSkip.pre) {
      let legalplay = computePlay(random,
                                  discardPile.preval, drawPile.preval,
                                  myHand.preval, meDrawTwo.pre);
      emit discardPile(legalplay.discardPile);
      emit drawPile(legalplay.drawPile);
      emit myHand(legalplay.hand);
      if (legalplay.discarded) {
        if (discardPile.nowval[0].value == 8)
          emit nextSkip(true);
        if (discardPile.nowval[0].value == 7)
          emit nextDrawTwo(true);
      }
      yield;
    }
  }
}

function computePlay(random, origDiscardPile, origDrawPile, origHand, meDrawTwo) {
  let discardPile = origDiscardPile;
  let drawPile = origDrawPile;
  let hand = origHand;

  const drawCard = () => {
    if (drawPile.length === 0) {
      drawPile = discardPile.slice(1);
      shuffle(random, drawPile);
      discardPile = [discardPile[0]];
    }
    // make sure we keep "A"s at the "front" of the
    // hand so we try to play them as soon as possible
    // there are some degenerate situations that can
    // happen if all four players have acces and always
    // put off trying to play them.
    const drawnCard = drawPile[0];
    if (drawnCard.value === "A") {
      hand = [drawnCard].concat(hand);
    } else {
      hand = hand.concat([drawnCard])
    }
    drawPile = drawPile.slice(1);
    return drawnCard;
  }

  if (meDrawTwo) {
    drawCard();
    drawCard();
  }

  for (const card of hand) {
    const cardsToPlay = canPlay(card, hand, discardPile[0])
    if (cardsToPlay) {
      return { discardPile: cardsToPlay.concat(discardPile),
	       drawPile: drawPile,
	       hand: hand.filter(item => !cardsToPlay.includes(item)),
	       discarded: true};
    }
  }
  const drawnCard = drawCard();
  const cardsToPlay2 = canPlay(drawnCard, hand, discardPile[0]);
  if (cardsToPlay2) {
    return { discardPile: cardsToPlay2.concat(discardPile),
	     drawPile: drawPile,
	     hand: hand.filter(item => !cardsToPlay2.includes(item)),
	     discarded: true};
  }
  return { discardPile : discardPile,
	   drawPile : drawPile,
	   hand: hand,
	   discarded: false};
}

// canPlay : card listof(card) card -> non-empty-vectorof(card) or false
// determines if it is legal to play `card` when the discard pile has `discardTop` on it
// returns the cards played from the hand if legal and false if not legal
function canPlay(card, hand, discardTop) {
  if (card.value === discardTop.value
      || card.suit === discardTop.suit
      || card.value === "J") {
    if (card.value === "A") {
      for (const secondCard of hand) {
	if (secondCard.suit === card.suit &&
	    secondCard.value !== "A") {
	  return [secondCard, card];
	}
      }
    } else {
      return [card];
    }
  }
  return false;
}

function makeRandom(seed) {
  let state = (seed % 2147483646) + 1;
  const a = 48271;
  const m = 2147483647;
  return function nextInt(bound) {
    state = (a * state) % m;
    return Math.floor((state / m) * bound);
  };
}

function shuffledDeck(random) {
  let cards = [];
  for (const suit of ["♥", "♠", "♦", "♣"]) {
    for (const value of ["A", "K", "Q", "J", 10, 9, 8, 7]) {
      cards.push({suit: suit, value: value});
    }
  }
  shuffle(random, cards);
  return cards;
}

function shuffle(random, cards) {
  for (let i = cards.length - 1; i > 0; i--) {
    const j = random(i + 1);
    const tmp = cards[i];
    cards[i] = cards[j];
    cards[j] = tmp;
  }
}

function playMauMau(seed) {
  const mach = new hh.ReactiveMachine(MauMau(makeRandom(seed)), {loopSafe: false});
  mach.outbuf = "playing with seed" + seed + "\n";
  while (true) {
    const show = cards => cards.map(c => `${c.value}${c.suit}`).join(" ");
    let sigs = mach.react();
    mach.outbuf += "discard: " + show(mach.signals.discardPile.nowval) + "\n";
    mach.outbuf += "draw:    " + show(mach.signals.drawPile.nowval) + "\n";
    mach.outbuf += "p1:      " + show(mach.signals.p1Hand.nowval) + "\n";
    mach.outbuf += "p2:      " + show(mach.signals.p2Hand.nowval) + "\n";
    mach.outbuf += "p3:      " + show(mach.signals.p3Hand.nowval) + "\n";
    mach.outbuf += "p4:      " + show(mach.signals.p4Hand.nowval) + "\n";
    mach.outbuf += "\n";
    if (mach.signals.winner.now) {
      mach.outbuf += `${mach.signals.winner.nowval} wins\n`
      break;
    }
  }
  return mach
}

export const mach = playMauMau(42);
const mach2 = playMauMau(2);
const mach3 = playMauMau(3);
const mach4 = playMauMau(4);
const mach5 = playMauMau(5);
const mach6 = playMauMau(6);

mach.outbuf +=
    "\n" + mach2.outbuf
  + "\n" + mach3.outbuf
  + "\n" + mach4.outbuf
  + "\n" + mach5.outbuf
  + "\n" + mach6.outbuf
