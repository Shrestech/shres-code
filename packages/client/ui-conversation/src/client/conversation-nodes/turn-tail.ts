import type { Context } from '@shres-code/cordis'
import type {
  ConversationMatch, ConversationNodeContext, ConversationNodeDefinition,
} from '@shres-code/shres-code-client-runtime/client'
import { isAppendSurfaceEvent } from '@shres-code/shres-code-client-runtime/client'
import type {} from '@shres-code/shres-code-llm-retry/types'
import type {
  AssistantChatData, FinalAssistantChatData, TurnTailChatData,
} from '../contract/chat-nodes.ts'
import { deriveTurnMetrics } from '../chat/turn-metrics.ts'
import { CHAT_SYNTHETIC_SEQ_OFFSETS, chatNode, turnLocation } from './common.ts'

declare module '@shres-code/shres-code-client-ui-conversation/client' {
  interface ChatNodeDataMap {
    /** Completed-turn actions and extension tail. */
    'turn-tail': TurnTailChatData
  }
}

declare module '@shres-code/shres-code-client-runtime/client' {
  interface ConversationTurnDataMap {
    /** Closing Assistant and footer facts derived for this completed Turn. */
    'turn-tail': TurnTailChatData
  }
}

interface TurnTailState {
  readonly turn: number
  readonly end?: ConversationMatch
  /** Latest transcript-bearing event of this Turn, folded so it survives evidence release. */
  readonly transcript?: number
}

type TailEvent = Parameters<ConversationNodeDefinition['match']>[0]

/** Seq of an event that must follow the closing Assistant before branching is offered. */
function transcriptSeq(event: TailEvent): number | undefined {
  if (event.type === 'tool/call') return event.seq
  if (event.type === 'tool/result' && isAppendSurfaceEvent(event)) return event.seq
  if (event.type === 'llm/retry') return event.seq
  if (event.type === 'turn/end' && event.data.reason.kind === 'error') return event.seq
  return undefined
}

function hasTextBlocks(blocks: readonly { readonly kind: string; readonly text?: string }[]): boolean {
  return blocks.some(block => block.kind === 'text' && (block.text ?? '').trim() !== '')
}

/**
 * Last visible event of the Turn, read from the Assistant Step data each Step
 * publishes. Chunk Events are never part of this Context, so a settled Turn
 * retains no per-chunk evidence.
 */
function closingAnchor(context: ConversationNodeContext<TurnTailState>): number {
  const end = turnEnd(context)
  let anchor = end?.event.seq
    ?? context.start?.event.seq
    ?? context.matches[0]?.event.seq
    ?? 0
  for (const step of turnLocation(context)?.steps ?? []) {
    const data = step.data.get('assistant-step')
    if (data === undefined) continue
    if (data.status === 'settled') {
      if (data.finalNode !== undefined && hasTextBlocks(data.blocks)) {
        anchor = data.finalNode.seq + CHAT_SYNTHETIC_SEQ_OFFSETS.finalizedFollowup
      }
      continue
    }
    if (data.status === 'interrupted' && step.end !== undefined && hasTextBlocks(data.blocks)) {
      anchor = step.end.seq + CHAT_SYNTHETIC_SEQ_OFFSETS.interruptedFollowup
    }
  }
  return anchor
}

function hasText(data: AssistantChatData): data is FinalAssistantChatData {
  return data.finalNode !== undefined && hasTextBlocks(data.blocks)
}

/** State is authoritative once the Context has started, so no Match scan runs on live rebuilds. */
function turnEnd(context: ConversationNodeContext<TurnTailState>): ConversationMatch | undefined {
  return context.state === undefined
    ? context.matches.find(match => match.event.type === 'turn/end')
    : context.state.end
}

/**
 * Latest transcript-bearing event of the Turn. A Context created by an update
 * before its `turn/start` was loaded has no State, so it reads the same fact
 * from the Matches still loaded, keeping the published value independent of how
 * much of the Turn the window holds.
 */
