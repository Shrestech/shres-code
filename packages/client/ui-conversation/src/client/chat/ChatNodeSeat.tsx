import { memo, useMemo } from 'react'
import { JsonBlock } from '@shres-code/shres-code-client-ui-primitives'
import type { ToolCallBlock } from '@shres-code/shres-code-client-runtime/client'
import type { ChatNodeOwnerProps, ChatViewSlotProps } from '../contract/slots.ts'
import type { ChatNode } from '../contract/chat-nodes.ts'
import css from './ChatView.module.css'

interface ChatNodeSeatProps extends ChatNodeOwnerProps {
  readonly nodeKey: string
  readonly useSession: ChatViewSlotProps['useSession']
  readonly useStore: ChatViewSlotProps['useStore']
  readonly renderSlot: ChatViewSlotProps['renderSlot']
  readonly t: ChatViewSlotProps['t']
}

type RoutedChatNodeOwner = {
  [Kind in ChatNode['kind']]: ChatNodeOwnerProps & { readonly node: ChatNode<Kind> }
}[ChatNode['kind']]

/**
 * Every call id one Tool node's rows carry, root first and nested subcalls
 * included, so this seat can tell whether the selected call is one of its own.
 * @param node - the seated Chat Node.
 * @returns the call ids the node renders.
 */
function callIdsOf(node: ChatNode | undefined): ReadonlySet<string> {
  const ids = new Set<string>()
  if (node?.kind !== 'tool-call') return ids
  const pending: ToolCallBlock[] = [node.data.root]
  for (let block = pending.pop(); block !== undefined; block = pending.pop()) {
    ids.add(block.callId)
    pending.push(...block.subCalls)
  }
  return ids
}

/** Subscribe and dispatch one stable Context key without observing sibling Nodes. */
export const ChatNodeSeat = memo(function ChatNodeSeat({
  nodeKey, cwd, openFile, inspectCall, forkAt,
  loadImage, fileMentions, useSession, useStore, renderSlot, t,
}: ChatNodeSeatProps) {
  const node = useSession(snapshot => snapshot.chat.nodes.get(nodeKey))
  const routedNode = node as ChatNode | undefined
  const callIds = useMemo(() => callIdsOf(routedNode), [routedNode])
  // The seat reads the selection itself instead of receiving it, so a selection
  // change re-renders the seat that loses the id and the seat that gains it —
  // not every mounted row.
  const selectedCallId = useStore((state) => {
    const target = state.selection
    if (target === null || !('callId' in target)) return undefined
    return callIds.has(target.callId) ? target.callId : undefined
  })
  const owner = useMemo<ChatNodeOwnerProps | null>(() => node === undefined
    ? null
    : {
      selectedCallId,
      cwd,
      openFile,
      inspectCall,
      forkAt,
      loadImage,
      fileMentions,
    }, [node, selectedCallId, cwd, openFile, inspectCall, forkAt, loadImage, fileMentions])
  if (routedNode === undefined || owner === null) return null
  // Runtime dispatch owns the correlation: every Node's discriminant is the
  // keyed-slot entry passed alongside that same Node. TypeScript does not
  // distribute an object containing a union into a union of objects itself.
  const routedOwner = { ...owner, node: routedNode } as RoutedChatNodeOwner
  return (
    <div
      className={css.flowItem}
      data-chat-anchor-key={routedNode.key}
      data-chat-flow-key={routedNode.key}
      data-chat-flow-kind={routedNode.kind}
    >
      {renderSlot('conversation.chat.node', routedOwner, {
        entryKey: routedNode.kind,
        hookContext: nodeKey,
        fallback: (
          <JsonBlock
            label={t('message.unknownSurface', { type: routedNode.kind })}
            payload={routedNode.data}
            truncatedLabel={total => t('json.truncated', { total })}
          />
        ),
      })}
    </div>
  )
})
