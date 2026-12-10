import { policyOf } from '../custody/docket.js';
import type { Policy } from '../custody/case.js';
import { MAX_INTAKE_BYTES, MAX_PACKETS } from '../custody/intake.js';
import { reviewHandover, type HandoverReview } from '../service/handover.js';
import { fingerprint, identifier, integer, matchesSum, Reader, requireWire, stable, sum, Writer } from '../wire/bytes.js';
import { MAX_MINUTE } from '../wire/event.js';
import { MAX_REGISTER_BYTES } from '../wire/register.js';

const MAX_SLIP_BYTES = MAX_INTAKE_BYTES + MAX_PACKETS * 36 + 2048;

interface SlipRequest {
  item: string;
  dispatch: string;
  minute: number;
  policy: Policy;
}

function requestOf(input: SlipRequest): SlipRequest {
  return {
    item: identifier(input.item, 'item'),
    dispatch: identifier(input.dispatch, 'dispatch'),
    minute: integer(input.minute, 'review minute', 1, MAX_MINUTE),
    policy: policyOf(input.policy),
  };
}

function writeReroute(writer: Writer, reroute: HandoverReview['reroutes'][number]): void {
  writer.string(reroute.id, 32, 'reroute id');
  writer.u32(reroute.minute, 'reroute minute');
  writer.string(reroute.to, 32, 'new counter');
}

function readReroute(reader: Reader): HandoverReview['reroutes'][number] {
  return {
    id: reader.string(32, 'reroute id'),
    minute: reader.u32('reroute minute'),
    to: reader.string(32, 'new counter'),
    origin: null,
  };
}

function writeReceipt(writer: Writer, receipt: HandoverReview['receipt']): void {
  if (!receipt) {
    writer.u8(0, 'receipt presence');
    return;
  }
  writer.u8(1, 'receipt presence');
  writer.string(receipt.id, 32, 'receipt id');
  writer.u32(receipt.minute, 'receipt minute');
  writer.string(receipt.counter, 32, 'receipt counter');
}

function readReceipt(reader: Reader): HandoverReview['receipt'] {
  const present = reader.u8('receipt presence');
  requireWire(present === 0 || present === 1, 'schema', 'invalid receipt marker', reader.absoluteOffset - 1);
  if (present === 0) {
    return null;
  }
  return {
    id: reader.string(32, 'receipt id'),
    minute: reader.u32('receipt minute'),
    counter: reader.string(32, 'receipt counter'),
    origin: null,
  };
}

function writeRefusal(writer: Writer, refusal: HandoverReview['refusals'][number]): void {
  writer.string(refusal.id, 32, 'refusal id');
  writer.u8(refusal.kind === 'reroute' ? 1 : 0, 'refusal kind');
  writer.u32(refusal.minute, 'refusal minute');
  writer.string(refusal.reason, 200, 'refusal reason');
}

function readRefusal(reader: Reader): HandoverReview['refusals'][number] {
  const id = reader.string(32, 'refusal id');
  const kindByte = reader.u8('refusal kind');
  requireWire(kindByte < 2, 'schema', 'invalid refusal kind', reader.absoluteOffset - 1);
  return {
    id,
    kind: kindByte === 1 ? 'reroute' : 'receive',
    minute: reader.u32('refusal minute'),
    reason: reader.string(200, 'refusal reason'),
  };
}

/** The claim that an offline checker replays against the embedded originals. */
function claim(review: HandoverReview, request: SlipRequest): Omit<HandoverReview, 'packets'> {
  return {
    item: request.item,
    seal: review.seal,
    minute: request.minute,
    dispatch: request.dispatch,
    dispatchMinute: review.dispatchMinute,
    from: review.from,
    originalTo: review.originalTo,
    effectiveTo: review.effectiveTo,
    authorization: review.authorization,
    deadline: review.deadline,
    status: review.status,
    reroutes: review.reroutes.map(({ id, minute, to }) => ({ id, minute, to, origin: null })),
    receipt: review.receipt
      ? (() => {
          const { id, minute, counter } = review.receipt!;
          return { id, minute, counter, origin: null };
        })()
      : null,
    refusals: review.refusals.map(({ id, kind, minute, reason }) => ({ id, kind, minute, reason })),
  };
}

export function sealSlip(inputs: readonly Buffer[], input: SlipRequest): Buffer {
  const request = requestOf(input);
  const observed = reviewHandover(inputs, request.policy, request.minute, request.item, request.dispatch);
  requireWire(inputs.every(raw => raw.length <= MAX_REGISTER_BYTES), 'limit', 'slip includes an oversized original packet');
  const writer = new Writer(MAX_SLIP_BYTES - 32);
  writer.bytes(Buffer.from('HND1'))
    .string(request.item, 32, 'item')
    .string(request.dispatch, 32, 'dispatch')
    .u32(request.minute, 'review minute')
    .u8(request.policy.minimumMarks, 'minimum marks')
    .u16(request.policy.requestMinutes, 'request minutes')
    .u16(request.policy.countMinutes, 'count minutes')
    .u16(request.policy.transferMinutes, 'transfer minutes');

  const declared = claim(observed, request);
  writer.string(declared.seal, 32, 'seal')
    .u32(declared.dispatchMinute, 'dispatch minute')
    .string(declared.from, 32, 'source counter')
    .string(declared.originalTo, 32, 'original counter');
  if (declared.effectiveTo) {
    writer.u8(1, 'effective counter presence').string(declared.effectiveTo, 32, 'effective counter');
  } else {
    writer.u8(0, 'effective counter presence');
  }
  if (declared.authorization) {
    writer.u8(1, 'authorization presence').string(declared.authorization, 32, 'authorization event');
  } else {
    writer.u8(0, 'authorization presence');
  }
  writer.u32(declared.deadline, 'deadline');
  const statusCode = { active: 0, rerouted: 1, fulfilled: 2 }[declared.status];
  writer.u8(statusCode, 'handover status');

  writer.u8(declared.reroutes.length, 'reroute count');
  for (const reroute of declared.reroutes) {
    writeReroute(writer, reroute);
  }
  writeReceipt(writer, declared.receipt);
  writer.u8(declared.refusals.length, 'refusal count');
  for (const refusal of declared.refusals) {
    writeRefusal(writer, refusal);
  }

  writer.u8(inputs.length, 'packet count');
  for (const raw of inputs) {
    writer.u32(raw.length, 'original length').bytes(sum(raw)).bytes(raw);
  }
  const content = writer.finish();
  return Buffer.concat([content, sum(content)]);
}

