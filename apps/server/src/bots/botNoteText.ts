/**
 * Status-shaped note text: a dated log line or a running status update, not a durable rule.
 * `bot_learn` still accepts it, but Pair files it in the timeline instead of the playbook.
 *
 * Kept deliberately narrow: only a date or clock stamp that opens the text counts, so a rule that
 * mentions a time ("Run triage at 15:00 IST", "Always give times to me in IST") stays a note.
 */
const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*";
const WEEKDAY = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*";
const CLOCK = "\\d{1,2}:\\d{2}";
const LEADING_STAMP = new RegExp(
  `^(?:[Aa]t )?(?:${WEEKDAY},? )?(?:\\d{1,2} ${MONTH}|${MONTH} \\d{1,2}|${CLOCK})\\b`,
);
const STATUS_OPENER = /^(?:told the user|asked the user|an? FYI|no reply needed)\b/i;

/** True when `text` reads as a status log, which belongs in job history rather than memory. */
export const isStatusNoteText = (text: string): boolean => {
  const trimmed = text.trim();
  return LEADING_STAMP.test(trimmed) || STATUS_OPENER.test(trimmed);
};
