/**
 * Status-shaped note text: a dated log line or a running status update, not a durable rule.
 * `bot_learn` still accepts it, but Pair files it in the timeline instead of the playbook.
 *
 * Kept deliberately narrow: only an explicit date or clock stamp counts, so a rule that merely
 * mentions a time ("Always give times to me in IST") stays a note.
 */
const LEADING_DATE = /^(?:\d{1,2} [A-Z][a-z]{2}\b|\d{1,2}:\d{2}\b|[A-Z][a-z]{2} \d{1,2}\b)/;
const CLOCK_STAMP = /\b\d{1,2}:\d{2}\s?(?:UTC|IST)\b/;
const STATUS_OPENER = /^(?:told the user|asked the user|an? FYI|no reply needed)\b/i;

/** True when `text` reads as a status log, which belongs in job history rather than memory. */
export const isStatusNoteText = (text: string): boolean => {
  const trimmed = text.trim();
  return LEADING_DATE.test(trimmed) || CLOCK_STAMP.test(trimmed) || STATUS_OPENER.test(trimmed);
};
