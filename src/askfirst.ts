/**
 * A step that asks first: the first tap puts the question on the button, a second one does it.
 *
 * The second tap counts only when it was made after the question had stood there for a moment, so a
 * double tap never answers a question nobody has read. A tap is told by when it was made
 * (`timeStamp`), never by when the page got to it: a phone busy for a second hears both at once.
 */

/** How long the question stands before an answer counts: longer than a double tap, shorter than reading it. */
export const ASK_MS = 700;

/** Wires `button`; the answer puts the step back to its first tap. */
export function askFirst(button: HTMLElement, ask: () => void, act: () => void): () => void {
  let askedAt: number | null = null;
  button.addEventListener('click', (e) => {
    if (askedAt === null) {
      ask();
      askedAt = performance.now();
      return;
    }
    if (e.timeStamp - askedAt < ASK_MS) return;
    act();
  });
  return () => {
    askedAt = null;
  };
}
