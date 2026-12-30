import { createHash } from 'node:crypto';

/** Deterministic label -> UUID (sha1-derived, v5-shaped) so scenarios keep readable labels yet satisfy PgStore / the uuid FK. */
export function rid(label: string): string {
  const h = createHash('sha1').update(`loopwork-test:${label}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
