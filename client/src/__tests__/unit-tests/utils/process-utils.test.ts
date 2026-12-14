/* --------------------------------------------------------------------------------------------
 * Copyright (c) 2026 Savoir-faire Linux. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import type { SpawnSyncReturns } from 'child_process'
import type { IDisposable, IPty } from 'node-pty'
import { logger } from '../../../lib/src/utils/OutputLogger'
import { BITBAKE_TIMEOUT, finishProcessExecution } from '../../../utils/ProcessUtils'
import { createProcessMock } from '../../utils/processMock'

jest.mock('vscode')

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
