import type { FormEvent, KeyboardEvent, MouseEvent, TouchEvent } from 'react';

import type { QueuedDraft } from '@/shared/types';

/** How a submit differs from the user pressing Send. Used by useChatComposerState. */
export type SubmitOptions = {
  /**
   * Send the text as a chat message even when it starts with "/" (or is
   * "help"). Set only for the re-submit of a custom command's expanded body:
   * like the Claude Code CLI, that body is never read as a command again, so a
   * body that opens with its own or another command's name cannot loop or
   * run that command instead of being sent.
   */
  skipCommandInterception?: boolean;
};

/** Sends what the composer holds, or the queued message it is given. Used by useChatComposerState and useComposerCommands. */
export type ComposerSubmit = (
  event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
  queuedSubmission?: QueuedDraft,
  submitOptions?: SubmitOptions,
) => Promise<void>;

/** Stands in for the form event when code, not the user, submits. Used by useChatComposerState and useComposerCommands. */
export const createFakeSubmitEvent = () => {
  return { preventDefault: () => undefined } as unknown as FormEvent<HTMLFormElement>;
};
