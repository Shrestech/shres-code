/**
 * Incremental block-level markdown parsing for an append-only text stream.
 *
 * Re-parsing the whole accumulated document on every streaming chunk is
 * quadratic in the final reply length. CommonMark block parsing is line-based
 * and appended text can only reshape the parse frontier — the last top-level
 * block (a paragraph becoming a setext heading or a table, a list continuing
 * after a blank line, an unclosed fence swallowing lines) — so earlier blocks
 * are final. This parser therefore freezes all but the trailing
 * {@link UNSTABLE_TAIL_BLOCKS} blocks and re-parses only the source tail
 * behind them: each source region is parsed O(1) times over the stream
 * instead of once per chunk.
 *
 * The freeze boundary comes from the parser's own `position` offsets, never
 * from custom source scanning. The cut sits at the *end offset* of the last
 * frozen block (not the next block's start): a following block's start offset
 * excludes up to three spaces of insignificant leading indentation, which is
 * harmless to drop, but cutting at the previous end also keeps the
 * inter-block blank lines in the tail so the sliced source stays verbatim.
 *
 * The trailing fence this design cannot freeze is handled separately: an
 * unclosed fence runs to the end of the source, so every chunk would re-parse
 * all of its body. While the tail's last block is an open fence, an appended
 * chunk that cannot close it is appended to the block's own value instead of
 * being re-parsed — a fence body is literal text by definition, so nothing in
 * it can reshape the block structure. The frame that brings the closing fence
 * takes the normal path and parses the whole tail once more.
 *
 * Known deviation, shared with any prefix-freeze scheme: micromark resolves
 * reference-style links and footnotes document-wide at parse time, so a
 * reference whose definition lands on the other side of the freeze boundary
 * renders literally until the settled full parse self-heals it.
 */

import type { Code, Root, RootContent } from 'mdast'

/**
 * Trailing blocks kept unstable. Appended text reshapes at most the last
 * block; the second-to-last is retained as safety margin so a freeze decision
 * never has to reason about the parse frontier.
 */
const UNSTABLE_TAIL_BLOCKS = 2

/**
 * The opening fence line: up to three spaces, then one marker character
 * repeated. The run is a single character in CommonMark — an info string that
 * starts with the other marker (``~``js```) belongs to the info string, not to
 * the fence — so the alternation must not mix backticks and tildes.
 */
const OPENING_FENCE = /^ {0,3}(?:`{3,}|~{3,})/

/**
 * A block's value for its body source: micromark trims exactly one trailing
 * line ending from an open fence's body and keeps every other byte, including
 * carriage returns inside the body. Any of the three CommonMark line endings
 * counts as that one terminator.
 * @param body - the fence's body source, exactly as it appears after the opening line.
 * @returns the mdast node value.
 */
function fenceValue(body: string): string {
  if (body.endsWith('\r\n')) return body.slice(0, -2)
  if (body.endsWith('\n') || body.endsWith('\r')) return body.slice(0, -1)
  return body
}

/**
 * Where the body's current last line stands in the closing-fence grammar: up to
 * three spaces, the opening fence's marker character repeated at least as many
 * times as the opening fence used, then nothing but spaces and tabs. Feeding
 * characters keeps the judgement incremental, so an appended chunk costs its own
 * length and never a re-scan of the fence body.
 */
interface FenceLine {
  /** Leading spaces seen on this line (CommonMark allows up to three). */
  readonly indent: number
  /** Markers seen on this line so far. */
  readonly markers: number
  /** The line has left its markers for trailing whitespace. */
  readonly trailing: boolean
  /** The line can no longer close the fence. */
  readonly dead: boolean
}

/** A line that has not started yet. */
const FRESH_LINE: FenceLine = { indent: 0, markers: 0, trailing: false, dead: false }

/**
 * Advance a line's closing-fence state by one character.
 * @param line - the line's current state.
 * @param char - the next character of the line.
 * @param markerChar - the opening fence's marker character (` or ~).
 * @returns the advanced state.
 */
function feedFenceLine(line: FenceLine, char: string, markerChar: string): FenceLine {
  if (line.dead) return line
  if (line.markers === 0) {
    if (char === ' ') return line.indent === 3 ? { ...line, dead: true } : { ...line, indent: line.indent + 1 }
    if (char !== markerChar) return { ...line, dead: true }
    return { ...line, markers: 1 }
  }
  if (char === markerChar) return line.trailing ? { ...line, dead: true } : { ...line, markers: line.markers + 1 }
  if (char === ' ' || char === '\t') return { ...line, trailing: true }
  return { ...line, dead: true }
}

/** Whether this line, complete, is a closing fence for a marker of `required` characters. */
function closesFence(line: FenceLine, required: number): boolean {
  return !line.dead && line.markers >= required
}

/** One {@link feedFenceChunk} result. */
interface FenceChunkState {
  /** The line's state after the chunk. */
  readonly line: FenceLine
  /** The chunk ended with a carriage return, so a leading line feed continues that same ending. */
  readonly afterCr: boolean
  /** A line inside or at the end of the chunk closes the fence. */
  readonly closing: boolean
}

