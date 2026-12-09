// Waiting to send: every change still on this phone, and the ones that need you. A conflict is
// asked only when the same field moved on both sides; everything else was settled silently.
import type { OwElement } from '@onlyworlds/sdk';
import { h, plural } from '../dom';
import { fieldInfo, fieldLabel, isEmptyValue } from '../schema';
import { elName, errorText, storeWords, tabbar, toast, topbar } from '../ui';
import { markWords } from '../hidden';
import { movedFields, seqOf, type WorldSession } from '../world';
import { StoreRefused, type OutboxRow } from '../db';
import { askPin, pinSheet, type View } from './world';
import { afterPress } from '../press';
import { waitingLine } from '../sendwait';
import { cardRows, pairSides } from '../pairshown';

/** A Pin's pair columns, each to the other. */
const PAIR_OTHER: Record<string, string> = { element_type: 'element_id', element_id: 'element_type' };

function show(s: WorldSession, type: string, field: string, v: unknown): string {
  if (isEmptyValue(v)) return '(empty)';
  const info = fieldInfo(type, field);
  if (info?.type === 'single_link') return elName(s.get(String(v)));
  if (info?.type === 'multi_link' && Array.isArray(v)) return v.map((id) => elName(s.get(String(id)))).join(', ');
  return String(v);
}

// The choices made on a conflict, kept outside its card: a redraw (a change arriving from the
// poll) rebuilds the cards and must not put a choice back.
const choices = new Map<string, Set<string>>();

function conflictCard(s: WorldSession, row: OutboxRow): HTMLElement {
  const current = row.current as OwElement;
  const moved = movedFields(row, current);
  const key = `${row.id}:${row.seq}:${String(current.change_seq ?? '')}`;
  const mine = choices.get(key) ?? new Set(moved);
  choices.set(key, mine);
  const card = h('div', { class: 'conflict', 'data-conflict': row.id });
  // A Pin's pair is one link: one row for it, the target named with the type, "Yours" as Keep mine
  // lands it, and a choice on it takes both columns (src/pairshown.ts). Every other field sends the
  // value shown, so it lands as shown.
  const nameOf = (id: string) => elName(s.get(id));
  const render = () => {
    const pairs = cardRows(moved).map((f) => {
      const pair = pairSides(f, row.values, current, nameOf);
      // The columns this row's choice covers: the pair's moved columns, or the field alone.
      const group = pair ? moved.filter((g) => g === f || g === PAIR_OTHER[f]) : [f];
      const yours = h(
        'button',
        { class: `side${mine.has(f) ? ' on' : ''}`, type: 'button', 'aria-pressed': String(mine.has(f)) },
        h('span', { class: 'who' }, 'Yours, from this phone'),
        h('span', { class: 'val' }, pair?.yours ?? show(s, row.type, f, row.values[f])),
      );
      const theirs = h(
        'button',
        { class: `side${mine.has(f) ? '' : ' on'}`, type: 'button', 'aria-pressed': String(!mine.has(f)) },
        h('span', { class: 'who' }, 'Changed elsewhere'),
        h('span', { class: 'val' }, pair?.theirs ?? show(s, row.type, f, current[f])),
      );
      yours.addEventListener('click', () => {
        for (const g of group) mine.add(g);
        render();
      });
      theirs.addEventListener('click', () => {
        for (const g of group) mine.delete(g);
        render();
      });
      return h('div', { class: 'stack' }, h('b', null, fieldLabel(pair ? 'element_id' : f)), yours, theirs);
    });
    const quiet = Object.keys(row.values).filter((f) => !moved.includes(f));
    const send = h('button', { class: 'btn btn-standard', type: 'button' }, 'Use these');
    send.addEventListener('click', () => void s.resolve(row, [...mine]));
    card.replaceChildren(
      // Named as it was before either change, so the title is neither side's new name.
      h('b', null, elName(row.base ?? current)),
      h('p', { class: 'dim small', style: 'margin:0' }, 'Someone changed this while your edit waited. Choose which to keep.'),
      ...pairs,
      quiet.length ? h('p', { class: 'muted small', style: 'margin:0' }, `Also sending: ${quiet.map(fieldLabel).join(', ')}`) : '',
      send,
    );
  };
  render();
  return card;
}

function goneCard(s: WorldSession, row: OutboxRow): HTMLElement {
  const keep = h('button', { class: 'btn btn-standard', type: 'button' }, 'Keep it as a new element');
  keep.addEventListener('click', () => void s.keepAsNew(row));
  const drop = h('button', { class: 'btn', type: 'button' }, 'Drop my edit');
  drop.addEventListener('click', () => void s.drop(row));
  return h(
    'div',
    { class: 'conflict' },
    h('b', null, elName(s.get(row.id))),
    h('p', { class: 'dim small', style: 'margin:0' }, 'This was deleted elsewhere while your edit waited.'),
    keep,
    drop,
  );
}

