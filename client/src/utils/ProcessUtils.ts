/* --------------------------------------------------------------------------------------------
 * Copyright (c) 2023 Savoir-faire Linux. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import * as vscode from 'vscode'
import type childProcess from 'child_process'
import { logger } from '../lib/src/utils/OutputLogger'
import type * as nodepty from 'node-pty'

function importFromVSCode (id: string): NodeRequire {
  /* Inspired by https://github.com/microsoft/vscode/issues/658#issuecomment-982842847
   * VSCode uses electron with a custom NODE_MODULE_VERSION and it's own node-pty version
   * We need to use the same node-pty version as VSCode to avoid compatibility issues
   * Meanwhile, under jest, we need to use the regular node-pty version
   * Types still need to be imported normally at compile time
  */
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(`${vscode.env.appRoot}/node_modules.asar/${id}`)
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  } catch (err) {
    // ignore
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(`${vscode.env.appRoot}/node_modules/${id}`)
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  } catch (err) {
    // ignore
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(id)
}

// The conversion allows the linter to understand the type of the imported module
export const pty = importFromVSCode('node-pty') as unknown as typeof nodepty

export const BITBAKE_TIMEOUT = 300000 // 5 minutes
export const BITBAKE_BUILD_TIMEOUT = 600000 // 10 minutes
export const BITBAKE_EXIT_TIMEOUT = 30000

export type KillProcessFunction = (child: nodepty.IPty) => Promise<void>

export type ProcessReply = {
  input: string
  refused?: true
} | undefined

export interface ProcessExecutionOptions {
  timeout?: number
  interaction?: (data: string) => ((token: vscode.CancellationToken) => Promise<ProcessReply>) | undefined
}

export type InteractiveProcessResult = childProcess.SpawnSyncReturns<Buffer> & {
  outcome: 'exited' | 'refused' | 'cancelled'
}

function captureProcess (child: nodepty.IPty): {
  data: (data: string) => void
  result: (event: { exitCode: number, signal?: number }) => childProcess.SpawnSyncReturns<Buffer>
} {
  let stdout = ''
  return {
    data: data => { stdout += data },
    result: event => {
      const stdoutBuffer = Buffer.from(stdout)
      const stderrBuffer = Buffer.alloc(0)
      return {
        pid: child.pid ?? -1,
        output: [stdoutBuffer, stderrBuffer],
        stdout: stdoutBuffer,
        stderr: stderrBuffer,
        status: event.exitCode,
        signal: null
      }
    }
  }
}

function disposeProcessResources (resources: Array<{ dispose: () => void }>): void {
  for (const resource of resources.splice(0)) {
    try {
      resource.dispose()
    } catch (error) {
      logger.error('Failed to dispose process resource: ' + String(error))
    }
  }
}

// The deferred caller must attach immediately after synchronous spawn, then return
// that same child through its startup promise. Events before spawn returns cannot replay.
// Keep the legacy overload last for existing consumers that infer its signature (including mocks).
export function finishProcessExecution (
  start: (attach: (child: nodepty.IPty) => void, cancel: KillProcessFunction, token: vscode.CancellationToken) => Promise<nodepty.IPty>,
  options?: ProcessExecutionOptions
): Promise<InteractiveProcessResult>
export function finishProcessExecution (
  process: Promise<nodepty.IPty>, timeoutCallback?: KillProcessFunction, timeout?: number
): Promise<childProcess.SpawnSyncReturns<Buffer>>
export async function finishProcessExecution (
  process: Promise<nodepty.IPty> | ((attach: (child: nodepty.IPty) => void, cancel: KillProcessFunction, token: vscode.CancellationToken) => Promise<nodepty.IPty>),
  options: ProcessExecutionOptions | KillProcessFunction = {}, timeout = BITBAKE_TIMEOUT
): Promise<childProcess.SpawnSyncReturns<Buffer> | InteractiveProcessResult> {
  if (typeof process === 'function') {
    return await finishInteractiveProcess(process, options as ProcessExecutionOptions)
  }
  // Legacy timing deliberately starts only after startup resolves. Callback rejection and
  // termination without observed exit retain their historical, unbounded failure semantics.
  const child = await process
  const timeoutCallback = typeof options === 'function' ? options : async (child: nodepty.IPty) => { child.kill() }
  return await new Promise<childProcess.SpawnSyncReturns<Buffer>>((resolve) => {
    const capture = captureProcess(child)
    const subscriptions = [child.onData(capture.data)]
    subscriptions.push(child.onExit((event) => {
      clearTimeout(timer)
      disposeProcessResources(subscriptions)
      resolve(capture.result(event))
    }))
    const timer = setTimeout(() => {
      void timeoutCallback(child)
      logger.error(`Process ${child.pid} timed out after ${timeout}ms`)
      // TODO If we can't terminate, just resolve with the current output
    }, timeout)
  })
}