/**
 * Feed an appended chunk through the body's current line. All three CommonMark
 * line endings complete a line — a line feed, a carriage return, and the two as
 * one ending — and the pair can be split across chunks, which is what
 * `afterCr` carries.
 * @param line - the state of the body's last line before the chunk.
 * @param afterCr - whether the previous chunk ended with a carriage return.
 * @param chunk - the appended source.
 * @param marker - the opening fence's marker.
 * @returns the state after the chunk and whether any line in it closes the fence.
 */
function feedFenceChunk(line: FenceLine, afterCr: boolean, chunk: string, marker: string): FenceChunkState {
  const markerChar = marker.slice(0, 1)
  let current = line
  let closing = false
  for (const char of chunk) {
    if (char === '\r' || char === '\n') {
      // A carriage return followed by a line feed is one ending, already completed.
      if (char === '\n' && afterCr) {
        afterCr = false
        continue
      }
      // The line is complete: a completed closing line ends the fence.
      if (closesFence(current, marker.length)) closing = true
      current = FRESH_LINE
      afterCr = char === '\r'
      continue
    }
    afterCr = false
    current = feedFenceLine(current, char, markerChar)
  }
  // A closing line that runs to the end of the appended text closes the fence too.
  return { line: current, afterCr, closing: closing || closesFence(current, marker.length) }
}

/**
 * The start of the last line of a fence body, for any of the three line endings.
 * @param body - the fence's body source.
 * @returns the offset just past the body's last line ending.
 */
function lastLineStart(body: string): number {
  return Math.max(body.lastIndexOf('\n'), body.lastIndexOf('\r')) + 1
}

/** An open fence occupying the tail's last block. */
interface OpenFence {
  /** The parsed block, replaced on every append with one carrying the extended value. */
  readonly node: Code
  /** That block's render key. */
  readonly key: number
  /** The body source accumulated so far, exactly as it appears after the opening line. */
  readonly body: string
  /** The opening fence's marker, whose character and length decide what closes it. */
  readonly marker: string
  /** The state of the body's current last line. */
  readonly line: FenceLine
  /** The body ends with a carriage return, so the next line feed belongs to that ending. */
  readonly afterCr: boolean
}

/**
 * Recognise the tail's last block as a code fence that runs unclosed to the end
 * of the parsed source.
 * @param slice - the source text that was parsed for this tail.
 * @param block - the tail's last positioned block.
 * @returns the open fence's block, key, body source, marker, and last-line
 * state, or null when the block is not an unclosed fence (including a fence
 * already closed before the end).
 */
function openFence(slice: string, block: PositionedBlock): OpenFence | null {
  const { node } = block
  // Only a code node can be a fence, and only one whose position reaches the end
  // of the parsed source is still open. Indented code has no fence line.
  if (node.type !== 'code' || node.position === undefined || node.position.end.offset !== slice.length) return null
  const start = node.position.start.offset
  /* v8 ignore next 2 -- a grammar that reports an end offset reports the start
     offset too; mdast keeps the two independently optional. */
  if (start === undefined) return null
  const lineEnd = slice.indexOf('\n', start)
  if (lineEnd === -1) return null
  const opening = OPENING_FENCE.exec(slice.slice(start, lineEnd))
  if (opening === null) return null
  // An indented opening fence strips up to its own indent from every body line,
  // which an append-only value cannot reproduce; such a fence keeps the parsed
  // path instead. The node's start offset sits on the first marker character, so
  // any gap back to its line start is that indent.
  const lineStart = Math.max(slice.lastIndexOf('\n', start - 1), slice.lastIndexOf('\r', start - 1)) + 1
  if (start !== lineStart) return null
  const marker = opening[0]
  const body = slice.slice(lineEnd + 1)
  let line = FRESH_LINE
  for (const char of body.slice(lastLineStart(body))) line = feedFenceLine(line, char, marker.slice(0, 1))
  // The fence was closed: its last line is a closing fence, so the grammar would
  // have ended the block before the end of the source.
  if (closesFence(line, marker.length)) return null
  return { node, key: block.key, body, marker, line, afterCr: body.endsWith('\r') }
}

/** A top-level mdast block plus a render key that is stable across chunks. */
export interface PositionedBlock {
  /**
   * The parsed block. Positions inside it are relative to its parse slice, and
   * an open fence extended by appended text carries none: its span no longer
   * describes the block.
   */
  readonly node: RootContent
  /**
   * The block's start offset in the full source text. Stable from the frame
   * a block first appears through freezing, so React reconciles rather than
   * remounts when a block crosses the freeze boundary.
   */
  readonly key: number
}

