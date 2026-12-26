import type { ProviderRunFunction } from '@/shared/types.js';

/**
 * Cleans the AI-generated commit message by removing markdown, code blocks, and extra formatting
 * @param {string} text - Raw AI response
 * @returns {string} Clean commit message
 */
function cleanCommitMessage(text: string): string {
  if (!text || !text.trim()) {
    return '';
  }

  let cleaned = text.trim();

  // Remove markdown code blocks
  cleaned = cleaned.replace(/```[a-z]*\n/g, '');
  cleaned = cleaned.replace(/```/g, '');

  // Remove markdown headers
  cleaned = cleaned.replace(/^#+\s*/gm, '');

  // Remove leading/trailing quotes
  cleaned = cleaned.replace(/^["']|["']$/g, '');

  // If there are multiple lines, take everything (subject + body)
  // Just clean up extra blank lines
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n');

  // Remove any explanatory text before the actual commit message
  // Look for conventional commit pattern and start from there
  const conventionalCommitMatch = cleaned.match(/(feat|fix|docs|style|refactor|perf|test|build|ci|chore)(\(.+?\))?:.+/s);
  if (conventionalCommitMatch) {
    cleaned = cleaned.substring(cleaned.indexOf(conventionalCommitMatch[0]));
  }

  return cleaned.trim();
}

/** Creates the writer of commit messages around the two agents it can ask. Used by git.routes.ts. */
export function createCommitMessageService(
  { queryClaude: queryClaudeSDK, queryCursor: spawnCursor }: { queryClaude: ProviderRunFunction; queryCursor: ProviderRunFunction },
) {

  /**
   * Generates a commit message using AI (Claude SDK or Cursor CLI)
   */
  async function generateCommitMessageWithAI(
    files: string[],
    diffContext: string,
    provider: string,
    projectPath: string,
  ): Promise<string> {
    // Create the prompt
    const prompt = `Generate a conventional commit message for these changes.

REQUIREMENTS:
- Format: type(scope): subject
- Include body explaining what changed and why
- Types: feat, fix, docs, style, refactor, perf, test, build, ci, chore
- Subject under 50 chars, body wrapped at 72 chars
- Focus on user-facing changes, not implementation details
- Consider what's being added AND removed
- Return ONLY the commit message (no markdown, explanations, or code blocks)

FILES CHANGED:
${files.map(f => `- ${f}`).join('\n')}

DIFFS:
${diffContext.substring(0, 4000)}

Generate the commit message:`;

    try {
      // Create a simple writer that collects the response
      let responseText = '';
      const writer = {
        send: (data: unknown) => {
          try {
            const parsed = (typeof data === 'string' ? JSON.parse(data) : data) as Record<string, any>;
            console.log('🔍 Writer received message type:', parsed.type);

            // Handle different message formats from Claude SDK and Cursor CLI
            // Claude SDK sends: {type: 'claude-response', data: {message: {content: [...]}}}
            if (parsed.type === 'claude-response' && parsed.data) {
              const message = parsed.data.message || parsed.data;
              console.log('📦 Claude response message:', JSON.stringify(message, null, 2).substring(0, 500));
              if (message.content && Array.isArray(message.content)) {
                // Extract text from content array
                for (const item of message.content) {
                  if (item.type === 'text' && item.text) {
                    console.log('✅ Extracted text chunk:', item.text.substring(0, 100));
                    responseText += item.text;
                  }
                }
              }
            }
            // Cursor CLI sends: {type: 'cursor-output', output: '...'}
            else if (parsed.type === 'cursor-output' && parsed.output) {
              console.log('✅ Cursor output:', parsed.output.substring(0, 100));
              responseText += parsed.output;
            }
            // Also handle direct text messages / unified NormalizedMessage
            else if ((parsed.type === 'text' && parsed.text) || (parsed.kind === 'text' && parsed.content)) {
              const chunk = String(parsed.text ?? parsed.content);
              console.log('✅ Direct text:', chunk.substring(0, 100));
              responseText += chunk;
            }
          } catch (e) {
            // Ignore parse errors
            console.error('Error parsing writer data:', e);
          }
        },
        setSessionId: () => {}, // No-op for this use case
      };

      console.log('🚀 Calling AI agent with provider:', provider);
      console.log('📝 Prompt length:', prompt.length);

      // Call the appropriate agent
      if (provider === 'claude') {
        await queryClaudeSDK(prompt, {
          cwd: projectPath,
          permissionMode: 'bypassPermissions',
          model: 'sonnet'
        }, writer);
      } else if (provider === 'cursor') {
        await spawnCursor(prompt, {
          cwd: projectPath,
          skipPermissions: true
        }, writer);
      }

      console.log('📊 Total response text collected:', responseText.length, 'characters');
      console.log('📄 Response preview:', responseText.substring(0, 200));

      // Clean up the response
      const cleanedMessage = cleanCommitMessage(responseText);
      console.log('🧹 Cleaned message:', cleanedMessage.substring(0, 200));

      return cleanedMessage || 'chore: update files';
    } catch (error) {
      console.error('Error generating commit message with AI:', error);
      // Fallback to simple message
      return `chore: update ${files.length} file${files.length !== 1 ? 's' : ''}`;
    }
  }

  return { generateCommitMessageWithAI };
}
