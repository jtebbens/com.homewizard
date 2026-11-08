'use strict';

// phaseImbalanceA: spread between the most and least loaded phase, in amps (|I|, 0.1 A).
// Returns null unless all three phases reported a real number — a 1-phase meter must never
// get an imbalance value (the capability then stays absent).

const assert = require('assert');
const { phaseImbalanceA } = require('../lib/phase-imbalance');

assert.strictEqual(phaseImbalanceA([5, 5, 5]), 0, 'balanced = 0');
assert.strictEqual(phaseImbalanceA([14, 2, 6]), 12, 'max 14 - min 2');
assert.strictEqual(phaseImbalanceA([0, 0, 0]), 0, 'idle house = 0, not null');
assert.strictEqual(phaseImbalanceA([-3, 4, 1]), 3, 'direction ignored: |-3|=3, max 4 - min 1');
assert.strictEqual(phaseImbalanceA([10.04, 10, 10]), 0, 'rounds to 0.1 A (down)');
assert.strictEqual(phaseImbalanceA([10.06, 10, 10]), 0.1, 'rounds to 0.1 A (up)');
assert.strictEqual(phaseImbalanceA([16, 0, 0]), 16, 'one loaded phase, two idle (0 A is a real value)');

assert.strictEqual(phaseImbalanceA([5, undefined, undefined]), null, '1-phase meter -> null');
assert.strictEqual(phaseImbalanceA([5, 4, undefined]), null, 'L3 missing -> null');
assert.strictEqual(phaseImbalanceA([5, 4, NaN]), null, 'NaN -> null');
assert.strictEqual(phaseImbalanceA([5, 4, '3']), null, 'string -> null');
assert.strictEqual(phaseImbalanceA([5, 4]), null, 'fewer than three -> null');
assert.strictEqual(phaseImbalanceA(), null, 'no input -> null');

console.log('phase-imbalance: all assertions passed');
