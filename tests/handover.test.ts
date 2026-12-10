import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectDesk, DEFAULT_POLICY as policy } from '../src/custody/docket.js';
import { assemble } from '../src/custody/intake.js';
import { reviewHandover, foreignRerouteRefusals } from '../src/service/handover.js';
import { holdingReview } from '../src/service/holds.js';
import { movementLedger } from '../src/service/ledger.js';
import { openSlip, sealSlip } from '../src/storage/slip.js';
import { fingerprint, sum, WireFault } from '../src/wire/bytes.js';
import { encodeEvent, decodeEvent, parseEvent } from '../src/wire/event.js';
import { inspectRegister } from '../src/wire/register.js';
import { packAt } from '../examples/fixtures.js';
import type { Dispatch, Event, Found, Reroute, Receive, Sealed } from '../src/wire/event.js';

const found: Found = {
  id: 'found-case', item: 'case-x', kind: 'found', minute: 10, counter: 'east',
  family: 'bag', color: 'navy', marks: ['strap', 'tag'],
};
const sealed: Sealed = {
  id: 'seal-case', item: 'case-x', kind: 'sealed', minute: 12, counter: 'east', seal: 'seal-x',
};
const ship: Dispatch = {
  id: 'ship-1', item: 'case-x', kind: 'dispatch', minute: 20, from: 'east', to: 'west',
  seal: 'seal-x', until: 60,
};
const rerouteToSouth: Reroute = {
  id: 'reroute-south', item: 'case-x', kind: 'reroute', minute: 25, counter: 'east',
  dispatch: 'ship-1', to: 'south', seal: 'seal-x',
};
const westReceipt: Receive = {
  id: 'west-receipt', item: 'case-x', kind: 'receive', minute: 28, counter: 'west',
  dispatch: 'ship-1', seal: 'seal-x',
};
const southReceipt: Receive = {
  id: 'south-receipt', item: 'case-x', kind: 'receive', minute: 30, counter: 'south',
  dispatch: 'ship-1', seal: 'seal-x',
};

const eastBase = () => packAt('east', 'east-book', found, sealed, ship);

test('reroute event has a stable binary roundtrip and keeps its dispatch link', () => {
  const raw = encodeEvent(rerouteToSouth);
  const decoded = decodeEvent(raw);
  assert.deepEqual(decoded, rerouteToSouth);
  assert.deepEqual(encodeEvent(decoded), raw);
  assert.throws(() => parseEvent({ ...rerouteToSouth, to: 'east' }), WireFault);
  assert.throws(() => parseEvent({ ...rerouteToSouth, spare: 1 }), WireFault);
});

test('a receipt before the reroute fulfils the original authorization and the later reroute is refused', () => {
  // Story: the east receipt really arrived before the diversion.
  const west = packAt('west', 'west-book', { ...westReceipt, minute: 23 });
  const lateReroute = packAt('east', 'diversion', { ...rerouteToSouth, minute: 25 });
  const inputs = [eastBase(), west, lateReroute];
  const desk = inspectDesk(inputs, policy, 40);
  const row = desk.cases[0]!;
  assert.equal(row.phase, 'held');
  assert.equal(row.counter, 'west');
  assert.equal(row.receiving, null);
  assert.deepEqual(desk.refused.map(r => [r.id, r.reason]), [
    ['reroute-south', 'reroute has no matching in-transit dispatch'],
  ]);
  const review = reviewHandover(inputs, policy, 40, 'case-x', 'ship-1');
  assert.equal(review.status, 'fulfilled');
  assert.equal(review.effectiveTo, 'west');
  assert.equal(review.receipt?.id, 'west-receipt');
  assert.equal(review.reroutes.length, 0);
  assert.equal(review.refusals[0]?.id, 'reroute-south');
});

