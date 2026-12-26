import { useCallback, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';

import { api } from '@/shared/api';
import { draftGeneration, readDraftText, writeDraftText } from '@/shared/chatDrafts';
import { escapeRegExp } from '@/modules/chat/utils/chatFormatting';
import { createFakeSubmitEvent } from '@/modules/chat/utils/composerSubmit';
import type { ComposerSubmit } from '@/modules/chat/utils/composerSubmit';
import type { ChatMessage, CommandModalPayload, CostCommandData, HelpCommandData, LLMProvider, ModelCommandData, Project, ProjectSession, SlashCommand, StatusCommandData } from '@/shared/types';

type CommandExecutionResult = {
  type: 'builtin' | 'custom';
  action?: string;
  data?: any;
  content?: string;
  hasBashCommands?: boolean;
  hasFileIncludes?: boolean;
};

type UseComposerCommandsArgs = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  currentProviderModel: string;
  tokenBudget: Record<string, unknown> | null;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  /** The text a send reads, which is ahead of `input` until the next render. */
  inputValueRef: MutableRefObject<string>;
  /** The chat the composer shows, which can be another one by the time the server has read a command. */
  draftScopeRef: MutableRefObject<string | null>;
  /** The composer's submit, through which a custom command's text is sent. */
  handleSubmitRef: MutableRefObject<ComposerSubmit | null>;
  addMessage: (msg: ChatMessage) => void;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
};

/** For a command whose chat is no longer open: it waits there. */
function keepInItsChat(scope: string | null, command: string): void {
  if (scope && !readDraftText(scope)) writeDraftText(scope, command);
}

/**
 * Runs slash commands: built-in ones open a dialog or a page, custom ones
 * become the message that is sent. Used by useChatComposerState.
 */