function finishInteractiveProcess (
  start: (attach: (child: nodepty.IPty) => void, cancel: KillProcessFunction, token: vscode.CancellationToken) => Promise<nodepty.IPty>,
  options: ProcessExecutionOptions
): Promise<InteractiveProcessResult> {
  return new Promise((resolve, reject) => {
    const startup = new vscode.CancellationTokenSource()
    // Normally exactly one record. Contract violations must also account for an unexpected child.
    const children = new Map<nodepty.IPty, {
      capture: ReturnType<typeof captureProcess>
      subscriptions: nodepty.IDisposable[]
      exitSubscriptions: nodepty.IDisposable[]
      exit?: { exitCode: number, signal?: number }
      terminating: boolean
      terminationSettled: boolean
    }>()
    let attached: nodepty.IPty | undefined
    const resources = [startup]
    let callbacks = 0
    let startupSettled = false
    let settled = false
    let stopping = false
    let failure: { cause: unknown } | undefined
    let outcome: InteractiveProcessResult['outcome'] = 'exited'
    let interaction: vscode.CancellationTokenSource | undefined
    let recognizing = false
    let terminationTimer: ReturnType<typeof setTimeout> | undefined
    let endTermination: (() => void) | undefined
    let termination: Promise<void> | undefined

    const finishTerminationWait = (): void => {
      clearTimeout(terminationTimer)
      terminationTimer = undefined
      endTermination?.()
      endTermination = undefined
      termination = undefined
    }
    const invalidateInteraction = (): void => {
      const pending = interaction
      interaction = undefined
      if (pending !== undefined) {
        pending.cancel()
        disposeProcessResources([pending])
      }
    }
    const cleanup = (): void => {
      clearTimeout(executionTimer)
      finishTerminationWait()
      invalidateInteraction()
      // Public settlement ends capture and bounded waiting, not child custody.
      // Keep continuous exit observation until actual exit so later explicit
      // cancellation cannot kill a child whose exit occurred after the deadline.
      children.forEach(record => { disposeProcessResources(record.subscriptions) })
      disposeProcessResources(resources)
    }
    const settle = (error?: { cause: unknown }): void => {
      if (settled) { return }
      settled = true
      cleanup()
      if (error !== undefined) {
        reject(error.cause)
      } else {
        const record = children.get(attached!)!
        resolve({ ...record.capture.result(record.exit!), outcome })
      }
    }
    const allExited = (): boolean => [...children.values()].every(record => record.exit !== undefined)
    const terminationSettled = (): boolean => [...children.values()].every(record => record.terminationSettled)
    const complete = (): void => {
      if (!allExited() || !terminationSettled() || callbacks !== 0) { return }
      if (stopping && startupSettled) {
        finishTerminationWait()
      }
      if (startupSettled) {
        if (failure !== undefined) { settle(failure) } else if (attached !== undefined) { settle() }
      }
    }
    // Failures dominate outcomes. The first observed failure is primary; cancellation
    // is an outcome, and cannot erase an explicit refusal. Exit invalidates replies
    // synchronously, but success waits for startup validation (including late rejection).
    const fail = (cause: unknown): void => {
      if (settled) { return }
      if (failure === undefined) { failure = { cause } }
      stop()
    }
    const terminateChildren = (): void => {
      children.forEach((record, child) => {
        if (record.exit !== undefined || record.terminating) { return }
        record.terminating = true
        record.terminationSettled = false
        // Yield until the synchronous spawner has returned the child to its frontend.
        // attach never throws through that spawner, even if observation fails.
        void Promise.resolve().then(async () => {
          if (record.exit === undefined) { await child.kill() }
        }).then(() => {
          record.terminationSettled = true
          complete()
        }, error => {
          record.terminationSettled = true
          if (settled) {
            logger.error('Late process termination failed: ' + String(error))
            complete()
          } else {
            fail(error)
          }
        }).catch(fail)
      })
    }
    const stop = (): void => {
      stopping = true
      clearTimeout(executionTimer)
      invalidateInteraction()
      startup.cancel()
      if (children.size === 0) {
        settle(failure ?? { cause: new vscode.CancellationError() })
        return
      }
      if (termination === undefined) {
        termination = new Promise<void>(resolve => { endTermination = resolve })
      }
      if ((!allExited() || !startupSettled || !terminationSettled()) && terminationTimer === undefined) {
        terminationTimer = setTimeout(() => {
          // No exit means no result and no evidence that frontend custody can end.
          const message = !allExited() ? 'Process exit was not observed within '
            : !terminationSettled() ? 'Process termination did not settle within ' : 'Process startup did not settle within '
          const error = new Error(message + BITBAKE_EXIT_TIMEOUT + 'ms of termination')
          if (failure === undefined) { failure = { cause: error } }
          if (settled) {
            // Pre-acquisition cancellation already rejected. Late cleanup cannot
            // settle that promise again, so report its unconfirmed exit explicitly.
            logger.error('Late process cleanup failed: ' + String(error))
            cleanup()
          } else {
            settle(failure)
          }
        }, BITBAKE_EXIT_TIMEOUT)
      }
      terminateChildren()
      complete()
    }
    const cancel: KillProcessFunction = async child => {
      const record = children.get(child)
      if (record?.exit !== undefined) { return }
      if (settled && record !== undefined) {
        // A grace deadline settles only the bounded wait. A still-pending kill
        // operation must never compete with a subsequent termination attempt.
        if (termination !== undefined || !terminationSettled()) { return await termination }
        if ([...children.values()].some(record => record.exit === undefined && record.exitSubscriptions.length === 0)) {
          logger.error('Cannot retry process termination without continuous exit observation')
          return
        }
        // Only an explicit request may start a fresh operation and bounded wait.
        children.forEach(record => { record.terminating = false })
      }
      if (!settled && outcome !== 'refused') { outcome = 'cancelled' }
      // Even a broken starter can disclose a child through frontend cancellation
      // after attachment failure. Account for it before cancelling startup.
      stopping = true
      acquire(child, false)
      stop()
      await termination
    }
    const recognize = (data: string): void => {
      if (stopping || settled) { return }
      const reentrant = recognizing
      recognizing = true
      try {
        const respond = options.interaction?.(data)
        // Recognition is caller code and may synchronously invalidate execution.
        if (respond === undefined || stopping || settled || children.get(attached!)?.exit !== undefined) { return }
        // Recognize every chunk, including while a dialog is pending, but never
        // queue a second prompt whose validity after the first reply is unknown.
        // Reserve ownership during recognition too; nested ordinary output is safe.
        if (reentrant || interaction !== undefined) { throw new Error('Overlapping process interactions') }
        const pending = new vscode.CancellationTokenSource()
        interaction = pending
        // Own both synchronous invocation errors and asynchronous rejection.
        const reply = respond(pending.token)
        void Promise.resolve(reply).then(reply => {
          if (interaction !== pending || stopping || settled) { return }
          callbacks++
          try {
            interaction = undefined
            disposeProcessResources([pending])
            const child = attached!
            if (children.get(child)?.exit !== undefined) { return }
            if (reply === undefined) {
              void cancel(child).catch(fail)
            } else {
              if (reply.refused === true) { outcome = 'refused' }
              child.write(reply.input)
            }
          } catch (error) {
            fail(error)
          } finally {
            callbacks--
            complete()
          }
        }, error => {
          if (interaction === pending) { fail(error) }
        }).catch(fail)
      } catch (error) {
        fail(error)
      } finally {
        recognizing = reentrant
      }
    }
    const acquire = (child: nodepty.IPty, primary: boolean): void => {
      if (children.has(child)) { return }
      const record = { capture: captureProcess(child), subscriptions: [] as nodepty.IDisposable[], exitSubscriptions: [] as nodepty.IDisposable[], terminating: false, terminationSettled: true, exit: undefined as { exitCode: number, signal?: number } | undefined }
      children.set(child, record)
      try {
        // Exit observation first survives a partial data-attachment failure.
        record.exitSubscriptions.push(child.onExit(event => {
          if (record.exit !== undefined) { return }
          record.exit = event
          if (primary) { invalidateInteraction() }
          disposeProcessResources(record.subscriptions)
          disposeProcessResources(record.exitSubscriptions)
          complete()
        }))
        record.subscriptions.push(child.onData(data => {
          if (record.exit !== undefined || settled) { return }
          callbacks++
          try {
            record.capture.data(data)
            if (primary) { recognize(data) }
          } finally {
            callbacks--
            complete()
          }
        }))
      } catch (error) {
        if (settled) { logger.error('Late process observer attachment failed: ' + String(error)) }
        fail(error)
      }
      // An earlier public cancellation cannot orphan late acquisition.
      if (stopping) { stop() }
    }
    const attach = (child: nodepty.IPty): void => {
      if (settled) { stopping = true }
      const duplicate = attached !== undefined
      if (!duplicate) { attached = child }
      acquire(child, !duplicate)
      if (duplicate) { fail(new Error('Process attached more than once')) }
    }
    const executionTimer = setTimeout(() => {
      fail(new Error('Process timed out after ' + (options.timeout ?? BITBAKE_TIMEOUT) + 'ms'))
    }, options.timeout ?? BITBAKE_TIMEOUT)
    try {
      void Promise.resolve(start(attach, cancel, startup.token)).then(child => {
        startupSettled = true
        if (attached === undefined || attached !== child) {
          // A returned child is acquired even when its caller omitted/broke attach.
          const error = new Error(attached === undefined ? 'Process startup did not attach its child' : 'Process startup returned a different child')
          if (!settled && failure === undefined) { failure = { cause: error } }
          acquire(child, false)
          fail(error)
        }
        complete()
      }, error => {
        startupSettled = true
        fail(error)
        complete()
      }).catch(fail)
    } catch (error) {
      startupSettled = true
      fail(error)
      complete()
    }
  })
}