export function refusedCard(s: WorldSession, row: OutboxRow): HTMLElement {
  // A failure is said, never swallowed; the store refusing the write keeps the row and what it holds.
  const said = (act: Promise<unknown>) => void act.catch((e) => toast(e instanceof StoreRefused ? storeWords(e, true) : errorText(e)));
  const retry = h('button', { class: 'btn', type: 'button' }, 'Try again');
  retry.addEventListener('click', () => said(s.retryRefused(row)));
  const drop = h('button', { class: 'btn', type: 'button' }, 'Let it go');
  drop.addEventListener('click', () => said(s.drop(row)));
  return h(
    'div',
    { class: 'conflict' },
    // A refused row is not laid over the view, so a refused create has only its own values.
    h('b', null, s.get(row.id) ? elName(s.get(row.id)) : String(row.name ?? row.values.name ?? 'A change')),
    h('p', { class: 'dim small', style: 'margin:0' }, `${row.op === 'delete' ? 'Not deleted' : 'Not sent'}: ${row.error ?? 'the server refused it'}`),
    h('div', { class: 'row-gap' }, retry, drop),
  );
}

/**
 * The outbox in the order it sends (a row still being written to the store has no key yet and is the
 * newest), and whether a change OnlyWorlds refused for the same element is ahead of a row: such a row
 * goes only once that one is tried again or let go, never "by itself" over it.
 */
export function listed(outbox: OutboxRow[]): { rows: OutboxRow[]; refusedAhead: (r: OutboxRow) => boolean } {
  const rows = [...outbox].sort((a, b) => seqOf(a) - seqOf(b));
  const refused = rows.filter((r) => r.state === 'refused');
  return { rows, refusedAhead: (r) => refused.some((q) => q.id === r.id && seqOf(q) < seqOf(r)) };
}

export function outboxView(s: WorldSession): View {
  const main = h('main', { class: 'screen has-tabbar', 'data-screen': 'outbox' });
  const refresh = () => {
    const { rows, refusedAhead } = listed(s.outbox);
    const needs = rows.filter((r) => r.state === 'needs-you');
    const gone = rows.filter((r) => r.state === 'gone');
    const refused = rows.filter((r) => r.state === 'refused');
    const waiting = rows.filter((r) => r.state === 'waiting' || r.state === 'sending');
    // keel asked for a wait (429): nothing is sent before it ends, a PIN included, so no Send now and no
    // PIN question; the line says until when.
    const wait = s.waitRuns();
    const pinBtn = askPin(s) && !wait ? h('button', { class: 'btn btn-standard', type: 'button' }, 'Enter your PIN') : null;
    pinBtn?.addEventListener('click', () => pinSheet(s));
    const held = waiting.filter(refusedAhead);
    // Changes send by themselves the moment there is signal and a PIN; Send now is for the doubt
    // (Titus's walk: "can we force send?").
    const sendNow = !pinBtn && !wait && waiting.some((r) => r.state === 'waiting' && !refusedAhead(r)) ? h('button', { class: 'btn', type: 'button', 'data-action': 'send-now' }, 'Send now') : null;
    sendNow?.addEventListener('click', () => {
      if (!navigator.onLine) return toast('No signal. Your changes send by themselves when the phone has it.');
      sendNow.disabled = true;
      sendNow.textContent = 'Sending…';
      void s.flush().finally(() => afterPress(refresh));
    });
    const whenText = waitingLine(s.waitingState());
    const when = waiting.length
      ? h('p', { class: 'muted small', style: 'margin:0', ...(wait ? { 'data-wait': '' } : {}), ...(held.length ? { 'data-held': '' } : {}) }, whenText)
      : '';
    main.replaceChildren(
      topbar('Waiting to send', `#/w/${s.id}`),
      ...needs.map((r) => conflictCard(s, r)),
      ...gone.map((r) => goneCard(s, r)),
      ...refused.map((r) => refusedCard(s, r)),
      waiting.length
        ? h(
            'div',
            { class: 'stack' },
            h('p', { class: 'section-label' }, plural(waiting.length, 'change')),
            ...waiting.map((r) =>
              h(
                'a',
                { class: 'el-row', href: `#/w/${s.id}/e/${r.id}` },
                h(
                  'span',
                  { class: 'label' },
                  // A delete's element is off the screen already: the row keeps its name.
                  h('b', null, r.op === 'delete' ? (r.name || 'Unnamed') : elName(s.get(r.id))),
                  ' ',
                  h(
                    'span',
                    { class: 'muted' },
                    `· ${[r.op === 'create' ? 'new' : r.op === 'delete' ? 'delete' : Object.keys(r.values).map(fieldLabel).join(', '), r.photo ? 'a photo' : '', r.state === 'sending' ? 'sending' : '', ...(r.op === 'delete' ? [] : markWords(s.get(r.id)))].filter(Boolean).join(' · ')}`,
                  ),
                ),
              ),
            ),
          )
        : '',
      when,
      pinBtn ?? '',
      sendNow ?? '',
      !rows.length ? h('p', { class: 'empty' }, 'Everything is sent.') : '',
      tabbar(s, null),
    );
  };
  refresh();
  return { el: main, refresh };
}
