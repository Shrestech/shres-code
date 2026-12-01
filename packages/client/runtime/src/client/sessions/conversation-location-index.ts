import type { SessionEvent } from '@shres-code/shres-code-session/types'
import type {
  ConversationEventInput, ConversationLocation, ConversationLocationData,
  ConversationLocationDataStore, ConversationStepDataMap, ConversationTimelineSnapshot,
  ConversationTurnDataMap, StepLocation, StepTurnLocation, TurnLocation,
} from '../contract/conversation.ts'

interface OwnedLocationData {
  readonly owner: string
  readonly value: unknown
}

/** One Context's previous and next Location-data publication. */
export interface ConversationLocationDataChange {
  readonly owner: string
  readonly previous: ConversationLocationData | null
  readonly next: ConversationLocationData | null
}

class MutableLocationDataStore {
  private entries = new Map<string, OwnedLocationData>()

  get(key: string): unknown {
    return this.entries.get(key)?.value
  }

  remove(owner: string, key: string): boolean {
    const current = this.entries.get(key)
    if (current?.owner !== owner) return false
    this.entries.delete(key)
    return true
  }

  set(owner: string, key: string, value: unknown): boolean {
    const current = this.entries.get(key)
    if (current !== undefined && current.owner !== owner) {
      throw new Error(`conversation Location data "${key}" is already owned by ${current.owner}`)
    }
    if (current?.value === value) return false
    this.entries.set(key, { owner, value })
    return true
  }

  replace(entries: ReadonlyMap<string, OwnedLocationData>): boolean {
    let changed = this.entries.size !== entries.size
    if (!changed) {
      for (const [key, value] of entries) {
        const current = this.entries.get(key)
        if (current?.owner !== value.owner || current.value !== value.value) {
          changed = true
          break
        }
      }
    }
    if (changed) this.entries = new Map(entries)
    return changed
  }
}

interface Coordinates {
  readonly turn?: number
  readonly step?: number
  readonly session?: true
}

interface StepDraft {
  readonly turn: number
  readonly step: number
  firstSeq: number
  start?: SessionEvent<'step/start'>
  end?: SessionEvent<'step/end'>
}

interface TurnDraft {
  readonly turn: number
  firstSeq: number
  start?: SessionEvent<'turn/start'>
  end?: SessionEvent<'turn/end'>
  readonly steps: Map<number, StepDraft>
}

/** Identity and current Location of one Turn/Step cell shared by every event in it. */
export interface ConversationLocationCell {
  /** Stable cell identity; every event with the same Turn/Step coordinates reports this key. */
  readonly key: string
  /** Location currently resolved for the cell. */
  readonly location: ConversationLocation
}

class MutableLocationCell implements ConversationLocationCell {
  location: ConversationLocation

  constructor(
    readonly key: string,
    readonly coordinates: Coordinates,
    location: ConversationLocation,
  ) {
    this.location = location
  }
}

const SESSION_CELL_KEY = 'session'
const SESSION_CELL: ConversationLocationCell = new MutableLocationCell(
  SESSION_CELL_KEY,
  {},
  { kind: 'session' },
)
const SESSION_LOCATION = SESSION_CELL.location
const UNRESOLVED_LOCATION = { kind: 'unresolved' } as const

function turnCellKey(turn: number): string {
  return `turn:${turn}`
}

function stepCellKey(turn: number, step: number): string {
  return `step:${turn}:${step}`
}

function payloadCoordinates(event: SessionEvent): Coordinates {
  const data = event.data as unknown as { turn?: unknown; step?: unknown }
  if (data.turn === null) return { session: true }
  const turn = Number.isSafeInteger(data.turn) && (data.turn as number) >= 0
    ? data.turn as number
    : undefined
  const step = Number.isSafeInteger(data.step) && (data.step as number) >= 0
    ? data.step as number
    : undefined
  return { ...turn === undefined ? {} : { turn }, ...step === undefined ? {} : { step } }
}

