// AssistantMarkdown: renders assistant blocks in order — markdown text body,
// reasoning as the figma Think summary row (expand = indented gray text),
// hosted-tool summaries and other-block JSON fallback. Local tool-call heads are NOT rendered here: the chat
// view groups them into tool rows through its keyed toolview slot (figma
// step-summary flow). Shared by finalized nodes and the streaming partial;
// the turn-level loading dots live in the chat view's tail, not here.
// Finalized content (text) nodes append IconActions once their turn ends
// (`time` is omitted for mid-turn narration and while the turn still runs);
// their branch action is enabled only when the node is also the completed
// turn's transcript tail. Think / tool-head-only nodes stay chrome-free.

import { memo, useCallback, useMemo } from 'react'
import type { ReactNode } from 'react'
import type { AssistantBlock } from '@shres-code/shres-code-client-runtime/client'
import { JsonBlock, MarkdownText } from '@shres-code/shres-code-client-ui-primitives'
import type { MarkdownFileMentions } from '@shres-code/shres-code-client-ui-primitives'
import { ImageGallery, type ImageLoader } from '@shres-code/shres-code-client-ui-attachment'
import type { PropsStore } from '@shres-code/shres-code-client-ui-slots'
import type { ChatRowViewingStore, ChatViewSlotProps } from '../contract/slots.ts'
import { chatRowViewingKey } from '../stores.ts'
import { messageImageLabels } from '../image-labels.ts'
import { ReasoningRow } from './ReasoningRow.tsx'
import css from './AssistantMarkdown.module.css'

export interface AssistantMarkdownProps {
  /** Stable Chat node key used to address each reasoning block's disclosure. */
  nodeKey: string
  blocks: readonly AssistantBlock[]
  streaming: boolean
  /** Frozen partial of an aborted turn: rendered with a stopped marker. */
  interrupted?: boolean | undefined
  /** Session-authorized durable image loader. */
  loadImage?: ImageLoader
  /** Resolved prose file mentions for this Assistant's closing turn. */
  mentions?: MarkdownFileMentions | undefined
  /** The owning view's locale seat, passed down as a plain prop. */
  t: ChatViewSlotProps['t']
  /** Session-scoped row viewing snapshot and write actions. */
  useStore: PropsStore<ChatRowViewingStore>['useStore']
  actions: PropsStore<ChatRowViewingStore>['actions']
}

/** Provider extensions retain their reported names instead of acquiring known-tool semantics. */
function hostedLabel(block: Extract<AssistantBlock, { kind: 'server-tool-call' }>['block'], t: ChatViewSlotProps['t']): string {
  const category = block.kind === 'x_search' ? t('hosted.x') : block.kind === 'web_search' ? t('hosted.web') : block.kind
  if (block.name === undefined || block.name === block.kind) return category
  if (block.kind !== 'x_search') return category + ' · ' + block.name
  let operation: string
  switch (block.name) {
    case 'x_keyword_search': operation = t('hosted.keyword'); break
    case 'x_semantic_search': operation = t('hosted.semantic'); break
    case 'x_user_search': operation = t('hosted.users'); break
    case 'x_thread_fetch': operation = t('hosted.thread'); break
    default: operation = block.name
  }
  return category + ' · ' + operation
}

/**
 * One reasoning disclosure. It subscribes to its own expansion flag, so opening
 * or closing any Think row re-renders that row alone instead of every mounted
 * assistant body.
 */
const ReasoningEntry = memo(function ReasoningEntry({
  rowKey, text, running, t, useStore, actions,
}: {
  /** Chat-row viewing key addressing this block's disclosure state. */
  rowKey: string
  text: string
  /** This block is the streaming tail. */
  running: boolean
  t: ChatViewSlotProps['t']
  useStore: PropsStore<ChatRowViewingStore>['useStore']
  actions: PropsStore<ChatRowViewingStore>['actions']
}) {
  const expanded = useStore(state => state.expanded[rowKey] === true)
  const onToggle = useCallback(() => {
    actions.setExpanded(rowKey, !expanded)
  }, [actions, expanded, rowKey])
  return <ReasoningRow text={text} running={running} t={t} expanded={expanded} onToggle={onToggle} />
})

/** Assistant prose, reasoning, provider-hosted calls, and extension blocks in transcript order. */
export const AssistantMarkdown = memo(function AssistantMarkdown({
  nodeKey, blocks, streaming, interrupted, loadImage, mentions, t, useStore, actions,
}: AssistantMarkdownProps) {
  const imageLoader = loadImage ?? (() => Promise.reject(new Error(t('image.serviceUnavailable'))))
  // Stable per locale revision (t identity changes on switch): a fresh object
  // per render would rebuild MarkdownText's component table every chunk.
  const codeLabels = useMemo(() => ({ copyLabel: t('copy'), copiedLabel: t('copied') }), [t])
  const last = blocks.length - 1
  // Tool-call heads render as tool rows in the chat view's grouping pass, so
  // a node that is only those heads (or empty) would paint an empty root
  // between tool groups — skip the shell unless something visible remains.
  const hasVisible = streaming
    || interrupted === true
    || blocks.some(block => block.kind !== 'tool-call')
  if (!hasVisible) return null
  const rendered: ReactNode[] = []
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    if (block === undefined) continue
    switch (block.kind) {
      case 'text':
        rendered.push(
          <MarkdownText
            key={i}
            text={block.text}
            streaming={streaming}
            codeLabels={codeLabels}
            fileMentions={mentions}
          />,
        )
        break
      case 'reasoning':
        rendered.push(
          <ReasoningEntry
            key={i}
            rowKey={chatRowViewingKey(nodeKey, `reasoning:${i}`)}
            text={block.text}
            running={streaming && i === last}
            t={t}
            useStore={useStore}
            actions={actions}
          />,
        )
        break
      case 'image': {
        // Consecutive image blocks share one gallery so several images tile
        // into rows instead of each opening a one-image group of its own.
        // Keyed by the group's FIRST block index: a streaming append that
        // extends the group then only grows `images` instead of remounting
        // the gallery under a shifted key.
        const start = i
        const group = [block]
        while (i + 1 < blocks.length) {
          const next = blocks[i + 1]
          if (next === undefined || next.kind !== 'image') break
          group.push(next)
          i += 1
        }
        rendered.push(<ImageGallery key={start} images={group} load={imageLoader} align="start" labels={messageImageLabels(t)} />)
        break
      }
      case 'server-tool-call':
        rendered.push(
          <div className={css.hostedTool} key={i}>
            <span>{hostedLabel(block.block, t)}</span>
            {block.block.status === 'failed' && <span>{t('hosted.failed')}</span>}
          </div>,
        )
        break
      // Grouped into tool rows by ChatView; hasVisible above skips an empty shell.
      case 'tool-call':
        break
      default:
        rendered.push(
          <JsonBlock
            key={i}
            label={t('message.unknownBlock')}
            payload={block.block}
            truncatedLabel={total => t('json.truncated', { total })}
          />,
        )
    }
  }
  return (
    <div className={css.root} data-streaming={streaming || undefined}>
      <div className={css.body}>
        {rendered}
        {interrupted && <span className={css.stopped}>{t('message.stopped')}</span>}
      </div>
    </div>
  )
})