test('after a reroute only the new counter can receive; a matching old-counter receipt is refused material', () => {
  const diversion = packAt('east', 'diversion', rerouteToSouth);
  const stale = packAt('west', 'stale-book', westReceipt);
  const inputs = [eastBase(), diversion, stale];
  const desk = inspectDesk(inputs, policy, 40);
  const row = desk.cases[0]!;
  assert.equal(row.phase, 'dispatched');
  assert.equal(row.counter, 'east');
  assert.equal(row.receiving?.counter, 'south');
  assert.equal(row.receiving?.originalCounter, 'west');
  assert.deepEqual(row.receiving?.reroutes.map(r => [r.id, r.to]), [['reroute-south', 'south']]);
  assert.deepEqual(desk.refused.map(r => [r.id, r.reason]), [
    ['west-receipt', 'receipt arrived under a superseded handover authorization'],
  ]);
  const review = reviewHandover(inputs, policy, 40, 'case-x', 'ship-1');
  assert.equal(review.status, 'rerouted');
  assert.equal(review.effectiveTo, 'south');
  assert.equal(review.authorization, 'reroute-south');
  assert.equal(review.receipt, null);
  assert.deepEqual(review.refusals, [{
    id: 'west-receipt', kind: 'receive', minute: 28,
    reason: 'receipt arrived under a superseded handover authorization',
  }]);

  // The south counter's register alone is enough to verify the current authorization.
  const south = packAt('south', 'south-book', southReceipt);
  const complete = [eastBase(), diversion, south];
  const arrived = inspectDesk(complete, policy, 40);
  assert.equal(arrived.cases[0]!.counter, 'south');
  assert.equal(arrived.cases[0]!.phase, 'held');
  assert.deepEqual(arrived.refused, []);
  const fulfilled = reviewHandover(complete, policy, 40, 'case-x', 'ship-1');
  assert.equal(fulfilled.status, 'fulfilled');
  assert.equal(fulfilled.authorization, 'south-receipt');
  assert.equal(fulfilled.effectiveTo, 'south');
});

test('arrival order of the same materials never changes the determination', () => {
  const diversion = packAt('east', 'diversion', rerouteToSouth);
  const stale = packAt('west', 'stale-book', westReceipt);
  const ordered = [eastBase(), diversion, stale];
  const shuffled = [stale, diversion, eastBase()];
  assert.deepEqual(inspectDesk(shuffled, policy, 40), inspectDesk(ordered, policy, 40));
  assert.deepEqual(reviewHandover(shuffled, policy, 40, 'case-x', 'ship-1'),
    reviewHandover(ordered, policy, 40, 'case-x', 'ship-1'));
  // Same batch arriving in reverse record order inside one review.
  const reversed = inspectDesk([...ordered].reverse(), policy, 40);
  assert.deepEqual(reversed, inspectDesk(ordered, policy, 40));
});

test('a damaged reroute record fails closed: the new counter cannot claim the item', () => {
  const diversion = packAt('east', 'diversion', rerouteToSouth);
  const record = inspectRegister(diversion).records[0]!;
  diversion[record.at + 1]! ^= 8;
  assert.deepEqual(inspectRegister(diversion).records.map(r => r.status), ['damaged']);
  const west = packAt('west', 'west-book', westReceipt);
  const south = packAt('south', 'south-book', southReceipt);
  const inputs = [eastBase(), diversion, west, south];
  const desk = inspectDesk(inputs, policy, 40);
  // The damaged diversion never enters custody: the original authorization stands, so the
  // west receipt under that authorization is the only custody change the books allow.
  assert.equal(desk.cases[0]!.counter, 'west');
  assert.equal(desk.cases[0]!.phase, 'held');
  assert.equal(desk.cases[0]!.receiving, null);
  const damagedIssues = desk.intakeIssues.filter(i => i.reason === 'record-damaged');
  assert.equal(damagedIssues.length, 1);
  assert.equal(damagedIssues[0]!.packet, 'diversion');
  // The south receipt cannot ride an unreadable authorization: west already lawfully closed
  // the original shipment, so the south receipt finds no pending dispatch and is refused. The
  // item can therefore never be releasable at both counters at once.
  assert.deepEqual(desk.refused.filter(r => r.id === 'south-receipt').map(r => r.reason),
    ['receipt does not match the pending dispatch']);
  const southHolding = holdingReview(inputs, policy, 40, 'south');
  assert.ok(southHolding.reviewed.every(row => row.pickup !== 'ready'));

  // Without the west receipt, the unreadable diversion leaves the original west authorization
  // in force; the south receipt is refused as the wrong counter and nothing is releasable.
  const unresolved = inspectDesk([eastBase(), diversion, south], policy, 40);
  assert.equal(unresolved.cases[0]!.counter, 'east');
  assert.equal(unresolved.cases[0]!.phase, 'dispatched');
  assert.equal(unresolved.cases[0]!.receiving?.counter, 'west');
  assert.deepEqual(unresolved.refused.map(r => [r.id, r.reason]),
    [['south-receipt', 'receipt counter differs from the dispatch']]);
  assert.ok(holdingReview([eastBase(), diversion, south], policy, 40, 'south')
    .reviewed.every(row => row.pickup !== 'ready'));
});

