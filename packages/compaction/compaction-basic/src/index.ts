/**
 * Basic replay-aware compaction backend.
 *
 * @module @deepseek-ai/dsh-compaction-basic
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { CompactionEngine, ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import type { CompactionResult, CompactionTrigger } from '@deepseek-ai/dsh-compaction'
import type { EpochHeader, Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/types'
// Type-only: makes the optional sibling service available to `ctx.get()`.
import type {} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { answeredRouteProjectionDefinition } from './answered-route.ts'
import type { AnsweredRoute } from './answered-route.ts'
import {
  resolveCompactSpec,
  resolveConfig,
  resolveTargetPolicy,
  TargetPressureConfigError,
} from './config.ts'
import {
  assertNoActiveCompaction,
  compactSurfaceRegion,
  selectCompactableRange,
} from './region.ts'
import { summarizeWithLlm } from './summarizer.ts'
import type { SummarizationInput, SummaryResult, SummaryRoute } from './summarizer.ts'
import type {
  BasicCompactionConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
} from './types.ts'

type AutomaticCompactionTrigger = 'pre-step' | 'model-switch' | 'provider-overflow'

interface AutomaticCompactionContext {
  readonly trigger: AutomaticCompactionTrigger
  readonly turn: number
  readonly step: number
}

interface PressureSelectionLog {
  readonly rangeStartSeq: SessionSeq
  readonly rangeEndSeq: SessionSeq
  readonly rangeStartIndex: number
  readonly rangeEndIndex: number
  readonly selectedNodeCount: number
  readonly compressibleTokens: number
  readonly neededTokens: number
  readonly attempt: number
}

export type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedTargetPolicy,
} from './types.ts'

/** Detach a route that names both provider and model; any other value is no route. */
function completeRoute(route: { provider?: string; model?: string } | undefined): SummaryRoute | undefined {
  if (route?.provider === undefined || route.provider.length === 0
    || route.model === undefined || route.model.length === 0) return undefined
  return { provider: route.provider, model: route.model }
}

/**
 * The header a step on a newly selected route will request under, or undefined
 * when the selection keeps the latest durable route. The previous reasoning
 * effort never carries over; a previous output cap carries over only when the
 * caller set it, so the destination adapter materializes its own defaults.
 */
function switchedHeader(previous: EpochHeader | undefined, selection: Readonly<ModelSelection>): EpochHeader | undefined {
  if (previous === undefined || completeRoute(previous.config) === undefined || completeRoute(selection) === undefined) return undefined
  if (previous.config.provider === selection.provider && previous.config.model === selection.model) return undefined
  const config: LlmCallConfig = { ...previous.config, ...selection }
  if (selection.reasoningEffort === undefined) delete config.reasoningEffort
  if (previous.adapterDefaults?.maxTokens === true) delete config.maxTokens
  const header: EpochHeader = { ...previous, config }
  delete header.adapterDefaults
  return header
}

/** Resolve the exact provider/model durably routed for the latest request. */
function routedTarget(session: Session): SummaryRoute | undefined {
  return completeRoute(session.requestHeader()?.config)
}

/**
 * Output tokens the routed request reserves, which the provider charges to the
 * same window as the prompt. The effective envelope's own cap wins; otherwise
 * the adapter's per-request default, which the adapter materializes when that
 * envelope omits one. No declared cap means no reservation.
 */
function reservedCompletionTokens(header: EpochHeader, defaultMaxTokens: number | undefined): number {
  return header.config.maxTokens ?? defaultMaxTokens ?? 0
}

/**
 * Resolve the route that summarizes the conversation and selects its policy
 * override. The route that last answered already accepted this history; the
 * latest header may name a route whose only request overflowed.
 * @param agent - supplies the latest header and the live fallback options.
 * @param answered - route recorded on the latest assistant message; `null` before the first one.
 * @returns the first complete route among `answered`, the latest header, and the agent options.
 */
function conversationTarget(
  agent: Agent,
  answered: AnsweredRoute,
): SummaryRoute | undefined {
  return completeRoute(answered ?? undefined) ?? routedTarget(agent.session) ?? completeRoute(agent.options)
}

const thresholdRatioSchema = z.number()
const headroomTokensSchema = z.number().step(1).min(0)
const retainRatioSchema = z.number()
const retainTokensSchema = z.number().step(1).min(0)
const summarizationProviderSchema = z.string()
const summarizationModelSchema = z.string()
const maxTokensSchema = z.number().step(1).min(1)
const compactionRetriesSchema = z.number().step(1).min(0)
const maxOverflowRetriesSchema = z.number().step(1).min(0)