function sameReferences<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function sameStep(left: StepLocation | undefined, right: StepLocation): boolean {
  return left !== undefined
    && left.start === right.start && left.end === right.end && left.status === right.status
    && left.data === right.data
}

function sameTurn(left: TurnLocation | undefined, right: TurnLocation): boolean {
  return left !== undefined
    && left.start === right.start && left.end === right.end && left.status === right.status
    && left.data === right.data && sameReferences(left.steps, right.steps)
}

function sameTurnLifecycle(left: StepTurnLocation, right: StepTurnLocation): boolean {
  return left.start === right.start && left.end === right.end && left.status === right.status
}

/**
 * A Turn cell changes with its complete TurnLocation. A Step cell changes with
 * its own StepLocation or the owning Turn's lifecycle: Step cells of one Turn
 * share that Turn's lifecycle facts, while sibling Step membership is observed
 * from the Turn cell so a new sibling Step leaves other Steps' cells untouched.
 */
function sameLocationCell(left: ConversationLocation, right: ConversationLocation): boolean {
  if (left.kind === 'session' || left.kind === 'unresolved'
    || right.kind === 'session' || right.kind === 'unresolved') {
    return left.kind === right.kind
  }
  if (left.kind === 'turn' || right.kind === 'turn') {
    return left.kind === 'turn' && right.kind === 'turn' && sameTurn(left.turn, right.turn)
  }
  return left.step === right.step && sameTurnLifecycle(left.turn, right.turn)
}

/** Session-owned Turn/Step timeline and event-to-Location index. */
export class ConversationLocationIndex {
  private coordinates = new Map<number, Coordinates>()
  private cells = new Map<string, MutableLocationCell>()
  private cellsByTurn = new Map<number, Set<string>>()
  private stepsByTurn = new Map<number, Map<number, StepLocation>>()
  private timeline: ConversationTimelineSnapshot = { turnOrder: [], turns: new Map() }
  private readonly turnDataStores = new Map<number, MutableLocationDataStore>()
  private readonly stepDataStores = new Map<string, MutableLocationDataStore>()
  private currentTurn: number | undefined
  private currentStep: number | undefined

  /**
   * Return the current reference-stable timeline.
   * @returns current timeline snapshot.
   */
  snapshot(): ConversationTimelineSnapshot {
    return this.timeline
  }

  /**
   * Replace all Definition-owned Location values while preserving reader identities.
   * @param entries - complete current set of Definition-owned Location values.
   * @returns whether any published Location data changed.
   */
  replaceData(entries: readonly { readonly owner: string; readonly data: ConversationLocationData }[]): boolean {
    const turns = new Map<number, Map<string, OwnedLocationData>>()
    const steps = new Map<string, Map<string, OwnedLocationData>>()
    for (const { owner, data } of entries) {
      const values = data.kind === 'turn'
        ? turns.get(data.turn) ?? new Map<string, OwnedLocationData>()
        : steps.get(stepDataKey(data.turn, requireStep(data))) ?? new Map<string, OwnedLocationData>()
      const current = values.get(data.key)
      if (current !== undefined && current.owner !== owner) {
        throw new Error(`conversation Location data "${data.key}" is already owned by ${current.owner}`)
      }
      values.set(data.key, { owner, value: data.value })
      if (data.kind === 'turn') turns.set(data.turn, values)
      else steps.set(stepDataKey(data.turn, requireStep(data)), values)
    }
    let changed = false
    for (const turn of new Set([...this.turnDataStores.keys(), ...turns.keys()])) {
      changed = this.mutableTurnData(turn).replace(turns.get(turn) ?? new Map()) || changed
    }
    for (const step of new Set([...this.stepDataStores.keys(), ...steps.keys()])) {
      changed = this.mutableStepData(step).replace(steps.get(step) ?? new Map()) || changed
    }
    return changed
  }

