/**
 * How much one read may resolve through its `reference` fields. Each use of a target counts, and is
 * charged before it is copied; a read that would pass its limit stops with a
 * {@link ReferenceLimitError}.
 *
 * Browser-safe: the editor holds its preview to the same limit (`client-reference-resolver.ts`).
 */
import { ContentStoreError } from '../content-store-error'

/**
 * For one entry, in {@link referenceCost}'s units, which are roughly bytes. A hosting platform may
 * cap a response at a few megabytes, and the editor's read of an entry should fit in one.
 */
export const MAX_ENTRY_REFERENCE_COST = 2_000_000

/** For all the entries of one listing, tree or AI export. */
const MAX_BATCH_REFERENCE_COST = 100_000_000

/** Targets read at once, so that a read which stops leaves few behind it. */
const CONCURRENT_READS = 16

const PER_REFERENCE = 200
const PER_VALUE = 40

/** What one use of a resolved target costs. Past the entry limit it stops counting. */
export function referenceCost(target: unknown): number {
  let cost = PER_REFERENCE
  const pending: unknown[] = [target]
  while (pending.length > 0 && cost <= MAX_ENTRY_REFERENCE_COST) {
    const value = pending.pop()
    cost += PER_VALUE
    if (typeof value === 'string') cost += value.length
    else if (ArrayBuffer.isView(value)) cost += value.byteLength
    else if (typeof value === 'object' && value !== null) {
      for (const [key, child] of Object.entries(value)) {
        cost += key.length
        pending.push(child)
      }
    }
  }
  return cost
}

/** An entry's references, or a listing's, resolve to more than one read may hold. */
export class ReferenceLimitError extends ContentStoreError {
  override readonly name = 'ReferenceLimitError'

  constructor(
    message: string,
    /** The field that brought in the most of what was counted, where one entry is over. */
    readonly fieldPath?: string,
  ) {
    super(message, 'VALIDATION')
  }
}

/** What one read has resolved so far. Once over its limit it refuses everything after. */
export class ReferenceBudget {
  private total = 0
  /** By field for an entry, by entry for a batch. */
  private readonly shares = new Map<string, number>()
  private largestUse = { cost: 0, user: '' }
  private over: ReferenceLimitError | undefined

  /** For the entry at logical path `entry`, inside `batch`; for a batch itself without one. */
  constructor(
    private readonly entry = 'an entry',
    private readonly batch?: ReferenceBudget,
  ) {}

  assertOpen(): void {
    if (this.over) throw this.over
    this.batch?.assertOpen()
  }

  /** Counts one use of a target by `user`, throwing if it does not fit. */
  charge(cost: number, user: string): void {
    this.batch?.charge(cost, this.entry)
    this.total += cost
    if (cost > this.largestUse.cost) this.largestUse = { cost, user }
    const share = this.batch ? user.replace(/\[\d+\]$/, '') : user
    this.shares.set(share, (this.shares.get(share) ?? 0) + cost)
    if (this.total <= (this.batch ? MAX_ENTRY_REFERENCE_COST : MAX_BATCH_REFERENCE_COST)) return
    const largest = [...this.shares].sort((x, y) => y[1] - x[1]).map(([name]) => name)
    this.over = this.batch
      ? new ReferenceLimitError(
          `The references in "${largest[0]}" of ${this.entry} bring in more content than one entry can hold. The largest is at "${this.largestUse.user}". Remove some of them, or shorten the entries they point to.`,
          largest[0],
        )
      : new ReferenceLimitError(
          `The references in these entries bring in more content than one listing can hold. The most comes from ${largest.slice(0, 3).join(', ')}. List fewer entries at a time, or leave their references unresolved.`,
        )
    throw this.over
  }
}

/** A target as one read resolved it, and what each use of it costs. */
interface ResolvedTarget {
  value: Record<string, unknown>
  cost: number
}

/** The targets one call reads, each key once and a few at a time, and its budget. */
export class ReferenceReads {
  readonly budget = new ReferenceBudget()
  private readonly targets = new Map<string, Promise<ResolvedTarget>>()
  private readonly waiting: Array<() => void> = []
  private free = CONCURRENT_READS

  /**
   * A copy of the target `read` gives for `key`, charged to `budget` first. The copy is what keeps
   * a caller that changes one use of a target from changing every other.
   */
  async use(
    key: string,
    budget: ReferenceBudget,
    fieldPath: string,
    read: () => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    let target = this.targets.get(key)
    if (!target) {
      // Stored with no `await` before it, so lookups in one `Promise.all` share one read.
      target = this.inTurn(async () => {
        budget.assertOpen()
        const value = await read()
        return { value, cost: referenceCost(value) }
      })
      this.targets.set(key, target)
    }
    const { value, cost } = await target
    budget.charge(cost, fieldPath)
    return structuredClone(value)
  }

  private async inTurn<T>(task: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--
    else await new Promise<void>((resolve) => this.waiting.push(resolve))
    try {
      return await task()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.free++
    }
  }
}