const modelPolicy: z<ModelCompactPolicyConfig> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  thresholdRatio: thresholdRatioSchema,
  headroomTokens: headroomTokensSchema,
  retainRatio: retainRatioSchema,
  retainTokens: retainTokensSchema,
  summarizationProvider: summarizationProviderSchema,
  summarizationModel: summarizationModelSchema,
  maxTokens: maxTokensSchema,
  compactionRetries: compactionRetriesSchema,
  maxOverflowRetries: maxOverflowRetriesSchema,
})

/**
 * Dependency-light compaction backend using `ctx.tokenMeter` for pressure,
 * retention, cited source events, and summary-convergence pricing.
 *
 * `summarize()` is the sole subclass customization hook; the replay and durable
 * mutation strategy stays fixed so every pricing decision uses the singleton
 * token meter.
 */
export class BasicCompactionEngine extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']

  static Config: z<BasicCompactionConfig> = z.object({
    thresholdRatio: thresholdRatioSchema,
    headroomTokens: headroomTokensSchema,
    retainRatio: retainRatioSchema,
    retainTokens: retainTokensSchema,
    summarizationProvider: summarizationProviderSchema,
    summarizationModel: summarizationModelSchema,
    maxTokens: maxTokensSchema,
    compactionRetries: compactionRetriesSchema,
    maxOverflowRetries: maxOverflowRetriesSchema,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
  })

  /** Resolved and validated compaction configuration. */
  readonly config: ResolvedConfig

  private readonly warnedPressureConfigTargets = new Set<string>()
  private readonly overflowRetries = new WeakMap<Agent, number>()
  private readonly overflowAgents = new WeakMap<Session, Agent>()
  private readonly loggedDisabledSessions = new WeakSet<Session>()
  /** Automatic Agent operations are serialized; this carries their current log identity through the override hook. */
  private readonly automaticContext = new WeakMap<Agent, AutomaticCompactionContext>()
  /** Registered at construction; `summarize()` awaits it, so no read precedes readiness. */
  private readonly answeredRoute: Promise<ProjectionHandle<AnsweredRoute>>

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx)
    this.config = resolveConfig(config)
    this.answeredRoute = this.ctx.sessionProjections.register(answeredRouteProjectionDefinition)
    if (this.config.auto) this._registerAutomaticCompaction()
    else this._registerDisabledObservation()
  }

  /** Fail plugin activation when the answered-route projection cannot register. */
  protected async [Service.init](): Promise<void> {
    await this.answeredRoute
  }

  /** Record disabled automatic compaction once per live Session without measuring pressure. */
  private _registerDisabledObservation(): void {
    this.ctx.on('agent/pre-step', ({ agent, turn, step, signal }, next) => {
      if (!signal.aborted && !this.loggedDisabledSessions.has(agent.session)) {
        this.loggedDisabledSessions.add(agent.session)
        this.logPressureDecision(agent, routedTarget(agent.session), { trigger: 'pre-step', turn, step }, {
          decision: 'skip',
          reason: 'disabled',
        })
      }
      return next()
    })
  }

  /**
   * Register between-step pressure, model-switch pressure, and request-overflow
   * recovery. Pressure and overflow dispatch through `compactIfNeeded`; a model
   * switch prices the step's selected route at pre-step, before the claimed
   * input is committed to the step. All summaries use `summarize`.
   */
  private _registerAutomaticCompaction(): void {
    const { ctx } = this
    const logResult = (result: CompactionResult, trigger: string): void => {
      ctx.logger.info(
        `compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes `
        + `(seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, `
        + `~${result.shadowedTokenCount} tokens)`,
      )
    }

    ctx.on('agent/pre-step', async (
      { agent, turn, step, signal, modelSelection },
      next,
    ): Promise<PreStepDecision> => {
      if (signal.aborted) return next()
      const switched = switchedHeader(agent.session.requestHeader(), modelSelection)
      if (switched !== undefined) {
        // The step's route is fixed here, and the claimed input is still
        // recoverable: a failure returns it to the queue instead of losing it
        // behind `step/start`. The previous route summarizes the history.
        try {
          const result = await this.compactPressure(agent, switched, signal, { trigger: 'model-switch', turn, step })
          if (result !== null) logResult(result, 'model switch')
        } catch (error: unknown) {
          signal.throwIfAborted()
          const message = error instanceof Error ? error.message : String(error)
          throw new LlmError(
            `Cannot switch to ${modelSelection.provider}/${modelSelection.model}: context compaction failed: ${message}. `
            + 'The previous request model is preserved; retry or select a model with a larger context window.',
            'MODEL_SWITCH_COMPACTION_FAILED',
            { cause: error },
          )
        }
        return next()
      }
      try {
        const result = await this.withAutomaticContext(
          agent,
          { trigger: 'pre-step', turn, step },
          () => this.compactIfNeeded(agent, 'pressure', signal),
        )
        if (result !== null) logResult(result, 'step pressure')
      } catch (error: unknown) {
        if (error instanceof TargetPressureConfigError) {
          if (this.warnedPressureConfigTargets.has(error.targetKey)) return next()
          this.warnedPressureConfigTargets.add(error.targetKey)
        }
        signal.throwIfAborted()
        const message = error instanceof Error ? error.message : String(error)
        const code = error instanceof LlmError ? error.code
          : error instanceof Error && 'code' in error ? error.code : undefined
        if (code === 'MAX_TOKENS' || code === CONTEXT_WINDOW_EXCEEDED_CODE) {
          throw new LlmError(
            `Context compaction could not make the next request safe: ${message}`,
            CONTEXT_WINDOW_EXCEEDED_CODE,
            { cause: error },
          )
        }
        ctx.logger.warn(`step compaction failed: ${message}; continuing the turn`)
      }
      return next()
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetries.delete(agent)
    })
    // A successful response starts a fresh overflow-recovery sequence even
    // when tool calls continue the same turn into another request.
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'assistant/message') return
      const agent = this.overflowAgents.get(session)
      if (agent !== undefined) this.overflowRetries.delete(agent)
    })

    ctx.on('agent/request-error', async (
      { agent, turn, step, failure, signal },
      next,
    ) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      const context = { trigger: 'provider-overflow' as const, turn, step }
      this.overflowAgents.set(agent.session, agent)
      const header = agent.session.requestHeader()
      const target = routedTarget(agent.session)
      if (header === undefined || target === undefined) {
        this.logPressureDecision(agent, target, context, {
          decision: 'skip',
          reason: 'missing-routed-context',
        })
        return next()
      }
      const policy = resolveTargetPolicy(this.config, target)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= policy.maxOverflowRetries) {
        this.logPressureDecision(agent, target, context, {
          decision: 'skip',
          reason: 'overflow-retry-limit',
          attempt: retries + 1,
        })
        return next()
      }

      const generation = agent.session.surface.replaceGeneration
      const measuredBudget = (): ReturnType<typeof ctx.tokenMeter.measure> | undefined => {
        try {
          return ctx.tokenMeter.measure(agent.session, header)
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`context-overflow budget measurement failed: ${message}; preserving the original request error`)
          return undefined
        }
      }
      const measurementBefore = measuredBudget()
      if (measurementBefore === undefined) {
        this.logPressureDecision(agent, target, context, {
          decision: 'error',
          reason: 'measurement-failed',
        })
        return next()
      }
      const budgetBefore = measurementBefore.totalTokens
      this.logPressureDecision(agent, target, context, {
        decision: 'recover',
        reason: 'provider-confirmed-overflow',
        ...this.measurementLog(measurementBefore),
        attempt: retries + 1,
      })
      const reduced = (): {
        reduced: boolean
        budgetAfter: number | null
        failure?: 'measurement-failed'
      } => {
        if (signal.aborted || agent.session.surface.replaceGeneration <= generation) {
          return { reduced: false, budgetAfter: null }
        }
        const measurementAfter = measuredBudget()
        if (measurementAfter === undefined) {
          return { reduced: false, budgetAfter: null, failure: 'measurement-failed' }
        }
        const budgetAfter = measurementAfter.totalTokens
        if (budgetAfter < budgetBefore) return { reduced: true, budgetAfter }
        ctx.logger.warn(
          'context-overflow compaction did not reduce the rebuilt request budget '
          + `(${budgetAfter} estimated tokens >= ${budgetBefore}); preserving the original request error`,
        )
        return { reduced: false, budgetAfter }
      }
      let result: CompactionResult | null
      try {
        result = await this.withAutomaticContext(
          agent,
          context,
          () => this.compactIfNeeded(agent, 'context-overflow', signal),
        )
      } catch (recoveryError: unknown) {
        const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
        // A durable prune can still make retry safe when summarization fails.
        const reduction = reduced()
        this.logPressureResult(agent, target, context, {
          attempt: retries + 1,
          success: false,
          totalTokensBefore: budgetBefore,
          totalTokensAfter: reduction.budgetAfter,
          netReductionTokens: reduction.budgetAfter === null ? null : budgetBefore - reduction.budgetAfter,
          outcome: reduction.reduced ? 'prune-only-recovery' : reduction.failure ?? 'recovery-failed',
        })
        if (reduction.reduced) {
          ctx.logger.warn(
            `context-overflow compaction failed after durable surface progress: ${message}; `
            + 'retrying from the replacement surface',
          )
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        ctx.logger.warn(
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
          `context-overflow compaction failed: ${message}; ${signal.aborted
            ? 'cancellation prevents retry'
            : 'preserving the original request error'}`,
        )
        return next()
      }
      const reduction = reduced()
      this.logPressureResult(agent, target, context, {
        attempt: retries + 1,
        success: reduction.reduced,
        totalTokensBefore: budgetBefore,
        totalTokensAfter: reduction.budgetAfter,
        netReductionTokens: reduction.budgetAfter === null ? null : budgetBefore - reduction.budgetAfter,
        outcome: reduction.failure ?? (reduction.reduced
          ? result === null ? 'prune-only-recovery' : 'compaction-recovery'
          : result === null ? 'no-safe-range' : 'no-reduction'),
      })
      if (!reduction.reduced) return next()
      if (result !== null) logResult(result, 'context overflow recovery')
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
  }

  /**
   * Summarize the replayed conversation region through a direct one-shot
   * `ctx.llm.stream()` call whose prefix reuses the conversation's own system
   * prompt, tools, and messages so the provider's KV cache is not invalidated.
   * Without a configured summary target the call goes to the route recorded
   * on the latest assistant message, then the latest request header, then the
   * agent options. A model selected for a later request is not used.
   * Override this sole hook for a template or remote summarizer.
   * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
   * @param agent - supplies the session history, fallback model, and session id.
   * @param signal - optional cancellation forwarded to the adapter.
   * @returns safe text summary blocks and the exact auxiliary call envelope and output.
   */
  protected async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const target = conversationTarget(agent, (await this.answeredRoute).stateOf(agent.session))
    const config = target === undefined
      ? this.config
      : resolveTargetPolicy(this.config, target)
    return summarizeWithLlm(this.ctx, config, input, agent, target, signal)
  }

  /**
   * Compact for replayed step-boundary pressure or one provider-confirmed context
   * overflow. Both triggers price the latest durable routed request envelope;
   * overflow bypasses the normal threshold and retained-tail policy so it can
   * force one useful balanced reduction.
   * @param agent - agent whose latest durable routed request is measured.
   * @param trigger - normal step-boundary pressure or context-overflow recovery.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    const header = agent.session.requestHeader()
    const context = this.automaticContext.get(agent)
    if (header === undefined || routedTarget(agent.session) === undefined) {
      if (context !== undefined) {
        this.logPressureDecision(agent, undefined, context, {
          decision: 'skip',
          reason: 'missing-routed-context',
        })
      }
      return null
    }
    switch (trigger) {
      case 'pressure':
        return this.compactPressure(agent, header, signal, context)
      case 'context-overflow': {
        this.ctx.get('toolResultPruner')?.pruneSession(agent.session)
        const measurement = this.ctx.tokenMeter.measure(agent.session)
        const range = selectCompactableRange(agent.session, measurement, 0)
        if (range === null) return null
        return this.compactRegion(range.start, range.end, agent, signal)
      }
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(trigger, 'compaction trigger')
    }
  }

  /** Price the proposed header; switch checks require history below its threshold. */
  private async compactPressure(
    agent: Agent,
    header: EpochHeader,
    signal: AbortSignal,
    context?: AutomaticCompactionContext,
  ): Promise<CompactionResult | null> {
    const target = header.config
    const policy = resolveTargetPolicy(this.config, target)
    const meter = this.ctx.tokenMeter
    let measurement: ReturnType<typeof meter.measure>
    try {
      measurement = meter.measure(agent.session, header)
    } catch (error: unknown) {
      this.logPressureDecision(agent, target, context, {
        decision: 'error',
        reason: 'measurement-failed',
        measurementPhase: 'initial',
      })
      throw error
    }
    const prune = this.ctx.get('toolResultPruner')
    let info: Awaited<ReturnType<typeof this.ctx.llm.resolveModelInfo>>
    try {
      info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    } catch (error: unknown) {
      this.logPressureDecision(agent, target, context, {
        decision: 'error',
        reason: 'model-info-resolution-failed',
        ...this.measurementLog(measurement),
      })
      throw error
    }
    try {
      assertNoActiveCompaction(agent.session, 'automatic pressure compaction')
    } catch (error: unknown) {
      this.logPressureDecision(agent, target, context, {
        decision: 'error',
        reason: 'compaction-already-active',
        contextWindow: info.context?.contextWindow ?? null,
        reservedCompletionTokens: reservedCompletionTokens(header, info.defaultMaxTokens),
        headroomTokens: policy.headroomTokens,
        thresholdRatio: policy.thresholdRatio,
        ...this.measurementLog(measurement),
      })
      throw error
    }
    const targetKey = `${target.provider}/${target.model}`
    if (info.context === undefined) {
      const error = new TargetPressureConfigError(
        targetKey,
        `compaction-basic: no context capacity for ${targetKey}; `
        + 'configure contextWindow on that adapter model',
      )
      this.logPressureDecision(agent, target, context, {
        decision: 'error',
        reason: 'context-policy-resolution-failed',
        ...this.measurementLog(measurement),
      })
      throw error
    }
    const reservedTokens = reservedCompletionTokens(header, info.defaultMaxTokens)
    let spec: ResolvedCompactSpec
    try {
      spec = resolveCompactSpec(policy, info.context.contextWindow, reservedTokens)
    } catch (error: unknown) {
      this.logPressureDecision(agent, target, context, {
        decision: 'error',
        reason: 'context-policy-resolution-failed',
        contextWindow: info.context.contextWindow,
        reservedCompletionTokens: reservedTokens,
        headroomTokens: policy.headroomTokens,
        thresholdRatio: policy.thresholdRatio,
        ...this.measurementLog(measurement),
      })
      throw error
    }
    const policyLog = {
      contextWindow: spec.contextWindow,
      reservedCompletionTokens: reservedTokens,
      headroomTokens: policy.headroomTokens,
      thresholdRatio: policy.thresholdRatio,
      thresholdTokens: spec.thresholdTokens,
      retainTokens: spec.retainTokens,
    }
    if (measurement.totalTokens < spec.thresholdTokens) {
      this.logPressureDecision(agent, target, context, {
        decision: 'skip',
        reason: 'below-threshold',
        ...policyLog,
        ...this.measurementLog(measurement),
      })
      return null
    }

    // Once pressure qualifies, land the model-free pass before choosing a
    // summary range, then remeasure through the singleton replay fold.
    if (prune !== undefined) {
      prune.pruneSession(agent.session)
      try {
        measurement = meter.measure(agent.session, header)
      } catch (error: unknown) {
        this.logPressureDecision(agent, target, context, {
          decision: 'error',
          reason: 'measurement-failed',
          measurementPhase: 'post-prune',
          ...policyLog,
        })
        throw error
      }
    }
    if (measurement.totalTokens < spec.thresholdTokens) {
      this.logPressureDecision(agent, target, context, {
        decision: 'skip',
        reason: 'tool-result-pruning-cleared-pressure',
        ...policyLog,
        ...this.measurementLog(measurement),
      })
      return null
    }

    let result: CompactionResult | null = null
    let checkpointTokens: number | null = null
    for (let attempt = 0; attempt <= spec.compactionRetries; attempt += 1) {
      const range = selectCompactableRange(agent.session, measurement, spec.retainTokens)
      if (range === null) {
        const fields = {
          decision: 'error',
          reason: 'no-safe-range',
          ...policyLog,
          ...this.measurementLog(measurement),
          attempt: attempt + 1,
        }
        if (attempt === 0) this.logPressureDecision(agent, target, context, fields)
        else this.logPressureAttempt(agent, target, context, fields)
        throw new LlmError(
          'no safe compaction range can reduce context below threshold '
          + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
          CONTEXT_WINDOW_EXCEEDED_CODE,
        )
      }
      const compressibleTokens = range.selectedNodes.reduce((total, node) => total + node.tokens, 0)
      const neededTokens = measurement.totalTokens - spec.thresholdTokens + 1
      const selection = this.selectionLog(agent.session, range, compressibleTokens, neededTokens, attempt + 1)
      if (compressibleTokens <= neededTokens) {
        const fields = {
          decision: 'error',
          reason: 'insufficient-compressible-tokens',
          ...policyLog,
          ...this.measurementLog(measurement),
          checkpointTokens,
          ...selection,
        }
        if (attempt === 0) this.logPressureDecision(agent, target, context, fields)
        else this.logPressureAttempt(agent, target, context, fields)
        throw new LlmError(
          `compaction cannot reach threshold: ${neededTokens} tokens must be removed, `
          + `but the safe selected history contains only ${compressibleTokens} estimated tokens `
          + `(total ${measurement.totalTokens}, threshold ${spec.thresholdTokens})`,
          CONTEXT_WINDOW_EXCEEDED_CODE,
        )
      }
      const attemptFields = {
        decision: 'compact',
        reason: attempt === 0 ? 'threshold-reached' : 'threshold-still-reached',
        ...policyLog,
        ...this.measurementLog(measurement),
        checkpointTokens,
        ...selection,
      }
      if (attempt === 0) this.logPressureDecision(agent, target, context, attemptFields)
      else this.logPressureAttempt(agent, target, context, attemptFields)
      const totalBefore = measurement.totalTokens
      let compacted: CompactionResult
      try {
        compacted = await this.compactRegion(range.start, range.end, agent, signal)
      } catch (error: unknown) {
        this.logPressureResult(agent, target, context, {
          attempt: attempt + 1,
          success: false,
          totalTokensBefore: totalBefore,
          totalTokensAfter: null,
          netReductionTokens: null,
          checkpointTokens: null,
          outcome: 'compaction-failed',
        })
        throw error
      }
      result = compacted
      try {
        measurement = meter.measure(agent.session, header)
      } catch (error: unknown) {
        this.logPressureResult(agent, target, context, {
          attempt: attempt + 1,
          success: false,
          totalTokensBefore: totalBefore,
          totalTokensAfter: null,
          netReductionTokens: null,
          checkpointTokens: null,
          outcome: 'measurement-failed',
        })
        throw error
      }
      checkpointTokens = measurement.nodes
        .filter(node => node.seq === compacted.summarySeq + 1)
        .reduce((total, node) => total + node.tokens, 0)
      this.logPressureResult(agent, target, context, {
        totalTokensBefore: totalBefore,
        totalTokensAfter: measurement.totalTokens,
        netReductionTokens: totalBefore - measurement.totalTokens,
        checkpointTokens,
        attempt: attempt + 1,
        success: true,
        outcome: measurement.totalTokens < spec.thresholdTokens
          ? 'below-threshold'
          : attempt === spec.compactionRetries ? 'retries-exhausted' : 'retry-required',
      })
      if (measurement.totalTokens < spec.thresholdTokens) return result
    }

    throw new LlmError(
      `compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts `
      + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
      CONTEXT_WINDOW_EXCEEDED_CODE,
    )
  }

  /** Preserve virtual dispatch while attaching the serialized automatic operation's log identity. */
  private async withAutomaticContext<T>(
    agent: Agent,
    context: AutomaticCompactionContext,
    run: () => Promise<T>,
  ): Promise<T> {
    this.automaticContext.set(agent, context)
    try {
      return await run()
    } finally {
      this.automaticContext.delete(agent)
    }
  }

  /** Fields that correlate one decision with its durable step and routed request. */
  private decisionIdentity(
    agent: Agent,
    target: { provider?: string; model?: string } | undefined,
    context: AutomaticCompactionContext | undefined,
  ): Record<string, unknown> {
    return {
      sessionId: agent.session.id,
      turn: context?.turn ?? null,
      step: context?.step ?? null,
      provider: target?.provider ?? null,
      model: target?.model ?? null,
      trigger: context?.trigger ?? 'direct-pressure',
    }
  }

  /** Token-meter components already obtained for the decision. */
  private measurementLog(measurement: ReturnType<typeof this.ctx.tokenMeter.measure>): Record<string, unknown> {
    return {
      estimatedTotalTokens: measurement.totalTokens,
      baselineKind: measurement.baseline.kind,
      baselineTokens: measurement.baseline.tokens,
      surfaceDeltaTokens: measurement.surfaceDeltaTokens,
    }
  }

  /** Surface positions and token budgets for one selected attempt. */
  private selectionLog(
    session: Session,
    range: NonNullable<ReturnType<typeof selectCompactableRange>>,
    compressibleTokens: number,
    neededTokens: number,
    attempt: number,
  ): PressureSelectionLog {
    const rangeStartIndex = session.surface.nodes.indexOf(range.start)
    const rangeEndIndex = session.surface.nodes.indexOf(range.end)
    return {
      rangeStartSeq: range.start,
      rangeEndSeq: range.end,
      rangeStartIndex,
      rangeEndIndex,
      selectedNodeCount: range.selectedNodes.length,
      compressibleTokens,
      neededTokens,
      attempt,
    }
  }

  /** Emit the sole structured outcome for one automatic pressure decision. */
  private logPressureDecision(
    agent: Agent,
    target: { provider?: string; model?: string } | undefined,
    context: AutomaticCompactionContext | undefined,
    fields: Record<string, unknown>,
  ): void {
    this.ctx.logger.info(`compaction.pressure.decision ${JSON.stringify({
      ...this.decisionIdentity(agent, target, context),
      contextWindow: null,
      reservedCompletionTokens: null,
      headroomTokens: null,
      thresholdRatio: null,
      thresholdTokens: null,
      retainTokens: null,
      estimatedTotalTokens: null,
      baselineKind: 'unavailable',
      baselineTokens: null,
      surfaceDeltaTokens: null,
      ...fields,
    })}`)
  }

  /** Emit execution outcome fields that become known only after an attempt. */
  private logPressureResult(
    agent: Agent,
    target: { provider?: string; model?: string } | undefined,
    context: AutomaticCompactionContext | undefined,
    fields: Record<string, unknown>,
  ): void {
    this.ctx.logger.info(`compaction.pressure.result ${JSON.stringify({
      ...this.decisionIdentity(agent, target, context),
      ...fields,
    })}`)
  }

  /** Emit retry detail after the one top-level pressure decision. */
  private logPressureAttempt(
    agent: Agent,
    target: { provider?: string; model?: string } | undefined,
    context: AutomaticCompactionContext | undefined,
    fields: Record<string, unknown>,
  ): void {
    this.ctx.logger.info(`compaction.pressure.attempt ${JSON.stringify({
      ...this.decisionIdentity(agent, target, context),
      ...fields,
    })}`)
  }

  /**
   * Compact one inclusive positional range from the agent-owned surface using
   * the effective token meter for all retention and shrink pricing.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session, used by the summarizer.
   * @param signal - optional summarization cancellation signal.
   * @returns the successful durable compaction result.
   */
  override async compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    return compactSurfaceRegion(
      this.regionDependencies(),
      agent.session,
      start,
      end,
      agent,
      { owner: 'current-turn', stability: 'whole-surface' },
      signal,
    )
  }

  /**
   * Force one useful idle-session compaction below the pressure threshold, and
   * resolve only after its standalone marker pair is durably checkpointed.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - cancellation scoped to this compaction request.
   * @param sourceCommandId - initiating command identity for presentation correlation.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  override compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const range = selectCompactableRange(
            agent.session,
            this.ctx.tokenMeter.measure(agent.session),
            0,
          )
          if (range === null) return null
          return await compactSurfaceRegion(
            this.regionDependencies(),
            agent.session,
            range.start,
            range.end,
            agent,
            {
              owner: null,
              stability: 'selected-span',
              ...sourceCommandId === undefined ? {} : { sourceCommandId },
              flush: async () => {
                await this.ctx.sessions.flush(agent.session)
              },
            },
            operationSignal,
          )
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError(
              'cancelled',
              'manual compaction was cancelled',
              { cause: error },
            )
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /** Bind the effective token meter and dynamically dispatched summarizer hook. */
  private regionDependencies(): Parameters<typeof compactSurfaceRegion>[0] {
    return {
      meter: this.ctx.tokenMeter,
      summarize: (input, owner, abort) => this.summarize(input, owner, abort),
      recover: (error, agent, sourceEventSeqs, signal) => this.ctx.waterfall('compaction/summary-error', {
        session: agent.session,
        sourceEventSeqs,
        error,
        ...signal === undefined ? {} : { signal },
      }, () => false),
    }
  }
}

export default BasicCompactionEngine
