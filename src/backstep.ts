// The phone's own Back and an open sheet. A sheet has no address, so Back used to leave the page under
// it, and on the first page that was Lantern itself. An open sheet now stands on a step of its own in the
// browser's history, with the page's address: Back takes that step off and closes the sheet, nothing else.
// A sheet closed any other way takes its step off by itself, and whatever wants to go on waits for that
// (`history.back()` lands a moment later, and a page opened in between would be the one it took off).

/** What an open sheet does when Back is pressed; false: it stays (its work is in flight). */
let open: (() => boolean) | null = null;
let leaving = false;
let next: (() => void) | null = null;
let late: ReturnType<typeof setTimeout> | undefined;

const onSheetStep = () => (history.state as { sheet?: boolean } | null)?.sheet === true;
const addStep = () => history.pushState({ sheet: true }, '');

function takeStepOff(): void {
  if (leaving || !onSheetStep()) return;
  leaving = true;
  history.back();
  late = setTimeout(landed, 500); // a browser that says nothing never keeps the next page waiting
}

function landed(): void {
  if (!leaving) return;
  leaving = false;
  clearTimeout(late);
  if (onSheetStep()) history.replaceState(null, ''); // it could not be taken off: it is a page's step now
  const run = next;
  next = null;
  if (run) run();
  else if (open && !onSheetStep()) addStep(); // another sheet opened meanwhile
}

export function sheetOpened(onBack: () => boolean): void {
  open = onBack;
  if (!leaving && !onSheetStep()) addStep();
}

export function sheetClosed(): void {
  open = null;
  // After whoever closed it is done: the next sheet takes this step over, the next page waits for it.
  setTimeout(() => {
    if (!open) takeStepOff();
  }, 0);
}

/** True when `run` waits until the sheet's step is off, false when there is none and the caller goes on itself. */
export function afterSheetStep(run: () => void): boolean {
  if (!leaving && !onSheetStep()) return false;
  next = run;
  takeStepOff();
  return true;
}

/** A page's Back arrow: the page before, or `instead` where there is none (a step taken off still counts in history.length). */
export function stepBack(instead: () => void): void {
  let moved = false;
  const yes = () => {
    moved = true;
  };
  window.addEventListener('popstate', yes, { once: true });
  window.addEventListener('pagehide', yes, { once: true });
  history.back();
  setTimeout(() => {
    window.removeEventListener('popstate', yes);
    window.removeEventListener('pagehide', yes);
    if (!moved) instead();
  }, 400);
}

/** Once, at the start. */
export function watchBack(): void {
  window.addEventListener('popstate', () => {
    if (leaving) landed();
    else if (open) {
      if (!onSheetStep() && !open()) addStep();
    } else takeStepOff(); // Back onto the step of a sheet a link was tapped in: it is long closed
  });
  takeStepOff(); // a page read anew with a sheet open
}