export function useComposerCommands({
  selectedProject,
  selectedSession,
  currentSessionId,
  provider,
  currentProviderModel,
  tokenBudget,
  input,
  setInput,
  inputValueRef,
  draftScopeRef,
  handleSubmitRef,
  addMessage,
  onFileOpen,
  onShowSettings,
}: UseComposerCommandsArgs) {
  // What the open command dialog shows; null while none is open.
  const [commandModalPayload, setCommandModalPayload] = useState<CommandModalPayload | null>(null);

  const handleBuiltInCommand = useCallback(
    (result: CommandExecutionResult) => {
      const { action, data } = result;
      switch (action) {
        case 'help':
          setCommandModalPayload({
            kind: 'help',
            data: (data || {}) as HelpCommandData,
          });
          break;

        case 'models':
          setCommandModalPayload({
            kind: 'models',
            data: (data || {}) as ModelCommandData,
          });
          break;

        case 'cost': {
          setCommandModalPayload({
            kind: 'cost',
            data: (data || {}) as CostCommandData,
          });
          break;
        }

        case 'status': {
          setCommandModalPayload({
            kind: 'status',
            data: (data || {}) as StatusCommandData,
          });
          break;
        }

        case 'memory':
          if (data.error) {
            addMessage({
              type: 'assistant',
              content: `Warning: ${data.message}`,
              timestamp: Date.now(),
            });
          } else {
            addMessage({
              type: 'assistant',
              content: `${data.message}\n\nPath: \`${data.path}\``,
              timestamp: Date.now(),
            });
            if (data.exists && onFileOpen) {
              onFileOpen(data.path);
            }
          }
          break;

        case 'config':
          onShowSettings?.();
          break;

        default:
          console.warn('Unknown built-in command action:', action);
      }
    },
    [onFileOpen, onShowSettings, addMessage],
  );

  const closeCommandModal = useCallback(() => {
    setCommandModalPayload(null);
  }, []);

  /**
   * Sends a text of its own through the composer, in one step: by the next one another chat could be
   * open, the user signed out, or the text sent by hand. What the user is writing stays, unless it is
   * the text that this one replaces.
   */
  const sendText = useCallback((text: string, replaces = '') => {
    const written = inputValueRef.current === replaces ? '' : inputValueRef.current;
    setInput(text);
    inputValueRef.current = text;
    // The text is the message itself: it skips slash-command interception.
    void handleSubmitRef.current?.(createFakeSubmitEvent(), undefined, { skipCommandInterception: true });
    if (written && !inputValueRef.current) {
      setInput(written);
      inputValueRef.current = written;
    }
  }, [handleSubmitRef, inputValueRef, setInput]);

  const triggerIdleCompaction = useCallback(() => sendText('/compact'), [sendText]);

  const handleCustomCommand = useCallback((result: CommandExecutionResult, composerText: string) => {
    if (result.hasBashCommands) {
      const confirmed = window.confirm(
        'This command contains bash commands that will be executed. Do you want to proceed?',
      );
      if (!confirmed) {
        addMessage({
          type: 'assistant',
          content: 'Command execution cancelled',
          timestamp: Date.now(),
        });
        return;
      }
    }

    sendText(result.content || '', composerText);
  }, [addMessage, sendText]);

  const executeCommand = useCallback(
    async (command: SlashCommand, rawInput?: string, options?: { preserveInput?: boolean }) => {
      if (!command || !selectedProject) {
        return;
      }

      const scope = draftScopeRef.current;
      const generation = draftGeneration();
      const composerText = inputValueRef.current;
      const effectiveInput = rawInput ?? input;
      try {
        // Everything typed after the command name is its argument text, line
        // breaks included (`[\s\S]`, unlike `.`), trimmed as the Claude Code CLI
        // does. `$ARGUMENTS` gets it verbatim; `$1`, `$2`, … get its tokens.
        // The name must open the input and end at whitespace or the end: a pick
        // from the slash menu passes the whole composer, where the name may
        // appear later or inside a longer word ("see /echo2 …" has no arguments).
        const commandMatch = effectiveInput
          .trimStart()
          .match(new RegExp(`^${escapeRegExp(command.name)}(?=\\s|$)([\\s\\S]*)`));
        const rawArgs = commandMatch ? commandMatch[1].trim() : '';
        const args = rawArgs ? rawArgs.split(/\s+/) : [];

        // The `/api/commands/execute` context sends `projectId` now instead of
        // a folder-derived project name; the path is still included verbatim.
        const context = {
          projectPath: selectedProject.fullPath || selectedProject.path,
          projectId: selectedProject.projectId,
          sessionId: currentSessionId || selectedSession?.id || null,
          provider,
          model: currentProviderModel,
          tokenUsage: tokenBudget,
        };

        const response = await api.commands.execute({
          commandName: command.name,
          commandPath: command.path,
          args,
          rawArgs,
          context,
        });

        if (!response.ok) {
          let errorMessage = `Failed to execute command (${response.status})`;
          try {
            const errorData = await response.json();
            errorMessage = errorData?.message || errorData?.error || errorMessage;
          } catch {
            // Ignore JSON parse failures and use fallback message.
          }
          throw new Error(errorMessage);
        }

        const result = (await response.json()) as CommandExecutionResult;
        // The user has signed out meanwhile, and nothing of theirs may be left for the next one.
        if (draftGeneration() !== generation) return;

        const chatIsOpen = draftScopeRef.current === scope;
        if (result.type === 'builtin') {
          handleBuiltInCommand(result);
          if (!options?.preserveInput && chatIsOpen && inputValueRef.current === composerText) {
            setInput('');
            inputValueRef.current = '';
          }
        } else if (result.type === 'custom') {
          if (chatIsOpen) {
            handleCustomCommand(result, composerText);
          } else {
            keepInItsChat(scope, effectiveInput);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.error('Error executing command:', error);
        addMessage({
          type: 'assistant',
          content: `Error executing command: ${message}`,
          timestamp: Date.now(),
        });
      }
    },
    [
      currentProviderModel,
      currentSessionId,
      draftScopeRef,
      handleBuiltInCommand,
      handleCustomCommand,
      input,
      inputValueRef,
      provider,
      selectedProject,
      selectedSession?.id,
      setInput,
      addMessage,
      tokenBudget,
    ],
  );

  const showCostModal = useCallback(() => {
    executeCommand(
      {
        name: '/cost',
        description: 'Display token usage information',
        namespace: 'builtin',
        metadata: { type: 'builtin' },
      } as SlashCommand,
      '/cost',
      { preserveInput: true },
    );
  }, [executeCommand]);

  return { commandModalPayload, closeCommandModal, executeCommand, showCostModal, triggerIdleCompaction };
}
