import { effectiveAuthorizationId, effectiveDestination, replay, type Policy } from '../custody/case.js';
import { policyOf } from '../custody/docket.js';
import { assemble, type Entry } from '../custody/intake.js';
import { fingerprint, identifier, integer, requireWire, stable } from '../wire/bytes.js';
import type { Dispatch } from '../wire/event.js';
import { MAX_MINUTE } from '../wire/event.js';

export interface RerouteSummary {
  id: string;
  minute: number;
  to: string;
  origin: Entry['origin'] | null;
}

export interface ReceiptSummary {
  id: string;
  minute: number;
  counter: string;
  origin: Entry['origin'] | null;
}

export interface RefusalSummary {
  id: string;
  kind: 'reroute' | 'receive';
  minute: number;
  reason: string;
}

export interface HandoverReview {
  item: string;
  seal: string;
  minute: number;
  dispatch: string;
  dispatchMinute: number;
  from: string;
  originalTo: string;
  effectiveTo: string | null;
  authorization: string | null;
  deadline: number;
  status: 'active' | 'rerouted' | 'fulfilled';
  reroutes: RerouteSummary[];
  receipt: ReceiptSummary | null;
  refusals: RefusalSummary[];
  packets: string[];
}

function originOf(entries: Entry[], eventId: string): Entry['origin'] | null {
  return entries.find(entry => entry.event.id === eventId)?.origin ?? null;
}

function buildReview(
  inputs: readonly Buffer[],
  inputPolicy: Policy,
  minute: number,
  itemId: string,
  dispatchId: string,
): HandoverReview {
  const policy = policyOf(inputPolicy);
  const intake = assemble(inputs);
  const desk = replay(intake, policy, minute);
  const state = desk.cases.get(itemId);
  const dispatchEntry = intake.entries.find(entry => entry.event.id === dispatchId);
  const dispatchEvent = dispatchEntry?.event;
  requireWire(
    dispatchEvent && dispatchEvent.kind === 'dispatch' && dispatchEvent.item === itemId,
    'value',
    'the original dispatch basis for this shipment is missing from the register',
  );
  const dispatch = dispatchEvent as Dispatch;
  requireWire(
    state?.evidence.some(entry => entry.event.id === dispatchId),
    'value',
    'the original dispatch was never accepted into this item’s custody chain',
  );

  const refusalMap = new Map(desk.refusals.map(refusal => [refusal.id, refusal]));
  const related = intake.entries.filter(entry => {
    const event = entry.event;
    if (event.item !== itemId || (event.kind !== 'reroute' && event.kind !== 'receive')) {
      return false;
    }
    return event.dispatch === dispatchId;
  });
  const refusals: RefusalSummary[] = [];
  const reroutes: RerouteSummary[] = [];
  let receipt: ReceiptSummary | null = null;
  for (const entry of related) {
    const event = entry.event;
    const refusal = refusalMap.get(event.id);
    if (refusal) {
      refusals.push({
        id: event.id,
        kind: event.kind as 'reroute' | 'receive',
        minute: event.minute,
        reason: refusal.reason,
      });
      continue;
    }
    if (event.kind === 'reroute') {
      reroutes.push({ id: event.id, minute: event.minute, to: event.to, origin: entry.origin });
    } else if (event.kind === 'receive') {
      receipt = { id: event.id, minute: event.minute, counter: event.counter, origin: entry.origin };
    }
  }

  const active = state!.transfer?.id === dispatchId;
  const status: HandoverReview['status'] = receipt
    ? 'fulfilled'
    : active
      ? reroutes.length ? 'rerouted' : 'active'
      : 'fulfilled';

  const effectiveTo = active && state ? effectiveDestination(state) : receipt?.counter ?? null;
  const authorization = active && state ? effectiveAuthorizationId(state) : receipt?.id ?? null;

  const review: HandoverReview = {
    item: itemId,
    seal: dispatch.seal,
    minute,
    dispatch: dispatchId,
    dispatchMinute: dispatch.minute,
    from: dispatch.from,
    originalTo: dispatch.to,
    effectiveTo,
    authorization,
    deadline: dispatch.until,
    status,
    reroutes,
    receipt,
    refusals,
    packets: intake.packetDigests,
  };
  return review;
}

export function reviewHandover(
  inputs: readonly Buffer[],
  policy: Policy,
  minute: number,
  itemId: string,
  dispatchId: string,
): HandoverReview & { proof: string } {
  integer(minute, 'review minute', 1, MAX_MINUTE);
  identifier(itemId, 'item');
  identifier(dispatchId, 'dispatch');
  const review = buildReview(inputs, policy, minute, itemId, dispatchId);
  return { ...review, proof: fingerprint(Buffer.from(stable(review))) };
}

/** Reroutes that belong to a different shipment cannot authorize this one. */
export function foreignRerouteRefusals(
  inputs: readonly Buffer[],
  policy: Policy,
  minute: number,
  itemId: string,
  dispatchId: string,
): { id: string; minute: number; reason: string }[] {
  const intake = assemble(inputs);
  const desk = replay(intake, policyOf(policy), minute);
  const refusalMap = new Map(desk.refusals.map(refusal => [refusal.id, refusal]));
  const out: { id: string; minute: number; reason: string }[] = [];
  for (const entry of intake.entries) {
    const event = entry.event;
    if (event.kind !== 'reroute' || event.item !== itemId || event.dispatch === dispatchId) {
      continue;
    }
    const refusal = refusalMap.get(event.id);
    if (refusal) {
      out.push({ id: event.id, minute: event.minute, reason: refusal.reason });
    }
  }
  return out;
}
