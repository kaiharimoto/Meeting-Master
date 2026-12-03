'use strict';

// How many recordings are on their way to the home server right now. The
// operator window asks before it closes on one: closing mid-upload quit
// without a word, and nothing had reached the home PC (found by review).

let count = 0;

function begin() {
  count += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    count -= 1;
  };
}

function inFlight() {
  return count > 0;
}

module.exports = { begin, inFlight };
