import assert from 'node:assert/strict';
import { DEFAULT_POLICY, inspectDesk, matchAt } from '../src/custody/docket.js';
import { holdingReview } from '../src/service/holds.js';
import { reviewHandover } from '../src/service/handover.js';
import { movementLedger } from '../src/service/ledger.js';
import { openSlip, sealSlip } from '../src/storage/slip.js';
import { openWitness, sealWitness } from '../src/storage/witness.js';
import { inspectRegister } from '../src/wire/register.js';
import { beforePickup, dispatched, fullCase, packAt, request } from './fixtures.js';

const full = fullCase();
const damaged = packAt('foyer', 'damaged-copy', { ...dispatched, id: 'decoy-dispatch' });
damaged[damaged.length - 1]! ^= 1;
const marked = inspectRegister(damaged);
assert.deepEqual(marked.records.map(record => record.status), ['damaged']);
const before = holdingReview(beforePickup(), DEFAULT_POLICY, 32, 'gallery');
assert.equal(before.reviewed[0]?.pickup, 'ready');
const report = matchAt(beforePickup(), DEFAULT_POLICY, 32, request.id);
assert.equal(report.item, 'pouch');
const docket = inspectDesk([...full, damaged], DEFAULT_POLICY, 34);
assert.equal(docket.cases[0]?.phase, 'collected');
assert.equal(docket.intakeIssues[0]?.reason, 'record-damaged');
const movement = movementLedger(full, DEFAULT_POLICY, 'gallery', 1, 34);
assert.equal(movement.transfers[0]?.receipt?.minute, 30);
const witness = sealWitness([...full, damaged], { item: 'pouch', minute: 34, policy: DEFAULT_POLICY });
const opened = openWitness(witness);
assert.equal(opened.receipt.pickup, 'take-pouch');
assert.equal(opened.receipt.counter, 'gallery');
const foundDiverted = {
  id: 'found-parcel', item: 'parcel', kind: 'found' as const, minute: 10, counter: 'east',
  family: 'case', color: 'black', marks: ['handle', 'label'],
};
const sealedDiverted = {
  id: 'seal-parcel', item: 'parcel', kind: 'sealed' as const, minute: 12, counter: 'east', seal: 'seal-p',
};
const shippedWest = {
  id: 'ship-parcel', item: 'parcel', kind: 'dispatch' as const, minute: 20, from: 'east', to: 'west',
  seal: 'seal-p', until: 60,
};
const divertedSouth = {
  id: 'divert-parcel', item: 'parcel', kind: 'reroute' as const, minute: 25, counter: 'east',
  dispatch: 'ship-parcel', to: 'south', seal: 'seal-p',
};
const westStaleReceipt = {
  id: 'west-parcel', item: 'parcel', kind: 'receive' as const, minute: 28, counter: 'west',
  dispatch: 'ship-parcel', seal: 'seal-p',
};
const southArrival = {
  id: 'south-parcel', item: 'parcel', kind: 'receive' as const, minute: 30, counter: 'south',
  dispatch: 'ship-parcel', seal: 'seal-p',
};
const eastBook = packAt('east', 'east-parcel-book', foundDiverted, sealedDiverted, shippedWest, divertedSouth);
const westBook = packAt('west', 'west-parcel-book', westStaleReceipt);
const southBook = packAt('south', 'south-parcel-book', southArrival);
const divertedInputs = [eastBook, westBook, southBook];

const divertedDesk = inspectDesk(divertedInputs, DEFAULT_POLICY, 40);
assert.equal(divertedDesk.cases.find(c => c.item === 'parcel')?.counter, 'south');
assert.equal(divertedDesk.cases.find(c => c.item === 'parcel')?.receiving, null);
assert.equal(
  divertedDesk.refused.find(r => r.id === 'west-parcel')?.reason,
  'receipt arrived under a superseded handover authorization',
);
const handover = reviewHandover(divertedInputs, DEFAULT_POLICY, 40, 'parcel', 'ship-parcel');
assert.equal(handover.status, 'fulfilled');
assert.equal(handover.effectiveTo, 'south');
assert.equal(handover.authorization, 'south-parcel');
assert.deepEqual(handover.reroutes.map(r => r.to), ['south']);
const slip = sealSlip(divertedInputs, { item: 'parcel', dispatch: 'ship-parcel', minute: 40, policy: DEFAULT_POLICY });
const checked = openSlip(slip);
assert.equal(checked.verified, true);
assert.equal(checked.review.refusals[0]?.id, 'west-parcel');
const divertedMovements = movementLedger(divertedInputs, DEFAULT_POLICY, 'east', 1, 40);
assert.equal(divertedMovements.transfers[0]?.effectiveTo, 'south');

console.log(JSON.stringify({
  damage: docket.intakeIssues[0]?.reason,
  eligibleAtGallery: report.item,
  receiptAtMinute: movement.transfers[0]?.receipt?.minute,
  sealedPickup: opened.receipt.pickup,
  verified: opened.verified,
  divertedTo: handover.effectiveTo,
  supersededReceipt: handover.refusals[0]?.id,
  slipVerified: checked.verified,
}));
