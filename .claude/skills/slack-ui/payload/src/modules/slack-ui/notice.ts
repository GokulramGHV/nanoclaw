/** The wording of a card failure notice (pure, so the handlers and the tests use one source). */

/** What is known about the card a failed call was for. */
export type CardFacts = { cardTemplate?: string; cardId?: string };

const SAFE_NAME = /^[A-Za-z0-9._-]{1,80}$/;
const safe = (v: unknown): string | undefined => (typeof v === 'string' && SAFE_NAME.test(v) ? v : undefined);

/** Only values that are plain names are kept, so a notice cannot carry free text in its structured fields or its heading. */
export function cleanFacts(facts: CardFacts | undefined): CardFacts {
  const cardTemplate = safe(facts?.cardTemplate);
  const cardId = safe(facts?.cardId);
  return { ...(cardTemplate ? { cardTemplate } : {}), ...(cardId ? { cardId } : {}) };
}

/**
 * The notice text: `post_card failed (template "<name>"): <reason>`, or
 * `update_card failed (card <cardId>, template "<name>"): <reason>`, with whichever of the two is known; the plain
 * `<tool> failed: <reason>` when neither is.
 */
export function failureText(tool: 'post_card' | 'update_card' | 'private_reply', reason: string, facts: CardFacts | undefined): string {
  const f = cleanFacts(facts);
  const known = [f.cardId ? `card ${f.cardId}` : '', f.cardTemplate ? `template "${f.cardTemplate}"` : ''].filter(Boolean);
  return `${tool} failed${known.length ? ` (${known.join(', ')})` : ''}: ${reason}`;
}