  /**
   * Apply changed Context publications without rebuilding Turn/Step membership.
   * @param changes - incremental removals and replacements from published Contexts.
   * @returns whether any published Location data changed.
   */
  applyData(changes: readonly ConversationLocationDataChange[]): boolean {
    let changed = false
    for (const change of changes) {
      const previous = change.previous
      if (previous === null) continue
      changed = this.storeFor(previous).remove(change.owner, previous.key) || changed
    }
    for (const change of changes) {
      const next = change.next
      if (next === null) continue
      changed = this.storeFor(next).set(change.owner, next.key, next.value) || changed
    }
    return changed
  }

  /**
   * Resolve the Location cell of one event.
   * @param event - event already ingested into this index.
   * @returns the cell shared with every event in the same Turn/Step, falling back to the session cell.
   */
  cellOf(event: SessionEvent): ConversationLocationCell {
    return this.cells.get(this.cellKey(this.coordinates.get(event.seq))) ?? SESSION_CELL
  }

  /**
   * Recompute timeline facts for a complete window after an older page merges.
   * @param entries - complete current window in ascending seq order.
   * @returns cells whose resolved Location changed.
   */
  rebuild(entries: readonly ConversationEventInput[]): readonly ConversationLocationCell[] {
    return this.recompute(entries)
  }

  /**
   * Recompute timeline facts for a replacement window from a cleared index.
   * @param entries - complete replacement window in ascending seq order.
   */
  reset(entries: readonly ConversationEventInput[]): void {
    this.cells.clear()
    this.cellsByTurn.clear()
    this.stepsByTurn.clear()
    this.coordinates.clear()
    this.timeline = { turnOrder: [], turns: new Map() }
    this.recompute(entries)
  }

