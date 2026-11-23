// What the panel shows of an answer while it streams.
//
//   - Automatic answers may start with a line "Q: <the question as the AI
//     understood it>": it goes to the card's header, not into the text,
//     so the user sees at no extra cost whether the question was heard right.
//   - A label in front of the spoken part ("Honest answer:", "You could
//     say:") is dropped: the prompt forbids it, and this makes sure.
//   - An automatic answer may be exactly "..." (nothing useful to say): the
//     card never appears.
// While the start is still ambiguous (it could become "Q:" or a label, or it
// is only dots) the text is held back; that is one or two tokens.

const LABELS = ['honest answer', 'you could say', 'you can say', 'suggested answer', 'suggested reply', 'answer', 'reply', 'response', 'say', 'script', 'spoken'];
const LABEL_RE = new RegExp(`^\\s*(?:\\*\\*)?(?:${LABELS.join('|')})(?:\\*\\*)?\\s*:(?:\\*\\*)?\\s*`, 'i');
const Q_RE = /^\s*(?:\*\*)?(?:q|question|understood)(?:\*\*)?\s*:\s*/i;
const DOTS = /^[\s.…]*$/;

// raw: everything streamed so far. done: the answer finished.
// -> {hold, question, text, empty}
export function parseAnswer(raw, { auto = false, done = false } = {}) {
  let t = String(raw || '');
  let question = null;
  const lead = t.replace(/^\s+/, '');
  // "Q: ..." line (auto answers only).
  if (auto) {
    if (Q_RE.test(lead)) {
      const nl = lead.indexOf('\n');
      if (nl < 0 && !done) return { hold: true, question: null, text: '', empty: false };
      const line = nl < 0 ? lead : lead.slice(0, nl);
      question = line.replace(Q_RE, '').replace(/\*\*/g, '').trim() || null;
      t = nl < 0 ? '' : lead.slice(nl + 1);
    } else if (!done && lead.length < 12 && /^(?:\*\*)?(?:q|qu|que|ques|quest|questi|questio|question|u|un|und|unde|under|unders|underst|understo|understoo|understood)?\s*$/i.test(lead) && lead.length) {
      return { hold: true, question: null, text: '', empty: false };
    }
  }
  let body = t.replace(/^\s+/, '');
  if (!done) {
    const low = body.toLowerCase().replace(/^\*\*/, '');
    if (body.length < 24 && low.length && LABELS.some((l) => `${l}:`.startsWith(low) || `${l}**:`.startsWith(low))) return { hold: true, question, text: '', empty: false };
  }
  body = body.replace(LABEL_RE, '');
  if (auto && DOTS.test(body)) return { hold: !done, question, text: '', empty: done };
  return { hold: false, question, text: body, empty: false };
}
