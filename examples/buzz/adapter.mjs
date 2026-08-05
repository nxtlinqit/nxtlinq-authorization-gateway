import { spawnSync } from 'node:child_process';

function lastMatch(text, expression) {
  return [...text.matchAll(expression)].at(-1);
}

/** Translate Buzz's ACP prompt wrapper into host-owned reply routing data. */
export function parseBuzzPromptContext(params) {
  const prompt = Array.isArray(params?.prompt) ? params.prompt : [];
  const text = prompt
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');

  const channelId = lastMatch(text, /Channel:.*\(#([0-9a-f-]{36})\)/giu)?.[1];
  const instructedReplyTo = lastMatch(text, /--reply-to\s+([0-9a-f]{64})/giu)?.[1];
  const triggeringEventId = lastMatch(text, /Event ID:\s*([0-9a-f]{64})/giu)?.[1];

  // buzz-acp may prepend conversation history. Only the final event's Content
  // is an instruction for this turn; prior requests must not affect policy input.
  const contentMarker = 'Content: ';
  const contentStart = text.lastIndexOf(contentMarker);
  let instruction = text;
  if (contentStart !== -1) {
    const contentAndMetadata = text.slice(contentStart + contentMarker.length);
    const tagsStart = contentAndMetadata.indexOf('\nTags:');
    instruction = (tagsStart === -1
      ? contentAndMetadata
      : contentAndMetadata.slice(0, tagsStart)).trim();
  }

  return {
    instruction,
    replyTarget: channelId && (instructedReplyTo ?? triggeringEventId)
      ? { channelId, eventId: instructedReplyTo ?? triggeringEventId }
      : undefined,
  };
}

/**
 * Buzz-specific delivery adapter. Authorization core never imports this file;
 * the host remains responsible for displaying an already-decided result.
 */
export function publishBuzzThreadReply(replyTarget, text, options = {}) {
  if (!replyTarget) return undefined;
  const command = options.command ?? process.env.BUZZ_CLI_COMMAND?.trim() ?? 'buzz';
  const result = spawnSync(command, [
    'messages',
    'send',
    '--channel', replyTarget.channelId,
    '--content', text,
    '--reply-to', replyTarget.eventId,
  ], {
    encoding: 'utf8',
    env: options.env ?? process.env,
  });
  if (result.error) return `could not start Buzz CLI: ${result.error.message}`;
  if (result.status !== 0) return `Buzz CLI exited with status ${result.status}`;
  return undefined;
}