  private recompute(entries: readonly ConversationEventInput[]): readonly ConversationLocationCell[] {
    const turns = new Map<number, TurnDraft>()
    const coordinates = new Map<number, Coordinates>()
    let currentTurn: number | undefined
    let currentStep: number | undefined

    const turnDraft = (turn: number, seq: number): TurnDraft => {
      let draft = turns.get(turn)
      if (draft === undefined) {
        draft = { turn, firstSeq: seq, steps: new Map() }
        turns.set(turn, draft)
      } else {
        draft.firstSeq = Math.min(draft.firstSeq, seq)
      }
      return draft
    }
    const stepDraft = (turn: number, step: number, seq: number): StepDraft => {
      const owner = turnDraft(turn, seq)
      let draft = owner.steps.get(step)
      if (draft === undefined) {
        draft = { turn, step, firstSeq: seq }
        owner.steps.set(step, draft)
      } else {
        draft.firstSeq = Math.min(draft.firstSeq, seq)
      }
      return draft
    }

    for (const { event } of entries) {
      const explicit = payloadCoordinates(event)
      if (event.type === 'turn/start') {
        currentTurn = event.data.turn
        currentStep = undefined
      }
      if (event.type === 'step/start') {
        currentTurn = event.data.turn
        currentStep = event.data.step
      }
      if (explicit.session !== true && explicit.turn !== undefined) {
        if (currentTurn !== explicit.turn) currentStep = undefined
        currentTurn = explicit.turn
        if (explicit.step !== undefined) currentStep = explicit.step
      }
      const turn = explicit.session === true ? undefined : explicit.turn ?? currentTurn
      const step = explicit.session === true || event.type === 'turn/start' || event.type === 'turn/end'
        ? undefined
        : explicit.step ?? (turn === currentTurn ? currentStep : undefined)
      coordinates.set(event.seq, {
        ...turn === undefined ? {} : { turn },
        ...turn === undefined || step === undefined ? {} : { step },
      })
      if (turn !== undefined) turnDraft(turn, event.seq)
      if (turn !== undefined && step !== undefined) stepDraft(turn, step, event.seq)

      if (event.type === 'turn/start') {
        turnDraft(event.data.turn, event.seq).start = event
      } else if (event.type === 'turn/end') {
        turnDraft(event.data.turn, event.seq).end = event
      } else if (event.type === 'step/start') {
        stepDraft(event.data.turn, event.data.step, event.seq).start = event
      } else if (event.type === 'step/end') {
        stepDraft(event.data.turn, event.data.step, event.seq).end = event
      }

      if (event.type === 'step/end' && currentTurn === event.data.turn && currentStep === event.data.step) {
        currentStep = undefined
      }
      if (event.type === 'turn/end' && currentTurn === event.data.turn) {
        currentTurn = undefined
        currentStep = undefined
      }
    }

    const previousTurns = this.timeline.turns
    const nextTurns = new Map<number, TurnLocation>()
    const orderedDrafts = [...turns.values()].sort((left, right) => left.firstSeq - right.firstSeq)
    for (const draft of orderedDrafts) {
      const previousTurn = previousTurns.get(draft.turn)
      const previousSteps = new Map(previousTurn?.steps.map(step => [step.step, step]) ?? [])
      const steps = [...draft.steps.values()]
        .sort((left, right) => left.firstSeq - right.firstSeq)
        .map((candidate): StepLocation => {
          const value: StepLocation = {
            turn: candidate.turn,
            step: candidate.step,
            start: candidate.start,
            end: candidate.end,
            status: candidate.end !== undefined
              ? 'closed'
              : candidate.start === undefined ? 'unknown' : 'open',
            data: this.stepData(candidate.turn, candidate.step),
          }
          const previous = previousSteps.get(candidate.step)
          return sameStep(previous, value) ? previous as StepLocation : value
        })
      const value: TurnLocation = {
        turn: draft.turn,
        start: draft.start,
        end: draft.end,
        status: draft.end !== undefined ? 'closed' : draft.start === undefined ? 'unknown' : 'open',
        steps,
        data: this.turnData(draft.turn),
      }
      nextTurns.set(draft.turn, sameTurn(previousTurn, value) ? previousTurn as TurnLocation : value)
    }

    const nextOrder = orderedDrafts.map(draft => draft.turn)
    const turnOrder = this.timeline.turnOrder.length === nextOrder.length
      && this.timeline.turnOrder.every((turn, index) => turn === nextOrder[index])
      ? this.timeline.turnOrder
      : nextOrder
    let sameMap = previousTurns.size === nextTurns.size
    if (sameMap) {
      for (const [turn, value] of nextTurns) {
        if (previousTurns.get(turn) !== value) {
          sameMap = false
          break
        }
      }
    }
    this.timeline = sameMap && turnOrder === this.timeline.turnOrder
      ? this.timeline
      : { turnOrder, turns: nextTurns }
    this.coordinates = coordinates
    this.stepsByTurn = new Map(
      [...nextTurns].map(([number, turn]) => [number, new Map(turn.steps.map(step => [step.step, step]))]),
    )
    this.currentTurn = currentTurn
    this.currentStep = currentStep

    const changed = new Set<MutableLocationCell>()
    for (const { event } of entries) {
      const cell = this.ensureCell(this.coordinates.get(event.seq) ?? {})
      const next = this.compose(cell.coordinates)
      if (sameLocationCell(cell.location, next)) continue
      cell.location = next
      changed.add(cell)
    }
    return [...changed]
  }