/** One {@link IncrementalMarkdownParser.update} result. */
export interface IncrementalBlocks {
  /** Blocks that can no longer change; grows monotonically per generation. */
  readonly frozen: readonly PositionedBlock[]
  /** The re-parsed unstable tail (at most {@link UNSTABLE_TAIL_BLOCKS} blocks plus growth). */
  readonly tail: readonly PositionedBlock[]
  /** Bumped whenever non-append input discards the frozen prefix; callers drop caches keyed on it. */
  readonly generation: number
}

/**
 * A block's render key: its absolute source start offset. A position-less
 * node (a grammar is free to omit positions) falls back to a negative
 * list-index key — unique within one update's tail, which is the only place
 * the fallback can occur: freezing requires the cut block's position, so a
 * position-less parse keeps every block in the tail (real grammars always
 * stamp positions and never take this path).
 */
function blockKey(node: RootContent, base: number, index: number): number {
  const offset = node.position?.start.offset
  return offset === undefined ? -(index + 1) : base + offset
}

/**
 * Append-only incremental parser over a caller-supplied grammar. One instance
 * accumulates one streaming document; non-append input resets it.
 */
export class IncrementalMarkdownParser {
  private prevText = ''
  private tailStart = 0
  private frozen: PositionedBlock[] = []
  private generation = 0
  private cached: IncrementalBlocks | null = null
  private open: OpenFence | null = null

  /** @param parse - Grammar shared with whatever renders the blocks, so boundaries agree. */
  constructor(private readonly parse: (text: string) => Root) {}

  /**
   * Fold the current accumulated text and return the frozen/tail split.
   * Idempotent for identical input (the previous result is returned as-is),
   * so callers may invoke it from render paths that re-execute.
   * @param text - The full accumulated markdown source.
   * @returns Frozen and tail blocks with stream-stable render keys.
   */
  update(text: string): IncrementalBlocks {
    if (this.cached !== null && text === this.prevText) return this.cached
    // Deliberate O(prefix) memcmp per update: sound divergence detection has
    // to verify the whole retained prefix, and startsWith compares bytes two
    // orders of magnitude faster than parsing them — the cost this class
    // exists to remove. Passing append/reset deltas instead would push
    // append bookkeeping across the session-projection update boundary for a check
    // that stays sub-millisecond at realistic reply sizes.
    if (!text.startsWith(this.prevText)) {
      this.prevText = ''
      this.tailStart = 0
      this.frozen = []
      this.open = null
      this.generation += 1
    }
    const appended = text.slice(this.prevText.length)
    this.prevText = text
    const extended = this.extendOpenFence(appended)
    if (extended !== null) return extended
    const base = this.tailStart
    const blocks = this.parse(text.slice(base)).children
    let firstUnstable = Math.max(0, blocks.length - UNSTABLE_TAIL_BLOCKS)
    if (firstUnstable > 0) {
      const cutEnd = blocks[firstUnstable - 1]?.position?.end.offset
      if (cutEnd === undefined) {
        // A grammar that omits positions leaves nothing to cut at; keep the
        // whole parse in the tail rather than guessing a boundary.
        firstUnstable = 0
      } else {
        for (const node of blocks.slice(0, firstUnstable)) {
          this.frozen.push({ node, key: blockKey(node, base, this.frozen.length) })
        }
        this.tailStart = base + cutEnd
      }
    }
    const tail = blocks.slice(firstUnstable).map((node, index) => ({
      node,
      key: blockKey(node, base, index),
    }))
    const last = tail[tail.length - 1]
    // Remember a trailing open fence so the next append can extend it in place.
    // A grammar that omits positions yields blocks whose end offset is absent, so
    // openFence() declines them and the tail keeps re-parsing.
    this.open = last === undefined ? null : openFence(text.slice(base), last)
    this.cached = { frozen: [...this.frozen], tail, generation: this.generation }
    return this.cached
  }

  /**
   * Extend the tail's open fence with an appended chunk instead of re-parsing
   * the tail. A fence body is literal text, so a chunk that cannot contain a
   * closing fence line cannot change any block boundary.
   * @param appended - The source appended since the previous update.
   * @returns the updated blocks, or null when the caller must parse the tail.
   */
  private extendOpenFence(appended: string): IncrementalBlocks | null {
    const open = this.open
    const cached = this.cached
    if (open === null || cached === null || appended === '') return null
    const next = feedFenceChunk(open.line, open.afterCr, appended, open.marker)
    // The appended text could close the fence, so the tail has to be parsed again.
    if (next.closing) return null
    const body = open.body + appended
    // The appended text invalidates the parsed node's `position`, which spans the
    // source it was parsed from. Rendered tail blocks carry `key` as their stable
    // identity, and the next ordinary parse stamps fresh positions, so the
    // extended node drops the stale one instead of reporting a span it no longer
    // covers.
    const node: Code = { ...open.node, value: fenceValue(body), position: undefined }
    this.open = { ...open, node, body, line: next.line, afterCr: next.afterCr }
    const tail = cached.tail.map(block => (block.key === open.key ? { node, key: open.key } : block))
    this.cached = { frozen: cached.frozen, tail, generation: this.generation }
    return this.cached
  }
}
