import { timingSafeEqual } from "node:crypto";

export function timingSafeEqualString(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  const length = Math.max(a.length, b.length, 1);
  const paddedA = Buffer.alloc(length);
  const paddedB = Buffer.alloc(length);
  a.copy(paddedA);
  b.copy(paddedB);
  const equal = timingSafeEqual(paddedA, paddedB);
  return equal && a.length === b.length;
}

export function timingSafeEqualHex(left: string, right: string): boolean {
  return timingSafeEqualString(left.toLowerCase(), right.toLowerCase());
}