  /**
   * Append one Turn/Step boundary while revisiting only the cells it can change.
   * @param event - contiguous tail boundary event.
   * @returns cells whose resolved Location changed.
   */
  appendBoundary(event: SessionEvent): readonly ConversationLocationCell[] {
    if (event.type !== 'turn/start' && event.type !== 'turn/end'
      && event.type !== 'step/start' && event.type !== 'step/end') {
      throw new Error(`conversation Location boundary expected, received ${event.type}`)
    }

    const explicit = payloadCoordinates(event)
    if (event.type === 'turn/start') {
      this.currentTurn = event.data.turn
      this.currentStep = undefined
    } else if (event.type === 'step/start') {
      this.currentTurn = event.data.turn
      this.currentStep = event.data.step
    }
    if (explicit.turn !== undefined) {
      if (this.currentTurn !== explicit.turn) this.currentStep = undefined
      this.currentTurn = explicit.turn
      if (explicit.step !== undefined) this.currentStep = explicit.step
    }
    const turnNumber = explicit.turn ?? this.currentTurn
    if (turnNumber === undefined) throw new Error(`conversation boundary ${event.type} has no turn`)
    const stepNumber = event.type === 'turn/start' || event.type === 'turn/end'
      ? undefined
      : explicit.step ?? (turnNumber === this.currentTurn ? this.currentStep : undefined)
    this.coordinates.set(event.seq, {
      turn: turnNumber,
      ...stepNumber === undefined ? {} : { step: stepNumber },
    })

    const previousTurn = this.timeline.turns.get(turnNumber)
    let steps = previousTurn?.steps ?? []
    if (event.type === 'step/start' || event.type === 'step/end') {
      const number = event.data.step
      const previousStep = steps.find(candidate => candidate.step === number)
      const candidate: StepLocation = {
        turn: turnNumber,
        step: number,
        start: event.type === 'step/start' ? event : previousStep?.start,
        end: event.type === 'step/end' ? event : previousStep?.end,
        status: event.type === 'step/end' || previousStep?.end !== undefined ? 'closed' : 'open',
        data: this.stepData(turnNumber, number),
      }
      const nextStep = sameStep(previousStep, candidate) ? previousStep as StepLocation : candidate
      const index = steps.findIndex(step => step.step === number)
      steps = index < 0
        ? [...steps, nextStep]
        : steps.map((step, at) => at === index ? nextStep : step)
    }
    const candidate: TurnLocation = {
      turn: turnNumber,
      start: event.type === 'turn/start' ? event : previousTurn?.start,
      end: event.type === 'turn/end' ? event : previousTurn?.end,
      status: event.type === 'turn/end' || previousTurn?.end !== undefined
        ? 'closed'
        : event.type === 'turn/start' || previousTurn?.start !== undefined ? 'open' : 'unknown',
      steps,
      data: this.turnData(turnNumber),
    }
    const turn = sameTurn(previousTurn, candidate) ? previousTurn as TurnLocation : candidate
    if (turn !== previousTurn) {
      const turns = new Map(this.timeline.turns)
      turns.set(turnNumber, turn)
      const turnOrder = previousTurn === undefined
        ? [...this.timeline.turnOrder, turnNumber]
        : this.timeline.turnOrder
      this.timeline = { turnOrder, turns }
      this.stepsByTurn.set(turnNumber, new Map(turn.steps.map(step => [step.step, step])))
    }

    const changed = new Set<MutableLocationCell>()
    const boundaryCell = this.ensureCell(this.coordinates.get(event.seq) ?? {})
    this.recomputeCell(boundaryCell, changed)
    const turnCell = this.ensureCell({ turn: turnNumber })
    this.recomputeCell(turnCell, changed)
    if (previousTurn === undefined || !sameTurnLifecycle(previousTurn, turn)) {
      // Step cells embed their Turn's lifecycle, so a Turn-level change refreshes every cell of that Turn.
      for (const key of this.cellsByTurn.get(turnNumber) ?? []) {
        const cell = this.cells.get(key)
        if (cell !== undefined && cell !== turnCell) this.recomputeCell(cell, changed)
      }
    }

    if (event.type === 'step/end' && this.currentTurn === event.data.turn && this.currentStep === event.data.step) {
      this.currentStep = undefined
    }
    if (event.type === 'turn/end' && this.currentTurn === event.data.turn) {
      this.currentTurn = undefined
      this.currentStep = undefined
    }
    return [...changed]
  }