test('reroute validation rejects foreign dispatch, wrong issuer, wrong seal and duplicate target', () => {
  const foreign = packAt('east', 'foreign', { ...rerouteToSouth, id: 'r-foreign', minute: 24, dispatch: 'ship-other' });
  const wrongIssuer = packAt('east', 'forged', { ...rerouteToSouth, id: 'r-forged', minute: 25, counter: 'west' });
  const badSeal = packAt('east', 'bad-seal', { ...rerouteToSouth, id: 'r-seal', minute: 26, seal: 'seal-y' });
  const sameTarget = packAt('east', 'same-target', { ...rerouteToSouth, id: 'r-same', minute: 27, to: 'west' });
  const inputs = [eastBase(), foreign, wrongIssuer, badSeal, sameTarget];
  const desk = inspectDesk(inputs, policy, 40);
  // wrongIssuer is quarantined at intake because the packet counter is not the event issuer.
  assert.ok(desk.intakeIssues.some(i => i.reason === 'wrong-counter' && i.event === 'r-forged'));
  const reasons = Object.fromEntries(desk.refused.map(r => [r.id, r.reason]));
  assert.match(reasons['r-foreign']!, /no matching in-transit dispatch/);
  assert.match(reasons['r-seal']!, /seal does not match/);
  assert.match(reasons['r-same']!, /does not change the current receiving counter/);
  // No valid reroute survived.
  assert.equal(desk.cases[0]!.receiving?.counter, 'west');
  assert.deepEqual(foreignRerouteRefusals(inputs, policy, 40, 'case-x', 'ship-1').map(r => r.id), ['r-foreign']);
});

test('a second reroute supersedes the first and the chain is reflected in movements', () => {
  const toSouth = packAt('east', 'div-south', rerouteToSouth);
  const toNorth: Reroute = { ...rerouteToSouth, id: 'reroute-north', minute: 27, to: 'north' };
  const toNorthPacket = packAt('east', 'div-north', toNorth);
  const northReceipt: Receive = { ...southReceipt, id: 'north-receipt', minute: 32, counter: 'north' };
  const north = packAt('north', 'north-book', northReceipt);
  const inputs = [eastBase(), toSouth, toNorthPacket, north];
  const ledger = movementLedger(inputs, policy, 'east', 1, 40);
  const row = ledger.transfers[0]!;
  assert.equal(row.to, 'west');
  assert.equal(row.effectiveTo, 'north');
  assert.deepEqual(row.reroutes.map(r => r.to), ['south', 'north']);
  assert.equal(row.receipt?.id, 'north-receipt');
  assert.equal(row.state, 'arrived');
  const desk = inspectDesk(inputs, policy, 40);
  assert.equal(desk.cases[0]!.counter, 'north');
});

test('an un-rerouted shipment still uses the original handover path unchanged', () => {
  const west = packAt('west', 'west-book', westReceipt);
  const inputs = [eastBase(), west];
  const review = reviewHandover(inputs, policy, 40, 'case-x', 'ship-1');
  assert.equal(review.status, 'fulfilled');
  assert.equal(review.effectiveTo, 'west');
  assert.equal(review.authorization, 'west-receipt');
  assert.deepEqual(review.reroutes, []);
  assert.deepEqual(review.refusals, []);
  const ledger = movementLedger(inputs, policy, 'west', 1, 40);
  assert.equal(ledger.transfers[0]!.effectiveTo, 'west');
  assert.deepEqual(ledger.transfers[0]!.reroutes, []);
});

