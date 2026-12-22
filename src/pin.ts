// The PIN. keel keeps one per account and copies it onto every world the account owns (Skeld,
// 2026-10-12), so every world from your account shares one slot here; a world opened with someone
// else's key keeps its own. Kept on this phone for good (Titus: "the most permanent
// storage that is still safe"): it sits beside the account token and the world keys, and anyone
// who can read this phone's storage can read those too, so keeping it adds no new exposure. That
// holds while the CSP's script-src stays 'self': an injected script could read the token, the keys
// and the PIN together, so loosening scripts is the moment to weigh this again (Boss). It is
// cleared on a wrong try (keel refused it), on sign-out (the account's), and when a world leaves
// the phone (that world's own). This slot is the only place it is kept: a put held for its retry
// (src/online.ts) keeps its body without the PIN.
import * as db from './db';

export type PinOwner = { id: string; role?: string };

const ACCOUNT_PIN = 'lantern-pin-account';
const pinKey = (w: PinOwner) => (w.role ? ACCOUNT_PIN : `lantern-pin-${w.id}`);

/** Whose PIN a world sends, as one name: the account's (every world it holds a role in) or the world's own. keel's wrong-PIN lock is the holder's (src/sendwait.ts). */
export const pinHolder = (w: PinOwner): string => pinKey(w);

/** The account's PIN holder, for a send made with the account's PIN before a world has a role (Put it online). */
export const ACCOUNT_PIN_HOLDER = ACCOUNT_PIN;

export function pinFor(w: PinOwner): string | undefined {
  try {
    return localStorage.getItem(pinKey(w)) ?? undefined;
  } catch {
    return undefined;
  }
}

export function setPin(w: PinOwner, pin: string | undefined): void {
  try {
    if (pin) localStorage.setItem(pinKey(w), pin);
    else localStorage.removeItem(pinKey(w));
  } catch {
    /* storage refused: the PIN is asked again next time */
  }
}

/** Sign-out: the account's PIN is not the next account's, in its slot or in a put still held. */
export async function forgetAccountPin(): Promise<void> {
  setPin({ id: '', role: 'owner' }, undefined);
  await forgetHeldPins();
}

/**
 * The object in a put's body that carries the PIN: the hand-over's world, or the create's whole body. Read from the
 * body itself, never from the put's route: a held body can be of the other shape than the copy would send now.
 */
export function pinPlace(body: Record<string, unknown>): Record<string, unknown> {
  return body.world && typeof body.world === 'object' ? (body.world as Record<string, unknown>) : body;
}

/** A held put without the PIN an earlier Lantern kept in its body; the very same object when it holds none. */
export function heldWithoutPin(p: db.PendingOnlineV2): db.PendingOnlineV2 {
  if (!p.sentBody) return p;
  const body = JSON.parse(p.sentBody) as Record<string, unknown>;
  const at = pinPlace(body);
  if (!('pin' in at)) return p;
  delete at.pin;
  return { ...p, sentBody: JSON.stringify(body), sentPin: true };
}

/** Every held put an earlier Lantern left on this phone loses the PIN in it: at a sign-out, and as Lantern starts. */
export async function forgetHeldPins(): Promise<void> {
  for (const w of await db.listWorlds()) {
    const held = w.pendingOnline;
    if (!held || (held as db.PendingOnlineV2).v !== 2) continue;
    const clean = heldWithoutPin(held as db.PendingOnlineV2);
    if (clean === held) continue;
    // Only over the put as read: one that moved on meanwhile keeps what it learned.
    const was = JSON.stringify(held);
    await db.updateWorldRecord(w.id, { pendingOnline: clean }, (cur) => JSON.stringify(cur.pendingOnline) === was);
  }
}
