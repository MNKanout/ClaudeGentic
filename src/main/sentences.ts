// Cuts streamed reply text into sentences as soon as each one is complete,
// so the first sentence can be spoken while the rest is still being written.

// A sentence ends at . ! or ? followed by whitespace, or at a line break.
const BOUNDARY = /[.!?]+["')\]]*(?=\s)|\n/g;

export class SentenceSplitter {
  private buffer = '';

  // Add streamed text; returns the sentences it completed.
  push(text: string): string[] {
    this.buffer += text;
    const sentences: string[] = [];
    let start = 0;
    BOUNDARY.lastIndex = 0;
    for (
      let match = BOUNDARY.exec(this.buffer);
      match;
      match = BOUNDARY.exec(this.buffer)
    ) {
      const end = match.index + match[0].length;
      const sentence = this.buffer.slice(start, end).trim();
      if (sentence) sentences.push(sentence);
      start = end;
    }
    this.buffer = this.buffer.slice(start);
    return sentences;
  }

  // The text after the last boundary, at the end of the reply.
  flush(): string[] {
    const rest = this.buffer.trim();
    this.buffer = '';
    return rest ? [rest] : [];
  }
}