function readRequest(reader: Reader): SlipRequest {
  const item = reader.string(32, 'item');
  const dispatch = reader.string(32, 'dispatch');
  const minute = reader.u32('review minute');
  const policy = {
    minimumMarks: reader.u8('minimum marks'),
    requestMinutes: reader.u16('request minutes'),
    countMinutes: reader.u16('count minutes'),
    transferMinutes: reader.u16('transfer minutes'),
  };
  return requestOf({ item, dispatch, minute, policy });
}

function readClaim(reader: Reader, request: SlipRequest): Omit<HandoverReview, 'packets'> {
  const seal = reader.string(32, 'seal');
  const dispatchMinute = reader.u32('dispatch minute');
  const from = reader.string(32, 'source counter');
  const originalTo = reader.string(32, 'original counter');
  const effectivePresent = reader.u8('effective counter presence');
  requireWire(effectivePresent < 2, 'schema', 'invalid effective counter marker', reader.absoluteOffset - 1);
  const effectiveTo = effectivePresent ? reader.string(32, 'effective counter') : null;
  const authorizationPresent = reader.u8('authorization presence');
  requireWire(authorizationPresent < 2, 'schema', 'invalid authorization marker', reader.absoluteOffset - 1);
  const authorization = authorizationPresent ? reader.string(32, 'authorization event') : null;
  const deadline = reader.u32('deadline');
  const statusCode = reader.u8('handover status');
  const statuses = ['active', 'rerouted', 'fulfilled'] as const;
  requireWire(statusCode < statuses.length, 'schema', 'invalid handover status', reader.absoluteOffset - 1);
  const rerouteCount = reader.u8('reroute count');
  const reroutes: HandoverReview['reroutes'] = [];
  for (let index = 0; index < rerouteCount; index++) {
    reroutes.push(readReroute(reader));
  }
  const receipt = readReceipt(reader);
  const refusalCount = reader.u8('refusal count');
  const refusals: HandoverReview['refusals'] = [];
  for (let index = 0; index < refusalCount; index++) {
    refusals.push(readRefusal(reader));
  }
  return {
    item: request.item,
    seal,
    minute: request.minute,
    dispatch: request.dispatch,
    dispatchMinute,
    from,
    originalTo,
    effectiveTo,
    authorization,
    deadline,
    status: statuses[statusCode],
    reroutes,
    receipt,
    refusals,
  };
}

function originals(reader: Reader): Buffer[] {
  const count = reader.u8('packet count');
  requireWire(count >= 1 && count <= MAX_PACKETS, 'limit', 'slip packet count out of range', reader.absoluteOffset - 1);
  const packets: Buffer[] = [];
  let budget = MAX_INTAKE_BYTES;
  for (let index = 0; index < count; index++) {
    const size = reader.u32('original length');
    requireWire(size <= budget && size <= MAX_REGISTER_BYTES, 'limit', 'slip original byte budget exceeded', reader.absoluteOffset - 4);
    budget -= size;
    const expected = reader.bytes(32, 'original fingerprint');
    const start = reader.absoluteOffset;
    const raw = reader.bytes(size, 'original packet');
    requireWire(matchesSum(raw, expected), 'integrity', 'slip original fingerprint mismatch', start);
    packets.push(raw);
  }
  return packets;
}

export function openSlip(raw: Buffer) {
  requireWire(raw.length <= MAX_SLIP_BYTES, 'limit', 'slip byte budget exceeded');
  requireWire(raw.length > 32, 'truncated', 'slip checksum is missing');
  const content = raw.subarray(0, -32);
  requireWire(matchesSum(content, raw.subarray(-32)), 'integrity', 'slip bundle failed its checksum', content.length);
  const reader = new Reader(content);
  reader.magic('HND1');
  const request = readRequest(reader);
  const declared = readClaim(reader, request);
  const packets = originals(reader);
  reader.finish();
  const observed = reviewHandover(packets, request.policy, request.minute, request.item, request.dispatch);
  const replayClaim = claim(observed, request);
  requireWire(stable(declared) === stable(replayClaim), 'integrity', 'slip claim differs from the register replay');
  return {
    verified: true,
    review: observed,
    claimDigest: fingerprint(Buffer.from(stable(replayClaim))),
    packetDigests: packets.map(fingerprint),
  };
}
