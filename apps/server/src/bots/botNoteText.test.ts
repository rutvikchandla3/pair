import { describe, expect, it } from "vite-plus/test";

import { isStatusNoteText } from "./botNoteText.ts";

describe("isStatusNoteText", () => {
  it("recognises dated status logs", () => {
    expect(
      isStatusNoteText("1 Dec 06:34 UTC: Pair Cloud dropped again and was back by 06:34 UTC."),
    ).toBe(true);
    expect(isStatusNoteText("30 Nov 12:40 UTC: the Pair Cloud link dropped again.")).toBe(true);
    expect(isStatusNoteText("27 Nov 13:00 IST: asked about Kousik's secrets handoff.")).toBe(true);
    expect(isStatusNoteText("At 11:02 IST 26 Nov I reminded the user about ask:64a3a1.")).toBe(
      true,
    );
    expect(isStatusNoteText('Mon 30 Nov IST calendar: 11:00 Akshaja "Pair in Orchestrate".')).toBe(
      true,
    );
    expect(isStatusNoteText("told the user the cloud link was back")).toBe(true);
  });

  it("leaves durable rules and preferences alone", () => {
    expect(isStatusNoteText("Always give times to me in IST.")).toBe(false);
    expect(isStatusNoteText("Default to Pair Cloud sessions for work.")).toBe(false);
    expect(
      isStatusNoteText('Reply style: lead with the answer word ("Yes", "Nope", "Done").'),
    ).toBe(false);
    expect(
      isStatusNoteText("Don't start CI-fix jobs for pair#86 until the user hands it back."),
    ).toBe(false);
    expect(
      isStatusNoteText("Start sessions with bot_start_session and an explicit modelSelection."),
    ).toBe(false);
    // Rules that open with a capitalised word and a number, or mention a clock time later on.
    expect(isStatusNoteText("Use 2 spaces for indentation.")).toBe(false);
    expect(isStatusNoteText("Max 3 reviewers per PR.")).toBe(false);
    expect(isStatusNoteText("Run triage at 15:00 IST every weekday.")).toBe(false);
    expect(isStatusNoteText("From now on, send the digest at 09:00 IST.")).toBe(false);
    expect(isStatusNoteText("Never book anything before 10:00 UTC on Dec 24.")).toBe(false);
  });
});
