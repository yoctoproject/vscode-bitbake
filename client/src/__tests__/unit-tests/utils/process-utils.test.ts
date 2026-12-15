/* --------------------------------------------------------------------------------------------
 * Copyright (c) 2026 Savoir-faire Linux. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import * as vscode from 'vscode'
import type { SpawnSyncReturns } from 'child_process'
import type { IDisposable, IPty } from 'node-pty'
import { logger } from '../../../lib/src/utils/OutputLogger'
import { BITBAKE_EXIT_TIMEOUT, BITBAKE_TIMEOUT, finishProcessExecution, type ProcessReply, type ProcessExecutionOptions, type KillProcessFunction } from '../../../utils/ProcessUtils'
import { createProcessMock } from '../../utils/processMock'

jest.mock('vscode', () => ({
  ...jest.requireActual('../../../../../__mocks__/vscode'),
  // Use real, event-delivering tokens without changing the shared VS Code mock.
  CancellationTokenSource: jest.requireActual('vscode-jsonrpc').CancellationTokenSource
}))

describe('finishProcessExecution', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.spyOn(logger, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.clearAllTimers()
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  it('propagates spawn rejection without starting a timer', async () => {
    const error = new Error('spawn failed')
    await expect(finishProcessExecution(Promise.reject(error))).rejects.toBe(error)
    expect(jest.getTimerCount()).toBe(0)
    expect(logger.error).not.toHaveBeenCalled()
  })

  it.each([0, 7])('constructs an empty Buffer result for exit status %s', async exitCode => {
    const process = createProcessMock()
    const completed: Promise<SpawnSyncReturns<Buffer>> = finishProcessExecution(Promise.resolve(process.child))
    await Promise.resolve()
    process.exit(exitCode)

    const result = await completed
    expect(result).toStrictEqual({
      pid: 123,
      output: [Buffer.alloc(0), Buffer.alloc(0)],
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      status: exitCode,
      signal: null
    })
    expect(Buffer.isBuffer(result.stdout)).toBe(true)
    expect(Buffer.isBuffer(result.stderr)).toBe(true)
    expect(result.output[0]).toBe(result.stdout)
    expect(result.output[1]).toBe(result.stderr)
  })

  it('collects all PTY chunks in arrival order into stdout and leaves stderr empty', async () => {
    const process = createProcessMock()
    const completed = finishProcessExecution(Promise.resolve(process.child))
    await Promise.resolve()
    const chunks = ['stdout\r\n', 'stderr from the PTY\r\n', 'café 🐧', '\x1b[0m']
    chunks.forEach(process.data)
    process.exit(0)

    const result = await completed
    expect(result.stdout).toEqual(Buffer.from(chunks.join('')))
    expect(result.stderr).toEqual(Buffer.alloc(0))
  })

  it('uses the legacy fallback when the process has no pid', async () => {
    const process = createProcessMock()
    Object.defineProperty(process.child, 'pid', { value: undefined })
    const completed = finishProcessExecution(Promise.resolve(process.child))
    await Promise.resolve()
    process.exit(0)
    expect((await completed).pid).toBe(-1)
  })

  it('preserves the null signal mapping even when node-pty reports a signal', async () => {
    const process = createProcessMock()
    const completed = finishProcessExecution(Promise.resolve(process.child))
    await Promise.resolve()
    // The shared mock's exit helper supplies only exitCode; deliver the full PTY event here.
    jest.mocked(process.child.onExit).mock.calls[0][0]({ exitCode: 143, signal: 15 })
    const result = await completed
    expect(result.status).toBe(143)
    expect(result.signal).toBeNull()
  })

  it.each([
    ['default', undefined, BITBAKE_TIMEOUT],
    ['explicit', 1250, 1250]
  ] as const)('uses the %s timeout and default termination', async (_name, timeout, duration) => {
    const process = createProcessMock()
    const completed = timeout === undefined
      ? finishProcessExecution(Promise.resolve(process.child))
      : finishProcessExecution(Promise.resolve(process.child), undefined, timeout)
    await Promise.resolve()

    await jest.advanceTimersByTimeAsync(duration - 1)
    expect(process.child.kill).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    expect(process.child.kill).toHaveBeenCalledWith()
    expect(logger.error).toHaveBeenCalledWith(`Process 123 timed out after ${duration}ms`)

    process.exit(9)
    expect((await completed).status).toBe(9)
  })

  it('preserves an explicitly supplied zero timeout', async () => {
    const process = createProcessMock()
    const completed = finishProcessExecution(Promise.resolve(process.child), undefined, 0)
    await Promise.resolve()
    expect(process.child.kill).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    process.exit(0)
    await completed
  })

  it('starts its timeout after the spawn promise resolves and subscriptions are installed', async () => {
    const process = createProcessMock()
    let spawned!: (child: IPty) => void
    const queued = new Promise<IPty>(resolve => { spawned = resolve })
    const completed = finishProcessExecution(queued, undefined, 100)
    await jest.advanceTimersByTimeAsync(BITBAKE_TIMEOUT)
    expect(jest.getTimerCount()).toBe(0)
    expect(process.child.onData).not.toHaveBeenCalled()
    expect(process.child.onExit).not.toHaveBeenCalled()

    const setTimer = jest.spyOn(global, 'setTimeout')
    spawned(process.child)
    await Promise.resolve()
    expect(process.child.onData).toHaveBeenCalledTimes(1)
    expect(process.child.onExit).toHaveBeenCalledTimes(1)
    expect(jest.mocked(process.child.onExit).mock.invocationCallOrder[0])
      .toBeLessThan(setTimer.mock.invocationCallOrder[0])
    await jest.advanceTimersByTimeAsync(99)
    expect(process.child.kill).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    process.exit(0)
    await completed
  })

  it.each([undefined, 25])('invokes a custom termination callback with timeout %s', async timeout => {
    const process = createProcessMock()
    const terminate = jest.fn<Promise<void>, [IPty]>(async () => { process.exit(2) })
    const completed = finishProcessExecution(Promise.resolve(process.child), terminate, timeout)
    await Promise.resolve()
    await jest.advanceTimersByTimeAsync(timeout ?? BITBAKE_TIMEOUT)

    expect(terminate).toHaveBeenCalledTimes(1)
    expect(terminate).toHaveBeenCalledWith(process.child)
    expect(process.child.kill).not.toHaveBeenCalled()
    expect((await completed).status).toBe(2)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('keeps waiting for exit and collecting output when termination does not produce an exit', async () => {
    const process = createProcessMock()
    const terminate = jest.fn(async () => {})
    const completed = finishProcessExecution(Promise.resolve(process.child), terminate, 10)
    const settled = jest.fn()
    void completed.then(settled)
    await Promise.resolve()
    process.data('before ')
    await jest.advanceTimersByTimeAsync(10)
    expect(terminate).toHaveBeenCalledTimes(1)
    expect(settled).not.toHaveBeenCalled()
    process.data('after timeout')
    process.exit(3)
    expect((await completed).stdout.toString()).toBe('before after timeout')
  })

  it('clears its timer on natural exit without clearing unrelated timers', async () => {
    const unrelated = jest.fn()
    setTimeout(unrelated, 50)
    const process = createProcessMock()
    const terminate = jest.fn(async () => {})
    const completed = finishProcessExecution(Promise.resolve(process.child), terminate, 25)
    await Promise.resolve()
    expect(jest.getTimerCount()).toBe(2)
    process.exit(0)
    await completed
    expect(jest.getTimerCount()).toBe(1)
    await jest.advanceTimersByTimeAsync(BITBAKE_TIMEOUT)
    expect(terminate).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
    expect(unrelated).toHaveBeenCalledTimes(1)
  })

  it.each(['natural exit', 'timeout'])('disposes only its own subscriptions after %s', async outcome => {
    const process = createProcessMock()
    const frontendData = jest.fn()
    const frontendExit = jest.fn()
    const frontendDataSubscription = process.child.onData(frontendData)
    const frontendExitSubscription = process.child.onExit(frontendExit)
    const frontendDataDispose = jest.spyOn(frontendDataSubscription, 'dispose')
    const frontendExitDispose = jest.spyOn(frontendExitSubscription, 'dispose')
    const completed = finishProcessExecution(Promise.resolve(process.child), undefined, 10)
    await Promise.resolve()
    const dataSubscription = jest.mocked(process.child.onData).mock.results[1].value as IDisposable
    const exitSubscription = jest.mocked(process.child.onExit).mock.results[1].value as IDisposable
    const dataDispose = jest.spyOn(dataSubscription, 'dispose')
    const exitDispose = jest.spyOn(exitSubscription, 'dispose')
    if (outcome === 'timeout') {
      await jest.advanceTimersByTimeAsync(10)
      expect(dataDispose).not.toHaveBeenCalled()
      expect(exitDispose).not.toHaveBeenCalled()
    }
    process.data('captured')
    process.exit(0)
    const result = await completed

    expect(dataDispose).toHaveBeenCalledTimes(1)
    expect(exitDispose).toHaveBeenCalledTimes(1)
    expect(frontendDataDispose).not.toHaveBeenCalled()
    expect(frontendExitDispose).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
    process.data('frontend still listening')
    process.exit(7)
    expect(frontendData.mock.calls).toEqual([['captured'], ['frontend still listening']])
    expect(frontendExit.mock.calls).toEqual([[{ exitCode: 0 }], [{ exitCode: 7 }]])
    expect(dataDispose).toHaveBeenCalledTimes(1)
    expect(exitDispose).toHaveBeenCalledTimes(1)
    expect(result.stdout.toString()).toBe('captured')
    expect(result.status).toBe(0)
    frontendDataSubscription.dispose()
    frontendExitSubscription.dispose()
  })
})

function deferred<T> (): { promise: Promise<T>, resolve: (value: T) => void, reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('finishProcessExecution deferred lifecycle', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.mocked(vscode.CancellationError).mockImplementation(() => new Error('Canceled'))
    jest.spyOn(logger, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    expect(jest.getTimerCount()).toBe(0)
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  function run (options: ProcessExecutionOptions = {}) {
    const process = createProcessMock()
    const startup = deferred<IPty>()
    let cancel!: KillProcessFunction
    let token!: vscode.CancellationToken
    const completed = finishProcessExecution((attach, cancelProcess, startupToken) => {
      cancel = cancelProcess
      token = startupToken
      attach(process.child)
      return startup.promise
    }, options)
    return { ...process, startup, completed, cancel, token }
  }

  it.each(['rejection', 'exception'])('propagates deferred startup %s', async mode => {
    const error = new Error('startup failed')
    const completed = finishProcessExecution(() => {
      if (mode === 'exception') { throw error }
      return Promise.reject(error)
    })
    await expect(completed).rejects.toBe(error)
  })

  it('captures early chunks in order and waits for startup validation after early exit', async () => {
    const process = run()
    const settled = jest.fn()
    void process.completed.then(settled)
    expect(process.child.onExit).toHaveBeenCalledTimes(1)
    expect(process.child.onData).toHaveBeenCalledTimes(1)
    process.data('early ')
    process.data('café 🐧')
    process.exit(7)
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    process.startup.resolve(process.child)
    const result = await process.completed
    expect(result).toStrictEqual({
      pid: 123, output: [Buffer.from('early café 🐧'), Buffer.alloc(0)],
      stdout: Buffer.from('early café 🐧'), stderr: Buffer.alloc(0), status: 7, signal: null, outcome: 'exited'
    })
    process.exit(0)
    expect(settled).toHaveBeenCalledTimes(1)
  })

  it('rejects late startup failure after observed exit instead of false success', async () => {
    const process = run()
    process.exit(0)
    const error = new Error('late startup failure')
    process.startup.reject(error)
    await expect(process.completed).rejects.toBe(error)
    expect(process.child.kill).not.toHaveBeenCalled()
  })

  it.each(['missing', 'duplicate', 'mismatched'])('rejects %s attachment and accounts for every acquired child', async mode => {
    const first = createProcessMock()
    const second = createProcessMock()
    const completed = finishProcessExecution(async attach => {
      if (mode !== 'missing') { attach(first.child) }
      if (mode === 'duplicate') { attach(second.child) }
      return mode === 'mismatched' ? second.child : first.child
    })
    const rejected = expect(completed).rejects.toThrow(mode === 'missing' ? 'did not attach' : mode === 'duplicate' ? 'more than once' : 'different child')
    await jest.advanceTimersByTimeAsync(0)
    expect(first.child.kill).toHaveBeenCalledTimes(1)
    if (mode !== 'missing') { expect(second.child.kill).toHaveBeenCalledTimes(1) }
    first.exit(0)
    second.exit(0)
    await rejected
  })

  it('rejects a repeated attachment of the same child and terminates only once', async () => {
    const process = createProcessMock()
    const completed = finishProcessExecution(async attach => {
      attach(process.child)
      attach(process.child)
      return process.child
    })
    const rejected = expect(completed).rejects.toThrow('more than once')
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    process.exit(0)
    await rejected
  })

  it.each(['cancel', 'timeout'])('handles %s before attachment and terminates late acquisition', async mode => {
    const process = createProcessMock()
    const startup = deferred<IPty>()
    let attach!: (child: IPty) => void
    let token!: vscode.CancellationToken
    const completed = finishProcessExecution((acquire, _cancel, ownedToken) => {
      attach = acquire
      token = ownedToken
      // Queued frontends cancel before any child exists by rejecting startup.
      if (mode === 'cancel') { startup.reject(new vscode.CancellationError()) }
      return startup.promise
    }, { timeout: 10 })
    const rejected = expect(completed).rejects.toThrow(mode === 'cancel' ? 'Canceled' : 'timed out after 10ms')
    if (mode === 'timeout') { await jest.advanceTimersByTimeAsync(10) }
    await rejected
    expect(token.isCancellationRequested).toBe(true)
    expect(process.child.kill).not.toHaveBeenCalled()
    attach(process.child)
    startup.resolve(process.child)
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    process.exit(0)
  })

  it('bounds a late child that never produces an exit', async () => {
    const process = createProcessMock()
    const startup = deferred<IPty>()
    const completed = finishProcessExecution(() => startup.promise, { timeout: 1 })
    const rejected = expect(completed).rejects.toThrow('timed out')
    await jest.advanceTimersByTimeAsync(1)
    await rejected
    startup.resolve(process.child)
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Late process cleanup failed: Error: Process exit was not observed'))
    process.exit(0)
  })

  it('collects ordinary output without requesting an interaction', async () => {
    const interaction = jest.fn(() => undefined)
    const process = run({ interaction })
    process.startup.resolve(process.child)
    process.data('one')
    process.data('two')
    process.exit(0)
    expect((await process.completed).stdout.toString()).toBe('onetwo')
    expect(interaction.mock.calls).toEqual([['one'], ['two']])
    expect(process.child.write).not.toHaveBeenCalled()
  })

  it('preserves recognizer state across chunks and serializes sequential interactions', async () => {
    let buffer = ''
    const tokens: vscode.CancellationToken[] = []
    const interaction = jest.fn((data: string) => {
      buffer += data
      if (!buffer.endsWith('?')) { return undefined }
      buffer = ''
      return async (token: vscode.CancellationToken) => {
        tokens.push(token)
        return { input: 'answer\r\n' }
      }
    })
    const process = run({ interaction })
    process.startup.resolve(process.child)
    process.data('first')
    process.data('?')
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.write).toHaveBeenCalledTimes(1)
    process.data('second?')
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.write).toHaveBeenCalledTimes(2)
    expect(tokens[0]).not.toBe(tokens[1])
    expect(interaction.mock.calls).toEqual([['first'], ['?'], ['second?']])
    process.exit(0)
    await process.completed
  })

  it.each(['', 'abc', '\r\n', '0\x00é'])('writes the exact reply bytes %j', async input => {
    const process = run({ interaction: () => async () => ({ input }) })
    process.startup.resolve(process.child)
    process.data('prompt')
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.write).toHaveBeenCalledTimes(1)
    expect(process.child.write).toHaveBeenCalledWith(input)
    process.exit(0)
    expect((await process.completed).outcome).toBe('exited')
  })

  it.each([0, 9])('retains explicit refusal after subsequent output, cancellation and exit %s', async status => {
    const process = run({ interaction: data => data === '?' ? async () => ({ input: 'no', refused: true }) : undefined })
    process.startup.resolve(process.child)
    process.data('?')
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.write).toHaveBeenCalledWith('no')
    expect(process.child.kill).not.toHaveBeenCalled()
    process.data('refused')
    const cancelling = process.cancel(process.child)
    process.exit(status)
    const result = await process.completed
    await cancelling
    expect(result.outcome).toBe('refused')
    expect(result.status).toBe(status)
  })

  it('treats an undefined reply as cancellation, without writing or synthesizing exit', async () => {
    const process = run({ interaction: () => async () => undefined })
    process.startup.resolve(process.child)
    const settled = jest.fn()
    void process.completed.then(settled)
    process.data('?')
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    expect(process.child.write).not.toHaveBeenCalled()
    expect(settled).not.toHaveBeenCalled()
    process.exit(5)
    expect(await process.completed).toMatchObject({ outcome: 'cancelled', status: 5 })
  })

  it('captures output and recognizes chunks during a pending interaction without opening another dialog', async () => {
    const reply = deferred<ProcessReply>()
    const respond = jest.fn(() => reply.promise)
    const recognize = jest.fn((data: string) => data === '?' ? respond : undefined)
    const process = run({ interaction: recognize })
    process.startup.resolve(process.child)
    process.data('?')
    process.data('background output')
    expect(respond).toHaveBeenCalledTimes(1)
    expect(recognize.mock.calls).toEqual([['?'], ['background output']])
    reply.resolve({ input: 'yes' })
    await jest.advanceTimersByTimeAsync(0)
    process.exit(0)
    expect((await process.completed).stdout.toString()).toBe('?background output')
  })

  it('rejects overlapping prompts rather than queueing or invoking a second interaction', async () => {
    const first = deferred<ProcessReply>()
    const respond = jest.fn(() => first.promise)
    const process = run({ interaction: () => respond })
    const rejected = expect(process.completed).rejects.toThrow('Overlapping process interactions')
    process.startup.resolve(process.child)
    process.data('first?')
    const token = respond.mock.calls[0] as unknown as [vscode.CancellationToken]
    process.data('second?')
    expect(respond).toHaveBeenCalledTimes(1)
    expect(token[0].isCancellationRequested).toBe(true)
    first.resolve({ input: 'stale' })
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.write).not.toHaveBeenCalled()
    process.exit(0)
    await rejected
  })

  it.each(['recognizer', 'invocation', 'rejection', 'write'])('preserves the original %s failure and observes termination exit', async point => {
    const failure = new Error(point + ' failed')
    const process = run({ interaction: () => {
      if (point === 'recognizer') { throw failure }
      return () => {
        if (point === 'invocation') { throw failure }
        return point === 'rejection' ? Promise.reject(failure) : Promise.resolve({ input: 'reply' })
      }
    } })
    if (point === 'write') { jest.mocked(process.child.write).mockImplementation(() => { throw failure }) }
    const rejected = expect(process.completed).rejects.toBe(failure)
    process.startup.resolve(process.child)
    process.data('?')
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    process.exit(0)
    await rejected
  })

  it.each(['resolve', 'reject'])('invalidates a pending interaction on exit and ignores late %s', async mode => {
    const reply = deferred<ProcessReply>()
    let token!: vscode.CancellationToken
    const process = run({ interaction: () => pendingToken => { token = pendingToken; return reply.promise } })
    process.startup.resolve(process.child)
    process.data('?')
    process.exit(0)
    expect(token.isCancellationRequested).toBe(true)
    expect((await process.completed).outcome).toBe('exited')
    if (mode === 'resolve') { reply.resolve({ input: 'late' }) } else { reply.reject(new Error('late rejection')) }
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.write).not.toHaveBeenCalled()
    expect(process.child.kill).not.toHaveBeenCalled()
  })

  it.each(['startup', 'interaction'])('serializes duplicate cancellation during %s and ignores late rejection', async phase => {
    const reply = deferred<ProcessReply>()
    let token!: vscode.CancellationToken
    const process = run({ interaction: () => pendingToken => { token = pendingToken; return reply.promise } })
    if (phase === 'interaction') {
      process.startup.resolve(process.child)
      process.data('?')
    }
    const cancellations = [process.cancel(process.child), process.cancel(process.child), process.cancel(process.child)]
    expect(process.token.isCancellationRequested).toBe(true)
    if (phase === 'interaction') { expect(token.isCancellationRequested).toBe(true) }
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    reply.reject(new Error('stale rejection'))
    // Startup mode never invokes the interaction, so consume the test-owned rejection.
    if (phase === 'startup') { void reply.promise.catch(() => {}) }
    process.startup.resolve(process.child)
    process.exit(0)
    expect((await process.completed).outcome).toBe('cancelled')
    await Promise.all(cancellations)
    expect(process.child.write).not.toHaveBeenCalled()
    await process.cancel(process.child)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
  })

  it.each(['startup', 'interaction'])('uses a total timeout that includes %s', async phase => {
    const reply = deferred<ProcessReply>()
    const process = run({ timeout: 50, interaction: () => () => reply.promise })
    const rejected = expect(process.completed).rejects.toThrow('timed out after 50ms')
    await jest.advanceTimersByTimeAsync(30)
    if (phase === 'interaction') {
      process.startup.resolve(process.child)
      process.data('?')
    }
    await jest.advanceTimersByTimeAsync(19)
    expect(process.child.kill).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    expect(process.token.isCancellationRequested).toBe(true)
    reply.resolve({ input: 'too late' })
    process.startup.resolve(process.child)
    process.exit(0)
    await rejected
    expect(process.child.write).not.toHaveBeenCalled()
  })

  it('uses the default timeout before deferred startup and preserves explicit zero', async () => {
    for (const timeout of [undefined, 0]) {
      const startup = deferred<IPty>()
      const completed = finishProcessExecution(() => startup.promise, { timeout })
      const rejected = expect(completed).rejects.toThrow('timed out after ' + (timeout ?? BITBAKE_TIMEOUT) + 'ms')
      await jest.advanceTimersByTimeAsync(timeout ?? BITBAKE_TIMEOUT)
      await rejected
      startup.reject(new Error('late failure'))
      await jest.advanceTimersByTimeAsync(0)
    }
  })

  it.each(['no exit', 'kill throws', 'kill rejects', 'kill never settles'])('bounds termination when %s', async mode => {
    const process = run()
    process.startup.resolve(process.child)
    const failure = new Error('termination failed')
    if (mode === 'kill throws') { jest.mocked(process.child.kill).mockImplementation(() => { throw failure }) }
    if (mode === 'kill rejects') { jest.mocked(process.child.kill).mockImplementation(() => Promise.reject(failure)) }
    if (mode === 'kill never settles') { jest.mocked(process.child.kill).mockImplementation(() => new Promise(() => {})) }
    const settled = jest.fn()
    void process.completed.then(settled, () => {})
    const rejected = mode.startsWith('kill ') && mode !== 'kill never settles'
      ? expect(process.completed).rejects.toBe(failure)
      : expect(process.completed).rejects.toThrow('exit was not observed within 30000ms')
    const cancelling = process.cancel(process.child)
    await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT - 1)
    expect(settled).not.toHaveBeenCalled()
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1)
    await rejected
    await cancelling
    process.exit(0)
    expect(settled).not.toHaveBeenCalled()
  })

  it('bounds termination even if exit is observed but startup never settles', async () => {
    const process = run()
    const rejected = expect(process.completed).rejects.toThrow('startup did not settle within 30000ms')
    const cancelling = process.cancel(process.child)
    process.exit(0)
    await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT)
    await rejected
    await cancelling
    process.startup.resolve(process.child)
    await jest.advanceTimersByTimeAsync(0)
  })

  it('keeps timeout as the primary failure if termination also fails', async () => {
    const process = run({ timeout: 1 })
    process.startup.resolve(process.child)
    jest.mocked(process.child.kill).mockImplementation(() => { throw new Error('secondary kill failure') })
    const rejected = expect(process.completed).rejects.toThrow('timed out after 1ms')
    await jest.advanceTimersByTimeAsync(1)
    process.exit(0)
    await rejected
  })

  it.each(['data', 'exit'])('owns acquired children despite partial %s attachment failure without throwing through spawn', async point => {
    const process = createProcessMock()
    const error = new Error('attachment failed')
    const register = point === 'data' ? process.child.onData : process.child.onExit
    jest.mocked(register).mockImplementationOnce(() => { throw error })
    const completed = finishProcessExecution(async attach => {
      expect(() => { attach(process.child) }).not.toThrow()
      expect(process.child.kill).not.toHaveBeenCalled()
      return process.child
    })
    const rejected = expect(completed).rejects.toBe(error)
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    process.exit(0)
    if (point === 'exit') { await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT) }
    await rejected
  })

  it('disposes only owned listeners and timers, ignoring throwing disposers', async () => {
    const process = run()
    const unrelatedData = jest.fn()
    const unrelatedExit = jest.fn()
    const data = process.child.onData(unrelatedData)
    const exit = process.child.onExit(unrelatedExit)
    const ownedData = jest.mocked(process.child.onData).mock.results[0].value as IDisposable
    const ownedExit = jest.mocked(process.child.onExit).mock.results[0].value as IDisposable
    const disposeData = jest.spyOn(ownedData, 'dispose')
    const disposeExit = jest.spyOn(ownedExit, 'dispose')
    disposeExit.mockImplementation(() => { throw new Error('dispose failed') })
    const unrelatedTimer = setTimeout(() => {}, 99)
    process.startup.resolve(process.child)
    process.data('captured')
    process.exit(0)
    const result = await process.completed
    expect(result.outcome).toBe('exited')
    expect(disposeData).toHaveBeenCalledTimes(1)
    expect(disposeExit).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(1)
    process.data('after completion')
    process.exit(9)
    expect(unrelatedData.mock.calls).toEqual([['captured'], ['after completion']])
    expect(unrelatedExit).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('dispose failed'))
    data.dispose()
    exit.dispose()
    clearTimeout(unrelatedTimer)
  })
  it('rejects a write failure even if the write synchronously observes exit first', async () => {
    const error = new Error('write failed after exit')
    const process = run({ interaction: () => async () => ({ input: 'reply' }) })
    process.startup.resolve(process.child)
    jest.mocked(process.child.write).mockImplementation(() => {
      process.exit(0)
      throw error
    })
    const rejected = expect(process.completed).rejects.toBe(error)
    process.data('?')
    await rejected
    expect(process.child.kill).not.toHaveBeenCalled()
  })

  it.each(['throw', 'reject', 'never settle'])('bounds termination that observes exit then %s', async mode => {
    const error = new Error('termination failed after exit')
    const process = run()
    process.startup.resolve(process.child)
    jest.mocked(process.child.kill).mockImplementation(() => {
      process.exit(0)
      if (mode === 'throw') { throw error }
      if (mode === 'reject') { return Promise.reject(error) }
      return new Promise(() => {})
    })
    const rejected = mode === 'never settle'
      ? expect(process.completed).rejects.toThrow('termination did not settle within 30000ms')
      : expect(process.completed).rejects.toBe(error)
    const cancelling = process.cancel(process.child)
    if (mode === 'never settle') { await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT) }
    await rejected
    await cancelling
  })

  it('preserves a recognizer exception after reentrant observed exit', async () => {
    const error = new Error('recognition failed')
    const process = run({ interaction: () => {
      process.exit(0)
      throw error
    } })
    process.startup.resolve(process.child)
    // Settle startup before invoking the reentrant callback.
    await jest.advanceTimersByTimeAsync(0)
    const rejected = expect(process.completed).rejects.toBe(error)
    process.data('?')
    await rejected
  })

  it('ignores a termination rejection arriving after the grace deadline without restarting timers', async () => {
    const process = run()
    const kill = deferred<void>()
    jest.mocked(process.child.kill).mockImplementation(() => kill.promise)
    process.startup.resolve(process.child)
    const rejected = expect(process.completed).rejects.toThrow('exit was not observed')
    const cancelling = process.cancel(process.child)
    await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT)
    await rejected
    await cancelling
    kill.reject(new Error('late termination rejection'))
    await jest.advanceTimersByTimeAsync(0)
    expect(logger.error).toHaveBeenCalledWith('Late process termination failed: Error: late termination rejection')
    expect(jest.getTimerCount()).toBe(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    process.exit(0)
  })

  it('does not extend the termination grace period for repeated cancellation', async () => {
    const process = run()
    process.startup.resolve(process.child)
    const rejected = expect(process.completed).rejects.toThrow('exit was not observed')
    const first = process.cancel(process.child)
    await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT - 1)
    const second = process.cancel(process.child)
    await jest.advanceTimersByTimeAsync(1)
    await rejected
    await Promise.all([first, second])
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    process.exit(0)
  })

  it.each(['exit', 'cancel', 'timeout'])('invalidates an already fulfilled reply before its continuation on %s', async mode => {
    const reply = deferred<ProcessReply>()
    const process = run({ timeout: 1, interaction: () => () => reply.promise })
    process.startup.resolve(process.child)
    process.data('?')
    let cancelling: Promise<void> | undefined
    let rejected: Promise<void> | undefined
    if (mode === 'timeout') {
      rejected = expect(process.completed).rejects.toThrow('timed out')
      // Queue timeout before the reply continuation without running microtasks yet.
      jest.advanceTimersByTime(1)
    }
    reply.resolve({ input: 'stale' })
    if (mode === 'exit') { process.exit(0) }
    if (mode === 'cancel') { cancelling = process.cancel(process.child) }
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.write).not.toHaveBeenCalled()
    if (mode !== 'exit') { process.exit(0) }
    if (rejected !== undefined) { await rejected } else {
      expect((await process.completed).outcome).toBe(mode === 'exit' ? 'exited' : 'cancelled')
    }
    await cancelling
  })

  it.each([0, 3])('waits for actual exit %s after explicit refusal without requesting termination', async status => {
    const process = run({ interaction: () => async () => ({ input: 'no', refused: true }) })
    process.startup.resolve(process.child)
    process.data('?')
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).not.toHaveBeenCalled()
    process.exit(status)
    expect(await process.completed).toMatchObject({ outcome: 'refused', status })
  })

  it('terminates after startup rejection with an acquired child and keeps the original cause', async () => {
    const process = run()
    const error = new Error('startup failed after attach')
    const rejected = expect(process.completed).rejects.toBe(error)
    jest.mocked(process.child.kill).mockImplementation(() => { throw new Error('secondary termination failure') })
    process.startup.reject(error)
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    process.exit(0)
    await rejected
  })

  it('disposes the startup and interaction cancellation sources that it owns', async () => {
    const dispose = jest.spyOn(vscode.CancellationTokenSource.prototype, 'dispose')
    const reply = deferred<ProcessReply>()
    let token!: vscode.CancellationToken
    const process = run({ interaction: () => pendingToken => { token = pendingToken; return reply.promise } })
    process.startup.resolve(process.child)
    process.data('?')
    const cancelled = jest.fn()
    const listener = token.onCancellationRequested(cancelled)
    process.exit(0)
    await process.completed
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect(dispose).toHaveBeenCalledTimes(2)
    reply.resolve({ input: 'late' })
    await jest.advanceTimersByTimeAsync(0)
    expect(dispose).toHaveBeenCalledTimes(2)
    listener.dispose()
  })

  it('accounts for a child first disclosed by cancellation when startup never settles', async () => {
    const process = createProcessMock()
    let cancel!: KillProcessFunction
    const completed = finishProcessExecution((_attach, cancelProcess) => {
      cancel = cancelProcess
      return new Promise(() => {})
    })
    const rejected = expect(completed).rejects.toThrow('startup did not settle')
    const cancelling = cancel(process.child)
    expect(process.child.onExit).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    process.exit(0)
    await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT)
    await rejected
    await cancelling
  })


  it.each(['exit', 'cancel', 'timeout'])('R1 F01 does not invoke a response invalidated by reentrant %s during recognition', async transition => {
    const dispose = jest.spyOn(vscode.CancellationTokenSource.prototype, 'dispose')
    const respond = jest.fn(async () => ({ input: 'invalid' }))
    let cancelling: Promise<void> | undefined
    const process = run({ timeout: 1, interaction: () => {
      if (transition === 'exit') { process.exit(0) }
      if (transition === 'cancel') { cancelling = process.cancel(process.child) }
      if (transition === 'timeout') { jest.advanceTimersByTime(1) }
      return respond
    } })
    process.startup.resolve(process.child)
    await jest.advanceTimersByTimeAsync(0)
    const rejected = transition === 'timeout' ? expect(process.completed).rejects.toThrow('timed out after 1ms') : undefined
    process.data('?')
    await jest.advanceTimersByTimeAsync(0)
    if (transition !== 'exit') { process.exit(0) }
    if (rejected !== undefined) { await rejected } else {
      expect((await process.completed).outcome).toBe(transition === 'exit' ? 'exited' : 'cancelled')
    }
    await cancelling
    expect(respond).not.toHaveBeenCalled()
    expect(process.child.write).not.toHaveBeenCalled()
    // Only the startup source is needed; no invalid interaction source is allocated.
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('R1 F01 rejects reentrant data recognition before either response can own an interaction', async () => {
    const dispose = jest.spyOn(vscode.CancellationTokenSource.prototype, 'dispose')
    const respond = jest.fn(async () => ({ input: 'invalid' }))
    const recognize = jest.fn((data: string) => {
      if (data === 'outer?') { process.data('inner?') }
      return respond
    })
    const process = run({ interaction: recognize })
    const rejected = expect(process.completed).rejects.toThrow('Overlapping process interactions')
    process.startup.resolve(process.child)
    process.data('outer?')
    await jest.advanceTimersByTimeAsync(0)
    process.exit(0)
    await rejected
    expect(respond).not.toHaveBeenCalled()
    expect(recognize.mock.calls).toEqual([['outer?'], ['inner?']])
    expect(process.child.write).not.toHaveBeenCalled()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it.each(['exit first', 'rejection first', 'missing exit'])('R1 F02 completes late startup rejection cleanup with %s', async order => {
    const process = createProcessMock()
    const startup = deferred<IPty>()
    let attach!: (child: IPty) => void
    let cancel!: KillProcessFunction
    const completed = finishProcessExecution((acquire, cancelProcess) => {
      attach = acquire
      cancel = cancelProcess
      return startup.promise
    }, { timeout: 1 })
    const result = completed.catch(error => error)
    const settlement = jest.fn()
    void completed.then(settlement, settlement)
    await jest.advanceTimersByTimeAsync(1)
    const primary = await result
    expect(primary.message).toBe('Process timed out after 1ms')
    const cancelling = cancel(process.child)
    attach(process.child)
    const cancellationSettled = jest.fn()
    void cancelling.then(cancellationSettled)
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    if (order === 'exit first') { process.exit(0) }
    startup.reject(new Error('late startup rejection'))
    await jest.advanceTimersByTimeAsync(0)
    if (order !== 'exit first') {
      expect(jest.getTimerCount()).toBe(1)
      expect(cancellationSettled).not.toHaveBeenCalled()
    }
    if (order === 'rejection first') { process.exit(0) }
    if (order === 'missing exit') {
      await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT)
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Late process cleanup failed: Error: Process exit was not observed'))
      process.exit(0)
    } else {
      // Assert before waiting: a leaked timer must fail deterministically, not hang Jest.
      expect(jest.getTimerCount()).toBe(0)
      await cancelling
      expect(cancellationSettled).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT)
      expect(logger.error).not.toHaveBeenCalled()
    }
    expect(jest.getTimerCount()).toBe(0)
    expect(await result).toBe(primary)
    expect(settlement).toHaveBeenCalledTimes(1)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
  })

  it.each(['no exit', 'kill throws', 'kill rejects'])('R1 F03 permits a bounded explicit retry after completed termination with %s', async mode => {
    const process = run({ timeout: 1 })
    const result = process.completed.catch(error => error)
    const settlement = jest.fn()
    void process.completed.then(settlement, settlement)
    process.startup.resolve(process.child)
    if (mode === 'kill throws') { jest.mocked(process.child.kill).mockImplementationOnce(() => { throw new Error('kill failed') }) }
    if (mode === 'kill rejects') { jest.mocked(process.child.kill).mockImplementationOnce(() => Promise.reject(new Error('kill failed'))) }
    const exitSubscription = jest.mocked(process.child.onExit).mock.results[0].value as IDisposable
    const exitDispose = jest.spyOn(exitSubscription, 'dispose')
    const dataSubscription = jest.mocked(process.child.onData).mock.results[0].value as IDisposable
    const dataDispose = jest.spyOn(dataSubscription, 'dispose')
    await jest.advanceTimersByTimeAsync(1 + BITBAKE_EXIT_TIMEOUT)
    const primary = await result
    expect(primary.message).toBe('Process timed out after 1ms')
    expect(jest.getTimerCount()).toBe(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    const retried = jest.fn()
    const retries = [process.cancel(process.child), process.cancel(process.child), process.cancel(process.child)]
    void retries[0].then(retried)
    await jest.advanceTimersByTimeAsync(0)
    const killCount = jest.mocked(process.child.kill).mock.calls.length
    if (killCount !== 2) { process.exit(0) } // Drain resources before reporting RED.
    expect(killCount).toBe(2)
    expect(dataDispose).toHaveBeenCalledTimes(1)
    expect(exitDispose).not.toHaveBeenCalled()
    expect(retried).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(1)
    await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT - 1)
    expect(retried).not.toHaveBeenCalled()
    expect(process.child.kill).toHaveBeenCalledTimes(2)
    await jest.advanceTimersByTimeAsync(1)
    await Promise.all(retries)
    expect(retried).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
    expect(await result).toBe(primary)
    expect(settlement).toHaveBeenCalledTimes(1)
    // A real late exit closes the retained guard; future explicit cancellation is inert.
    process.exit(0)
    expect(exitDispose).toHaveBeenCalledTimes(1)
    await process.cancel(process.child)
    expect(process.child.kill).toHaveBeenCalledTimes(2)
  })

  it.each(['resolve', 'reject'])('R1 F03 does not retry pending termination after its grace expires, then allows explicit retry on %s', async mode => {
    const process = run()
    const kill = deferred<void>()
    jest.mocked(process.child.kill).mockImplementationOnce(() => kill.promise)
    process.startup.resolve(process.child)
    const rejected = expect(process.completed).rejects.toThrow('exit was not observed')
    const first = process.cancel(process.child)
    await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT)
    await rejected
    await first
    await Promise.all([process.cancel(process.child), process.cancel(process.child)])
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
    if (mode === 'resolve') { kill.resolve() } else { kill.reject(new Error('late kill failure')) }
    await jest.advanceTimersByTimeAsync(0)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
    const retry = process.cancel(process.child)
    await jest.advanceTimersByTimeAsync(0)
    const killCount = jest.mocked(process.child.kill).mock.calls.length
    process.exit(0)
    await retry
    expect(killCount).toBe(2)
    expect(jest.getTimerCount()).toBe(0)
  })

  it.each(['before request', 'before kill continuation'])('R1 F03 guards exit observed %s after the original grace deadline', async when => {
    const process = run()
    process.startup.resolve(process.child)
    const rejected = expect(process.completed).rejects.toThrow('exit was not observed')
    const first = process.cancel(process.child)
    await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT)
    await rejected
    await first
    if (when === 'before request') { process.exit(0) }
    const retry = process.cancel(process.child)
    if (when === 'before kill continuation') { process.exit(0) }
    await retry
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('R1 F03 refuses unsafe retries when the exit observer could not be attached', async () => {
    const child = createProcessMock()
    const error = new Error('exit observer failed')
    jest.mocked(child.child.onExit).mockImplementationOnce(() => { throw error })
    let cancel!: KillProcessFunction
    const completed = finishProcessExecution(async (attach, cancelProcess) => {
      cancel = cancelProcess
      attach(child.child)
      return child.child
    })
    const rejected = expect(completed).rejects.toBe(error)
    await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT)
    await rejected
    // node-pty cannot replay an exit that happened while observation was unavailable.
    child.exit(0)
    await cancel(child.child)
    expect(child.child.kill).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
    expect(logger.error).toHaveBeenCalledWith('Cannot retry process termination without continuous exit observation')
  })


  it('R1 F01 permits reentrant ordinary output while reserving response ownership', async () => {
    const respond = jest.fn(async () => ({ input: 'valid' }))
    const recognize = jest.fn((data: string) => {
      if (data !== '?') { return undefined }
      process.data('ordinary output')
      return respond
    })
    const process = run({ interaction: recognize })
    // Consume a possible failure immediately so RED reports the assertion, not an unhandled rejection.
    const result = process.completed.catch(error => error)
    process.startup.resolve(process.child)
    process.data('?')
    await jest.advanceTimersByTimeAsync(0)
    process.exit(0)
    const observed = await result
    expect(observed).toMatchObject({ outcome: 'exited', stdout: Buffer.from('?ordinary output') })
    expect(recognize.mock.calls).toEqual([['?'], ['ordinary output']])
    expect(respond).toHaveBeenCalledTimes(1)
    expect(process.child.write).toHaveBeenCalledWith('valid')
  })

})
