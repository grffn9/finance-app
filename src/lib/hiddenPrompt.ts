import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

/** Asks one question and resolves with the typed line, or null when the person cancels (Ctrl+C or Ctrl+D). */
export type AskHidden = (question: string) => Promise<string | null>;

/**
 * Runs `body` with a prompt that never shows what is typed. Only the questions are written to `output`.
 * One reader serves every question, so text pasted or typed ahead is not lost between them.
 * `input` must be a terminal: it goes into raw mode, which is what stops the echo.
 */
export async function withHiddenPrompt<T>(
  body: (ask: AskHidden) => Promise<T>,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): Promise<T> {
  const discard = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = createInterface({ input, output: discard, terminal: true, historySize: 0 });
  reader.on('SIGINT', () => reader.close());
  const lines = reader[Symbol.asyncIterator]();
  try {
    return await body(async (question) => {
      output.write(question);
      const line = await lines.next();
      output.write('\n');
      return line.done ? null : line.value;
    });
  } finally {
    reader.close();
  }
}