test('handover slip bundles the original dispatch and replays offline', () => {
  const diversion = packAt('east', 'diversion', rerouteToSouth);
  const stale = packAt('west', 'stale-book', westReceipt);
  const inputs = [eastBase(), diversion, stale];
  const slip = sealSlip(inputs, { item: 'case-x', dispatch: 'ship-1', minute: 40, policy });
  const opened = openSlip(slip);
  assert.equal(opened.verified, true);
  assert.equal(opened.review.status, 'rerouted');
  assert.equal(opened.review.effectiveTo, 'south');
  assert.equal(opened.review.authorization, 'reroute-south');
  assert.equal(opened.review.refusals[0]!.id, 'west-receipt');
  assert.deepEqual(opened.packetDigests, inputs.map(fingerprint));
  assert.match(opened.claimDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual(sealSlip(inputs, { item: 'case-x', dispatch: 'ship-1', minute: 40, policy }), slip);
});

test('a slip without the original dispatch basis is refused, and another shipment cannot stand in', () => {
  // Only a reroute packet with no dispatch original.
  const diversion = packAt('east', 'diversion', rerouteToSouth);
  assert.throws(
    () => sealSlip([diversion], { item: 'case-x', dispatch: 'ship-1', minute: 40, policy }),
    (error: unknown) => error instanceof WireFault && /original dispatch basis/.test(error.message),
  );
  // Reroute material belonging to a different trip does not authorize this dispatch.
  const otherShip: Dispatch = { ...ship, id: 'ship-2', to: 'south', minute: 21 };
  const otherBase = packAt('east', 'other-book', found, sealed, otherShip);
  const foreign = packAt('east', 'foreign-div', { ...rerouteToSouth, id: 'r-other', dispatch: 'ship-2' });
  assert.throws(
    () => sealSlip([otherBase, foreign], { item: 'case-x', dispatch: 'ship-1', minute: 40, policy }),
    WireFault,
  );
});

test('tampered slip bytes and altered originals are rejected even with a rebuilt checksum', () => {
  const diversion = packAt('east', 'diversion', rerouteToSouth);
  const inputs = [eastBase(), diversion];
  const slip = sealSlip(inputs, { item: 'case-x', dispatch: 'ship-1', minute: 40, policy });

  const damaged = Buffer.from(slip);
  damaged[damaged.length - 1]! ^= 1;
  assert.throws(() => openSlip(damaged), e => e instanceof WireFault && e.kind === 'integrity');

  // Flip a byte inside an embedded original and resign the outer checksum.
  const rebuilt = Buffer.from(slip);
  const location = rebuilt.indexOf(inputs[0]!);
  assert.ok(location > 0);
  rebuilt[location + 4]! ^= 1;
  sum(rebuilt.subarray(0, -32)).copy(rebuilt, rebuilt.length - 32);
  assert.throws(() => openSlip(rebuilt), e => e instanceof WireFault && /fingerprint mismatch/.test(e.message));

  // Tamper with the declared destination claim and resign.
  const claimEdit = Buffer.from(slip);
  const target = claimEdit.indexOf('south');
  assert.ok(target > 0);
  claimEdit[target] = 'n'.charCodeAt(0);
  sum(claimEdit.subarray(0, -32)).copy(claimEdit, claimEdit.length - 32);
  assert.throws(() => openSlip(claimEdit), e => e instanceof WireFault && /differs from the register replay/.test(e.message));
});

test('slip byte and packet budgets fail closed', () => {
  const diversion = packAt('east', 'diversion', rerouteToSouth);
  const inputs = [eastBase(), diversion];
  assert.throws(() => openSlip(Buffer.alloc(20)), e => e instanceof WireFault && e.kind === 'truncated');
  assert.throws(() => openSlip(Buffer.alloc(3 * 1024 * 1024)), e => e instanceof WireFault && e.kind === 'limit');
  assert.throws(
    () => sealSlip(inputs, { item: 'case-x', dispatch: 'missing', minute: 40, policy }),
    WireFault,
  );
  assert.throws(
    () => sealSlip([], { item: 'case-x', dispatch: 'ship-1', minute: 40, policy }),
    WireFault,
  );
});

test('a reroute after the dispatch window cannot move authorization', () => {
  const late = packAt('east', 'late-div', { ...rerouteToSouth, minute: 61 });
  const inputs = [eastBase(), late];
  const desk = inspectDesk(inputs, policy, 62);
  assert.deepEqual(desk.refused.map(r => r.reason), ['dispatch window has expired']);
  assert.equal(desk.cases[0]!.receiving?.counter, 'west');
});

test('duplicate reroute event numbers with conflicting bytes are quarantined', () => {
  const diversion = packAt('east', 'diversion', rerouteToSouth);
  const conflicting = packAt('east', 'conflicting-book', { ...rerouteToSouth, to: 'north' });
  const intake = assemble([diversion, conflicting]);
  assert.ok(intake.issues.some(i => i.reason === 'event-reused' && i.event === 'reroute-south'));
});
