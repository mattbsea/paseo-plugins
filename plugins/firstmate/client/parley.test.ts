import { expect, it } from "vitest";
import type { CaptainMessage } from "../shared/attachments";
import { PARLEY_PROMPT, parleyMessage, sendParley } from "./parley";

const PROMPT =
  "Parley: go through every open question and pending decision on the board and in the records that needs my input. Ask me them now using the AskUserQuestion tool: one focused question per decision, 2-4 options each, with your recommended option listed first and marked (Recommended), and enough context in each question that it stands on its own. Group up to 4 questions per AskUserQuestion call. Act on my answers when I reply.";

it("keeps the parley prompt as one editable constant", () => {
  expect(PARLEY_PROMPT).toBe(PROMPT);
});

it("sends that prompt as a typed message with nothing attached", () => {
  expect(parleyMessage()).toEqual({ text: PROMPT });
});

it("goes through the typed-message sender and reports a refusal", () => {
  const sent: CaptainMessage[] = [];
  expect(
    sendParley((message) => {
      sent.push(message);
      return true;
    }),
  ).toBe(true);
  expect(sent).toEqual([{ text: PROMPT }]);
  expect(sendParley(() => false)).toBe(false);
});