function latestTranscript(context: ConversationNodeContext<TurnTailState>): number | undefined {
  if (context.state !== undefined) return context.state.transcript
  let latest: number | undefined
  for (const match of context.matches) {
    const seq = transcriptSeq(match.event)
    if (seq !== undefined && (latest === undefined || seq > latest)) latest = seq
  }
  return latest
}

function tailData(context: ConversationNodeContext<TurnTailState>): TurnTailChatData | null {
  const end = turnEnd(context)
  if (end?.event.type !== 'turn/end') return null
  const turn = turnLocation(context)
  if (turn === undefined) return null
  const assistants = turn.steps
    .map(step => step.data.get('assistant-step'))
    .filter((candidate): candidate is Readonly<AssistantChatData> => candidate !== undefined)
  const finalized = assistants
    .filter((candidate): candidate is Readonly<FinalAssistantChatData> => candidate.finalNode !== undefined)
    .sort((left, right) => left.finalNode.seq - right.finalNode.seq)
  const closing = finalized.findLast(hasText) ?? null
  let latestTranscriptSeq = finalized.at(-1)?.finalNode.seq
  const tracked = latestTranscript(context)
  if (tracked !== undefined && (latestTranscriptSeq === undefined || tracked > latestTranscriptSeq)) {
    latestTranscriptSeq = tracked
  }
  const metrics = deriveTurnMetrics(finalized.map(candidate => candidate.finalNode)).get(end.event.data.turn)
  return {
    turn: end.event.data.turn,
    seq: end.event.seq,
    time: end.event.time,
    closing,
    branchUnavailable: closing === null || latestTranscriptSeq !== closing.finalNode.seq,
    ...metrics?.ttftMs === undefined ? {} : { ttftMs: metrics.ttftMs },
    ...metrics?.tokensPerSecond === undefined ? {} : { tokensPerSecond: metrics.tokensPerSecond },
  }
}

/** Completed-turn footer Definition independent of any Assistant row. */
export const turnTailDefinition: ConversationNodeDefinition<TurnTailState> = {
  kind: 'turn-tail',
  target: 'chat',
  locationUpdates: 'project',
  match: (event) => {
    if (event.type === 'turn/start') return { id: String(event.data.turn), role: 'start' }
    if (event.type === 'turn/end') return { id: String(event.data.turn), role: 'update' }
    if (event.type === 'tool/call' || event.type === 'tool/result') {
      return { id: String(event.data.turn), role: 'update' }
    }
    if (event.type === 'llm/retry') return { id: String(event.data.turn), role: 'update' }
    return null
  },
  start: (_context, match) => {
    if (match.event.type !== 'turn/start') throw new Error('turn-tail start requires turn/start')
    return { turn: match.event.data.turn }
  },
  update: (context, match) => {
    const transcript = transcriptSeq(match.event)
    const state = transcript !== undefined
      && (context.state.transcript === undefined || transcript > context.state.transcript)
      ? { ...context.state, transcript }
      : context.state
    return match.event.type === 'turn/end' ? { ...state, end: match } : state
  },
  settles: match => match.event.type === 'turn/end',
  publication: match => match.event.type === 'turn/end' ? 'immediate' : 'none',
  buildLocationData: (context, scope) => {
    if (scope !== 'turn') return null
    const value = tailData(context)
    return value === null ? null : {
      kind: 'turn',
      turn: value.turn,
      key: 'turn-tail',
      value,
    }
  },
  buildViewNode: (context) => {
    const turn = turnLocation(context)
    const data = turn?.data.get('turn-tail')
    return data === undefined ? null : chatNode(context, 'turn-tail', closingAnchor(context), data)
  },
}

/**
 * Register completed-Turn footer data and its Chat node contribution.
 * @param ctx - owning UI Conversation context.
 */
export function registerTurnTailConversationNode(ctx: Context): void {
  ctx.conversationEvents.register(turnTailDefinition)
}