  /**
   * Index one non-boundary tail event without rescanning the window.
   * @param event - contiguous appended event.
   */
  appendNonBoundary(event: SessionEvent): void {
    const explicit = payloadCoordinates(event)
    if (explicit.session === true) {
      this.coordinates.set(event.seq, {})
      this.ensureCell({})
      return
    }
    if (explicit.turn !== undefined) {
      if (this.currentTurn !== explicit.turn) this.currentStep = undefined
      this.currentTurn = explicit.turn
      if (explicit.step !== undefined) this.currentStep = explicit.step
    }
    const turn = explicit.turn ?? this.currentTurn
    const step = explicit.step ?? (turn === this.currentTurn ? this.currentStep : undefined)
    const coordinates = {
      ...turn === undefined ? {} : { turn },
      ...turn === undefined || step === undefined ? {} : { step },
    }
    this.coordinates.set(event.seq, coordinates)
    this.ensureCell(coordinates)
  }

  /** Resolve the cell identity owned by one indexed event's coordinates. */
  private cellKey(coordinates: Coordinates | undefined): string {
    if (coordinates?.turn === undefined) return SESSION_CELL_KEY
    return coordinates.step === undefined
      ? turnCellKey(coordinates.turn)
      : stepCellKey(coordinates.turn, coordinates.step)
  }

  /** Adopt the cell of one coordinate set, creating it at its current Location when new. */
  private ensureCell(coordinates: Coordinates): MutableLocationCell {
    const key = this.cellKey(coordinates)
    const existing = this.cells.get(key)
    if (existing !== undefined) return existing
    const cell = new MutableLocationCell(key, coordinates, this.compose(coordinates))
    this.cells.set(key, cell)
    if (coordinates.turn !== undefined) {
      const current = this.cellsByTurn.get(coordinates.turn) ?? new Set<string>()
      current.add(key)
      this.cellsByTurn.set(coordinates.turn, current)
    }
    return cell
  }

  /** Republish a cell whose location no longer matches its Turn/Step facts. */
  private recomputeCell(cell: MutableLocationCell, changed: Set<MutableLocationCell>): void {
    const next = this.compose(cell.coordinates)
    if (sameLocationCell(cell.location, next)) return
    cell.location = next
    changed.add(cell)
  }

  private turnData(turn: number): ConversationLocationDataStore<ConversationTurnDataMap> {
    return this.mutableTurnData(turn) as ConversationLocationDataStore<ConversationTurnDataMap>
  }

  private stepData(turn: number, step: number): ConversationLocationDataStore<ConversationStepDataMap> {
    return this.mutableStepData(stepDataKey(turn, step)) as ConversationLocationDataStore<ConversationStepDataMap>
  }

  private mutableTurnData(turn: number): MutableLocationDataStore {
    const current = this.turnDataStores.get(turn) ?? new MutableLocationDataStore()
    this.turnDataStores.set(turn, current)
    return current
  }

  private mutableStepData(key: string): MutableLocationDataStore {
    const current = this.stepDataStores.get(key) ?? new MutableLocationDataStore()
    this.stepDataStores.set(key, current)
    return current
  }

  private storeFor(data: ConversationLocationData): MutableLocationDataStore {
    return data.kind === 'turn'
      ? this.mutableTurnData(data.turn)
      : this.mutableStepData(stepDataKey(data.turn, requireStep(data)))
  }

  private compose(coordinates: Coordinates): ConversationLocation {
    if (coordinates.turn === undefined) return SESSION_LOCATION
    const turn = this.timeline.turns.get(coordinates.turn)
    if (turn === undefined) return UNRESOLVED_LOCATION
    if (coordinates.step === undefined) return { kind: 'turn', turn }
    const step = this.stepsByTurn.get(coordinates.turn)?.get(coordinates.step)
    return step === undefined ? { kind: 'turn', turn } : { kind: 'step', turn, step }
  }
}

function stepDataKey(turn: number, step: number): string {
  return `${turn}:${step}`
}

function requireStep(data: ConversationLocationData): number {
  if (data.kind === 'step' && data.step !== undefined) return data.step
  throw new Error(`conversation Step data "${data.key}" requires a step`)
}
