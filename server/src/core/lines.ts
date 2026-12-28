import type { Readable } from 'node:stream';

// JSON allows raw U+2028 and U+2029 inside strings, but node:readline ends a line there. Split on LF (or CRLF) only.
function lineSplitter() {
  let rest = '';
  const clean = (line: string) => line.endsWith('\r') ? line.slice(0, -1) : line;
  return {
    push(chunk: string) {
      const lines = chunk.split('\n');
      lines[0] = rest + lines[0];
      rest = lines.pop()!;
      return lines.map(clean);
    },
    end: () => rest ? [clean(rest)] : [],
  };
}

/** Calls back synchronously, so every line, even an unterminated last one, arrives before a child process emits `close`. */
export function onLines(stream: Readable, onLine: (line: string) => void) {
  const splitter = lineSplitter();
  // setEncoding keeps a UTF-8 character split across chunks whole.
  stream.setEncoding('utf8')
    .on('data', (chunk: string) => splitter.push(chunk).forEach(onLine))
    .on('end', () => splitter.end().forEach(onLine));
}

/** Reads no further until the consumer has handled each line. */
export async function* readLines(stream: Readable) {
  const splitter = lineSplitter();
  for await (const chunk of stream.setEncoding('utf8')) yield* splitter.push(chunk);
  yield* splitter.end();
}
