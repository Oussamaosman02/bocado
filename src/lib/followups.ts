/* Follow-up suggestions: the orchestrator ends its answer with one line 'FOLLOWUPS: a | b | c'. Shared by server and client. */
export const FU_RE = /^[\s>*_#-]*FOLLOW[\s-]?UPS?\s*\**\s*:/i;

/** Could this unfinished line still turn into a FOLLOWUPS line? (then it must not be shown yet) */
export function maybeFollowups(partial: string) {
  if (FU_RE.test(partial)) return true;
  const r = partial.replace(/^[\s>*_#-]*/, '').replace(/[\s-]/g, '').toUpperCase();
  return 'FOLLOWUPS:'.startsWith(r) || 'FOLLOWUP:'.startsWith(r);
}

/** Splits the FOLLOWUPS line off a finished answer. */
export function splitFollowups(text: string): { text: string; chips: string[] } {
  const lines = text.split('\n');
  let i = lines.length - 1;
  while (i >= 0 && !FU_RE.test(lines[i])) i--;
  if (i < 0) return { text, chips: [] };
  const chips = lines[i]
    .replace(FU_RE, '')
    .split('|')
    .map((s) => s.replace(/[*_`"“”«»]/g, '').trim())
    .filter((s) => s.length > 1 && s.length <= 80);
  return { text: lines.slice(0, i).join('\n').trimEnd(), chips: [...new Set(chips)].slice(0, 4) };
}

/** Streaming text as it may be shown: cut at a FOLLOWUPS line, and hold back a last line that may become one. */
export function hideFollowups(s: string) {
  const lines = s.split('\n');
  const i = lines.findIndex((l) => FU_RE.test(l));
  if (i >= 0) return lines.slice(0, i).join('\n');
  const last = lines[lines.length - 1];
  return last && maybeFollowups(last) ? lines.slice(0, -1).join('\n') : s;
}
