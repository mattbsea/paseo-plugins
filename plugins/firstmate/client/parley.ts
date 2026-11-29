/**
 * Parley asks the first mate to put the open questions to the person at the
 * keyboard. It is sent the way a typed message is (`firstmate.mate.ask`), so
 * the words live here, next to the button, rather than in `templates/`.
 */
import type { CaptainMessage } from "../shared/attachments";
import { captainMessage } from "./attachments";

export const PARLEY_LABEL = "Parley";

/** Hover text and the accessibility label. */
export const PARLEY_TOOLTIP = "Parley: ask me the open questions";

/** The message Parley sends. Edit this string to change what is asked. */
export const PARLEY_PROMPT =
  "Parley: go through every open question and pending decision on the board and in the records that needs my input. Ask me them now using the AskUserQuestion tool: one focused question per decision, 2-4 options each, with your recommended option listed first and marked (Recommended), and enough context in each question that it stands on its own. Group up to 4 questions per AskUserQuestion call. Act on my answers when I reply.";

/** The same payload Send builds for typed words, with nothing attached. */
export function parleyMessage(): CaptainMessage {
  return captainMessage(PARLEY_PROMPT, []);
}

/**
 * Hands the prompt to the chat's sender. The draft is not involved: Parley
 * does not read it, clear it, or attach what is on it. Returns whether the
 * sender accepted the message.
 */
export function sendParley(send: (message: CaptainMessage) => boolean): boolean {
  return send(parleyMessage());
}
