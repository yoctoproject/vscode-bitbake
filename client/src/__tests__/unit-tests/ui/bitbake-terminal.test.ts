/* --------------------------------------------------------------------------------------------
 * Copyright (c) 2023 Savoir-faire Linux. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import * as vscode from 'vscode'
import { runInNewContext } from 'vm'
import { BitbakePseudoTerminal, BitbakeTerminal } from '../../../ui/BitbakeTerminal'
import { BitBakeSetupDriver } from '../../../driver/BitBakeSetupDriver'
import { type ProcessSpawner } from '../../../utils/ProcessFrontend'
import { BitbakeDriver } from '../../../driver/BitbakeDriver'
import { BITBAKE_EXIT_TIMEOUT, finishProcessExecution, pty, type ProcessExecutionOptions } from '../../../utils/ProcessUtils'
import { createProcessMock } from '../../utils/processMock'
import { logger } from '../../../lib/src/utils/OutputLogger'

jest.mock('vscode', () => ({
  ...jest.requireActual('../../../../../__mocks__/vscode'),
  // Use real, event-delivering tokens without changing the shared VS Code mock.
  CancellationTokenSource: jest.requireActual('vscode-jsonrpc').CancellationTokenSource
}))

function deferred<T> (): { promise: Promise<T>, resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(resolvePromise => { resolve = resolvePromise })
  return { promise, resolve }
}

function cancellationMock (alreadyCancelled = false): {
  token: vscode.CancellationToken
  cancel: (notify?: boolean) => void
  subscribe: jest.Mock
  dispose: jest.Mock
} {
  let cancelled = alreadyCancelled
  const listeners = new Set<(value: unknown) => void>()
  const dispose = jest.fn(() => { listeners.clear() })
  const subscribe = jest.fn((listener: (value: unknown) => void) => {
    listeners.add(listener)
    return { dispose }
  })
  return {
    token: { get isCancellationRequested () { return cancelled }, onCancellationRequested: subscribe },
    cancel: (notify = true) => {
      cancelled = true
      if (notify) { listeners.forEach(listener => { listener(undefined) }) }
    },
    subscribe,
    dispose
  }
}


function executeInteractive (spawn: ProcessSpawner, options?: ProcessExecutionOptions) {
  return finishProcessExecution((attach, cancel, token) => BitbakeTerminal.runProcess(dimensions => {
    const child = spawn(dimensions)
    if ('then' in child) { throw new Error('Test adapter requires synchronous spawn') }
    attach(child)
    return child
  }, 'interactive', { cancel, cancellationToken: token, background: true }), options)
}

// Drain the finite promise chains used by startup/cancellation without timing sleeps.
async function nextTurn (): Promise<void> {
  await new Promise<void>(resolve => { setImmediate(resolve) })
}

async function bounded<T> (promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => { reject(new Error('PTY event was not observed within 5 seconds')) }, 5000)
    })])
  } finally {
    clearTimeout(timer)
  }
}

describe('BitbakeTerminal with the shared VS Code mock', () => {
  let frontend: BitbakePseudoTerminal | undefined

  afterEach(async () => {
    await frontend?.close()
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  it('opens asynchronously to unblock the default driver and releases state on completion', async () => {
    jest.useFakeTimers()
    const process = createProcessMock()
    const spawn = jest.spyOn(pty, 'spawn').mockReturnValue(process.child)
    const open = jest.spyOn(BitbakePseudoTerminal.prototype, 'open')
    const driver = new BitbakeDriver()

    const running = driver.runBitbakeCommand('devtool status', 'Devtool')
    const options = jest.mocked(vscode.window.createTerminal).mock.calls[0][0] as vscode.ExtensionTerminalOptions
    frontend = options.pty as BitbakePseudoTerminal
    expect(frontend.isBusy()).toBe(true)
    expect(open).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()

    await jest.advanceTimersByTimeAsync(0)
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(undefined)
    // Advance the driver's existing lock polling interval after readiness.
    await jest.advanceTimersToNextTimerAsync()
    expect(spawn).toHaveBeenCalledTimes(1)
    await expect(running).resolves.toBe(process.child)
    expect(driver.bitbakeProcess).toBe(process.child)
    expect(driver.bitbakeProcessCommand).toBe('devtool status')
    expect(frontend.isBusy()).toBe(true)

    process.exit(0)
    expect(driver.bitbakeProcess).toBeUndefined()
    expect(driver.bitbakeProcessCommand).toBeUndefined()
    expect(frontend.isBusy()).toBe(false)
    expect(frontend.lastExitCode).toBe(0)
  })
})

describe('BitbakeTerminal process frontend', () => {
  let terminals: Array<{ pty: BitbakePseudoTerminal, show: jest.Mock }>

  beforeEach(() => {
    jest.mocked(vscode.CancellationError).mockImplementation(() => new Error('Canceled'))
    // Exercise the public terminal events with an event-delivering VS Code mock.
    jest.mocked(vscode.EventEmitter).mockImplementation(() => {
      const listeners = new Set<(value: unknown) => void>()
      return {
        fire: jest.fn(value => { listeners.forEach(listener => { listener(value) }) }),
        event: jest.fn(listener => {
          listeners.add(listener)
          return { dispose: () => listeners.delete(listener) }
        }),
        dispose: jest.fn(() => { listeners.clear() })
      }
    })
    terminals = []
    jest.spyOn(vscode.window, 'createTerminal').mockImplementation(options => {
      const terminal = {
        pty: (options as vscode.ExtensionTerminalOptions).pty as BitbakePseudoTerminal,
        show: jest.fn()
      }
      terminals.push(terminal)
      return terminal as unknown as vscode.Terminal
    })
  })

  afterEach(async () => {
    await Promise.all(terminals.map(async terminal => await terminal.pty.close()))
    jest.restoreAllMocks()
  })

  it('attaches synchronous observers before the first post-spawn continuation and outer resolution', async () => {
    const process = createProcessMock()
    let settled = false
    let observed: unknown
    const spawn = jest.fn(() => {
      // node-pty has no replay contract for events emitted before spawn returns.
      process.data('before return')
      queueMicrotask(() => {
        observed = {
          dataListeners: jest.mocked(process.child.onData).mock.calls.length,
          exitListeners: jest.mocked(process.child.onExit).mock.calls.length,
          settled
        }
        process.data('early output')
        process.exit(0)
      })
      return process.child
    })
    const running = BitbakeTerminal.runProcess(spawn, 'sync', { background: true })
    void running.then(() => { settled = true })
    const frontend = terminals[0].pty
    const output = jest.fn()
    frontend.onDidWrite(output)
    frontend.open({ columns: 80, rows: 24 })
    await expect(running).resolves.toBe(process.child)

    expect(observed).toEqual({ dataListeners: 2, exitListeners: 1, settled: false })
    expect(output).toHaveBeenCalledWith('early output')
    expect(output).not.toHaveBeenCalledWith('before return')
    expect(output).toHaveBeenCalledWith(expect.stringContaining('Executing command: sync'))
    expect(frontend.isBusy()).toBe(false)
    // The resize queued during open must not resize an already exited child.
    expect(process.child.resize).not.toHaveBeenCalled()
  })

  it('observes immediate real PTY output and actual exit from a synchronous spawner', async () => {
    const frontend = new BitbakePseudoTerminal()
    const exited = deferred<number>()
    frontend.onDidClose(exited.resolve)
    let child: ReturnType<typeof pty.spawn> | undefined
    const running = frontend.runProcess(() => {
      child = pty.spawn(global.process.execPath, ['-e', 'process.stdout.write("sync-ready")'], { env: global.process.env })
      return child
    }, 'immediate output')
    frontend.open(undefined)
    try {
      await running
      expect(await bounded(exited.promise)).toBe(0)
      expect(frontend.outputDataString).toBe('sync-ready')
      expect(frontend.isBusy()).toBe(false)
    } finally {
      if (child !== undefined && frontend.isBusy()) {
        child.kill()
        await bounded(exited.promise)
      }
      await frontend.close()
    }
  }, 15000)

  it.each(['native', 'foreign-realm'])('preserves %s asynchronous spawning, dimensions and attachment before startup resolution', async kind => {
    const process = createProcessMock()
    const pending = deferred<typeof process.child>()
    const spawn = jest.fn(() => kind === 'native'
      ? pending.promise
      : runInNewContext('Promise.resolve(pending)', { pending: pending.promise }) as Promise<typeof process.child>)
    const running = BitbakeTerminal.runProcess(spawn, 'async', { background: true })
    const frontend = terminals[0].pty
    frontend.open({ columns: 101, rows: 31 })
    await nextTurn()
    expect(spawn).toHaveBeenCalledWith({ columns: 101, rows: 31 })
    expect(frontend.isBusy()).toBe(true)
    expect(process.child.onExit).not.toHaveBeenCalled()
    pending.resolve(process.child)
    await expect(running).resolves.toBe(process.child)
    expect(process.child.onExit).toHaveBeenCalledTimes(1)
    expect(process.child.resize).toHaveBeenLastCalledWith(101, 31)
    process.exit(0)
  })

  it('rejects an already cancelled startup without subscribing or spawning', async () => {
    const cancellation = cancellationMock(true)
    const spawn = jest.fn()
    const running = BitbakeTerminal.runProcess(spawn, 'cancelled', { cancellationToken: cancellation.token })
    await expect(running).rejects.toThrow('Canceled')
    expect(vscode.CancellationError).toHaveBeenCalledTimes(1)
    expect(terminals[0].pty.isBusy()).toBe(false)
    expect(cancellation.subscribe).not.toHaveBeenCalled()
    terminals[0].pty.open(undefined)
    await nextTurn()
    expect(spawn).not.toHaveBeenCalled()
    expect(terminals[0].show).not.toHaveBeenCalled()
  })

  it('cancels during readiness, disposes its subscription and cannot disturb a subsequent reservation', async () => {
    const cancellation = cancellationMock()
    const spawn = jest.fn()
    const cancel = jest.fn()
    const running = BitbakeTerminal.runProcess(spawn, 'queued', { cancellationToken: cancellation.token, cancel })
    const rejected = expect(running).rejects.toThrow('Canceled')
    const frontend = terminals[0].pty
    expect(frontend.isBusy()).toBe(true)
    const staleCancellation = cancellation.subscribe.mock.calls[0][0]
    cancellation.cancel()
    await rejected
    expect(frontend.isBusy()).toBe(false)
    expect(cancellation.dispose).toHaveBeenCalledTimes(1)

    const next = createProcessMock()
    const nextSpawn = jest.fn(() => next.child)
    const nextCancel = jest.fn(async () => {})
    const subsequent = BitbakeTerminal.runProcess(nextSpawn, 'next', { cancel: nextCancel })
    expect(terminals).toHaveLength(1)
    staleCancellation()
    expect(frontend.isBusy()).toBe(true)
    frontend.open(undefined)
    await subsequent
    expect(nextSpawn).toHaveBeenCalledTimes(1)
    expect(spawn).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    staleCancellation()
    await nextTurn()
    expect(nextCancel).not.toHaveBeenCalled()
    expect(next.child.kill).not.toHaveBeenCalled()
    expect(frontend.isBusy()).toBe(true)
    next.exit(0)
  })

  it('checks cancellation at spawn even before deferred token notification', async () => {
    const cancellation = cancellationMock()
    const spawn = jest.fn()
    const running = BitbakeTerminal.runProcess(spawn, 'queued', { cancellationToken: cancellation.token })
    const rejected = expect(running).rejects.toThrow('Canceled')
    terminals[0].pty.open(undefined)
    cancellation.cancel(false)
    await rejected
    expect(spawn).not.toHaveBeenCalled()
    expect(cancellation.dispose).toHaveBeenCalledTimes(1)
    expect(terminals[0].pty.isBusy()).toBe(false)
  })

  it.each(['before readiness', 'after readiness notification'])('cancels managed queued close alone %s', async boundary => {
    const cancellation = cancellationMock()
    const spawn = jest.fn()
    const cancel = jest.fn()
    const frontend = new BitbakePseudoTerminal()
    let outcome: unknown = 'pending'
    void frontend.runProcess(spawn, 'queued', { cancel, cancellationToken: cancellation.token })
      .then(child => { outcome = child }, error => { outcome = error })
    let closeSettled = false
    if (boundary === 'after readiness notification') { frontend.open(undefined) }
    const closing = frontend.close().then(() => { closeSettled = true })
    try {
      await nextTurn()
      expect(closeSettled).toBe(true)
      expect(outcome).toEqual(new Error('Canceled'))
      expect(cancellation.token.isCancellationRequested).toBe(false)
      expect(vscode.CancellationError).toHaveBeenCalledTimes(1)
      expect(frontend.isBusy()).toBe(false)
      expect(cancellation.dispose).toHaveBeenCalledTimes(1)
      frontend.open(undefined)
      cancellation.subscribe.mock.calls[0][0]()
      await nextTurn()
      expect(spawn).not.toHaveBeenCalled()
      expect(cancel).not.toHaveBeenCalled()
    } finally {
      // Clean up the unfixed implementation without making external cancellation a prerequisite.
      if (!closeSettled) { cancellation.cancel() }
      await closing
    }
  })

  it.each([
    ['synchronous', 'first data'], ['synchronous', 'second data'], ['synchronous', 'exit'],
    ['asynchronous', 'first data'], ['asynchronous', 'second data'], ['asynchronous', 'exit']
  ])('retains the child after %s attachment failure at %s registration', async (kind, point) => {
    const process = createProcessMock()
    const frontend = new BitbakePseudoTerminal()
    const cancellation = cancellationMock()
    const pending = deferred<typeof process.child>()
    const pendingThen = jest.spyOn(pending.promise, 'then')
    const termination = deferred<void>()
    const cancel = jest.fn(async () => { await termination.promise })
    const dataDisposals: jest.Mock[] = []
    const registerData = jest.mocked(process.child.onData).getMockImplementation()!
    jest.mocked(process.child.onData).mockImplementation(callback => {
      const subscription = registerData(callback)
      const dispose = jest.fn(() => { subscription.dispose() })
      dataDisposals.push(dispose)
      return { dispose }
    })
    const failure = new Error('injected ' + point + ' attachment failure')
    if (point === 'exit') {
      jest.mocked(process.child.onExit).mockImplementation(() => { throw failure })
    } else {
      const onData = jest.mocked(process.child.onData).getMockImplementation()!
      if (point === 'second data') { jest.mocked(process.child.onData).mockImplementationOnce(onData) }
      jest.mocked(process.child.onData).mockImplementationOnce(() => { throw failure })
    }
    const output = jest.fn()
    const close = jest.fn()
    frontend.onDidWrite(output)
    frontend.onDidClose(close)
    let outcome: unknown = 'pending'
    const running = frontend.runProcess(() => kind === 'synchronous' ? process.child : pending.promise,
      'fault', { cancel, cancellationToken: cancellation.token })
    void running.then(child => { outcome = child }, error => { outcome = error })
    frontend.open(undefined)
    await nextTurn()
    let derivedError: unknown
    if (kind === 'asynchronous') {
      // Observe the derived promise too: the old implementation leaves it unhandled.
      void (pendingThen.mock.results[0].value as Promise<unknown>).catch(error => { derivedError = error })
      pending.resolve(process.child)
      await nextTurn()
    }
    try {
      expect({ outcome, derivedError }).toEqual({ outcome: failure, derivedError: undefined })
      expect(frontend.isBusy()).toBe(true)
      expect(close).not.toHaveBeenCalled()
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(cancel).toHaveBeenCalledWith(process.child)
      expect(process.child.kill).not.toHaveBeenCalled()
      const otherSpawn = jest.fn()
      await expect(frontend.runProcess(otherSpawn, 'unsafe reuse')).rejects.toThrow('Process already running')
      expect(otherSpawn).not.toHaveBeenCalled()
      process.data('unwanted output')
      expect(output).not.toHaveBeenCalledWith('unwanted output')
      expect(frontend.outputDataString).toBe('')
      expect(dataDisposals).toHaveLength(point === 'second data' ? 1 : 0)
      dataDisposals.forEach(dispose => { expect(dispose).toHaveBeenCalledTimes(1) })
      cancellation.cancel()
      const closing = frontend.close()
      await nextTurn()
      expect(cancel).toHaveBeenCalledTimes(1)
      termination.resolve()
      await closing
      expect(frontend.isBusy()).toBe(true)
      await frontend.close()
      expect(cancel).toHaveBeenCalledTimes(2)
      expect(cancel).toHaveBeenLastCalledWith(process.child)
      expect(frontend.isBusy()).toBe(true)
      process.exit(0)
      if (point === 'exit') {
        expect(frontend.isBusy()).toBe(true)
        expect(close).not.toHaveBeenCalled()
        expect(output).toHaveBeenCalledWith(expect.stringContaining('Cannot observe process exit'))
        expect(cancellation.dispose).not.toHaveBeenCalled()
      } else {
        expect(frontend.isBusy()).toBe(false)
        expect(close).toHaveBeenCalledWith(0)
        expect(cancellation.dispose).toHaveBeenCalledTimes(1)
        // Failed attachment already cleaned these; exit must not dispose them twice.
        dataDisposals.forEach(dispose => { expect(dispose).toHaveBeenCalledTimes(1) })
      }
    } finally {
      termination.resolve()
      process.exit(0)
    }
  })

  it('cleans up partial attachment safely even if a data disposer throws', async () => {
    const process = createProcessMock()
    const frontend = new BitbakePseudoTerminal()
    const failure = new Error('second data registration failed')
    const disposalFailure = new Error('data disposal failed')
    const disposal = jest.fn(() => { throw disposalFailure })
    const registerData = jest.mocked(process.child.onData).getMockImplementation()!
    jest.mocked(process.child.onData)
      .mockImplementationOnce(callback => { registerData(callback); return { dispose: disposal } })
      .mockImplementationOnce(() => { throw failure })
    const error = jest.spyOn(logger, 'error').mockImplementation(() => {})
    const cancel = jest.fn(async () => {})
    const output = jest.fn()
    frontend.onDidWrite(output)
    const running = frontend.runProcess(() => process.child, 'fault', { cancel })
    const rejected = expect(running).rejects.toBe(failure)
    frontend.open(undefined)
    await rejected
    await nextTurn()
    expect(disposal).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith('Failed to dispose process subscription: ' + String(disposalFailure))
    expect(cancel).toHaveBeenCalledWith(process.child)
    expect(frontend.isBusy()).toBe(true)
    process.data('disposed observer')
    expect(output).not.toHaveBeenCalledWith('disposed observer')
    process.exit(0)
    expect(frontend.isBusy()).toBe(false)
    expect(disposal).toHaveBeenCalledTimes(1)
  })

  it.each(['synchronous', 'asynchronous'])('shares cancellation already requested during %s spawn when attachment fails', async kind => {
    const process = createProcessMock()
    const frontend = new BitbakePseudoTerminal()
    const cancellation = cancellationMock()
    const termination = deferred<void>()
    const cancel = jest.fn(async () => { await termination.promise })
    const failure = new Error('data registration failed')
    jest.mocked(process.child.onData).mockImplementationOnce(() => { throw failure })
    const running = frontend.runProcess(() => {
      cancellation.cancel()
      return kind === 'synchronous' ? process.child : Promise.resolve(process.child)
    }, 'cancel during spawn', { cancel, cancellationToken: cancellation.token })
    const rejected = expect(running).rejects.toBe(failure)
    frontend.open(undefined)
    try {
      await rejected
      await nextTurn()
      const closing = frontend.close()
      await nextTurn()
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(cancel).toHaveBeenCalledWith(process.child)
      expect(process.child.kill).not.toHaveBeenCalled()
      termination.resolve()
      await closing
      expect(frontend.isBusy()).toBe(true)
      expect(cancellation.dispose).not.toHaveBeenCalled()
      process.exit(0)
      expect(frontend.isBusy()).toBe(false)
      expect(cancellation.dispose).toHaveBeenCalledTimes(1)
    } finally {
      termination.resolve()
      process.exit(0)
    }
  })

  it('releases only the reservation closed before managed startup', async () => {
    const first = cancellationMock()
    const second = cancellationMock()
    const spawn = jest.fn()
    const cancel = jest.fn()
    const running = BitbakeTerminal.runProcess(spawn, 'closed', { cancellationToken: first.token, cancel })
    const rejected = expect(running).rejects.toThrow('Canceled')
    const process = createProcessMock()
    const other = BitbakeTerminal.runProcess(() => process.child, 'other', { cancellationToken: second.token })
    let closeSettled = false
    const closing = terminals[0].pty.close().then(() => { closeSettled = true })
    try {
      await nextTurn()
      expect(closeSettled).toBe(true)
      await rejected
      expect(first.dispose).toHaveBeenCalledTimes(1)
      expect(second.dispose).not.toHaveBeenCalled()
      expect(terminals[0].pty.isBusy()).toBe(false)
      expect(terminals[1].pty.isBusy()).toBe(true)
      terminals.forEach(terminal => { terminal.pty.open(undefined) })
      await other
      expect(spawn).not.toHaveBeenCalled()
      expect(cancel).not.toHaveBeenCalled()
      expect(terminals[1].pty.isBusy()).toBe(true)
      process.exit(0)
      expect(second.dispose).toHaveBeenCalledTimes(1)
    } finally {
      if (!closeSettled) { first.cancel() }
      await closing
      terminals[1].pty.open(undefined)
      await other
      process.exit(0)
    }
  })

  it('settles a queued close when startup is cancelled without waiting for terminal readiness', async () => {
    const cancellation = cancellationMock()
    const spawn = jest.fn()
    const cancel = jest.fn()
    const running = BitbakeTerminal.runProcess(spawn, 'queued', { cancel, cancellationToken: cancellation.token })
    const rejected = expect(running).rejects.toThrow('Canceled')
    const frontend = terminals[0].pty
    const closing = frontend.close()
    cancellation.cancel()
    await Promise.all([rejected, closing])
    expect(frontend.isBusy()).toBe(false)
    expect(cancellation.dispose).toHaveBeenCalledTimes(1)
    frontend.open(undefined)
    await nextTurn()
    expect(spawn).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()

    const next = createProcessMock()
    const subsequent = BitbakeTerminal.runProcess(() => next.child, 'next')
    expect(terminals).toHaveLength(2)
    terminals[1].pty.open(undefined)
    await subsequent
    next.exit(0)
  })

  it.each(['synchronous', 'asynchronous'])('cleans up a %s spawn rejection and its token subscription', async kind => {
    const cancellation = cancellationMock()
    const error = new Error('spawn failure')
    const spawn = jest.fn(() => {
      if (kind === 'synchronous') { throw error }
      return Promise.reject(error)
    })
    const running = BitbakeTerminal.runProcess(spawn, 'failure', { cancellationToken: cancellation.token })
    const rejected = expect(running).rejects.toBe(error)
    const frontend = terminals[0].pty
    frontend.open(undefined)
    await rejected
    expect(frontend.isBusy()).toBe(false)
    expect(cancellation.dispose).toHaveBeenCalledTimes(1)
    const next = createProcessMock()
    await BitbakeTerminal.runProcess(() => next.child, 'retry')
    expect(terminals).toHaveLength(1)
    cancellation.subscribe.mock.calls[0][0]()
    expect(frontend.isBusy()).toBe(true)
    next.exit(0)
  })

  it('keeps a child cancelled inside synchronous spawn until its actual exit', async () => {
    const process = createProcessMock()
    const cancellation = cancellationMock()
    const cancel = jest.fn(async child => {
      expect(child).toBe(process.child)
      expect(process.child.onExit).toHaveBeenCalledTimes(1)
    })
    const running = BitbakeTerminal.runProcess(() => {
      cancellation.cancel()
      return process.child
    }, 'sync', { cancellationToken: cancellation.token, cancel })
    const frontend = terminals[0].pty
    frontend.open(undefined)
    await expect(running).resolves.toBe(process.child)
    await nextTurn()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(process.child.kill).not.toHaveBeenCalled()
    expect(frontend.isBusy()).toBe(true)
    expect(cancellation.dispose).not.toHaveBeenCalled()
    const otherSpawn = jest.fn()
    await expect(frontend.runProcess(otherSpawn, 'other')).rejects.toThrow('Process already running')
    expect(otherSpawn).not.toHaveBeenCalled()
    process.exit(0)
    expect(frontend.isBusy()).toBe(false)
    expect(cancellation.dispose).toHaveBeenCalledTimes(1)
  })

  it('waits for an asynchronous spawner already in progress when its token is cancelled', async () => {
    const process = createProcessMock()
    const cancellation = cancellationMock()
    const pending = deferred<typeof process.child>()
    const cancel = jest.fn(async () => {})
    const spawn = jest.fn(() => pending.promise)
    const running = BitbakeTerminal.runProcess(spawn, 'async', { cancellationToken: cancellation.token, cancel })
    terminals[0].pty.open(undefined)
    await nextTurn()
    cancellation.cancel()
    await nextTurn()
    expect(cancel).not.toHaveBeenCalled()
    expect(terminals[0].pty.isBusy()).toBe(true)
    pending.resolve(process.child)
    await expect(running).resolves.toBe(process.child)
    await nextTurn()
    expect(cancel).toHaveBeenCalledWith(process.child)
    expect(process.child.onExit).toHaveBeenCalledTimes(1)
    expect(terminals[0].pty.isBusy()).toBe(true)
    process.exit(0)
  })

  it('routes Ctrl-C and close through one in-flight owner request and permits a later retry', async () => {
    const process = createProcessMock()
    const pending = deferred<void>()
    const cancel = jest.fn(async () => { await pending.promise })
    const running = BitbakeTerminal.runProcess(() => process.child, 'managed', { cancel, background: true })
    const frontend = terminals[0].pty
    frontend.open(undefined)
    await running
    frontend.handleInput('ordinary input')
    await nextTurn()
    expect(cancel).not.toHaveBeenCalled()
    frontend.handleInput('\x03')
    frontend.handleInput('\x03')
    const closing = frontend.close()
    await nextTurn()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(cancel).toHaveBeenCalledWith(process.child)
    expect(process.child.kill).not.toHaveBeenCalled()
    expect(frontend.isBusy()).toBe(true)
    pending.resolve()
    await closing
    expect(frontend.isBusy()).toBe(true)
    await frontend.close()
    expect(cancel).toHaveBeenCalledTimes(2)
    expect(frontend.isBusy()).toBe(true)
    process.exit(0)
    expect(frontend.isBusy()).toBe(false)
  })

  it('reports owner rejection, retains custody and permits another cancellation attempt', async () => {
    const process = createProcessMock()
    const cancellation = cancellationMock()
    const cancel = jest.fn().mockRejectedValueOnce(new Error('termination unconfirmed')).mockResolvedValue(undefined)
    const error = jest.spyOn(logger, 'error').mockImplementation(() => {})
    const running = BitbakeTerminal.runProcess(() => process.child, 'managed', { cancel, cancellationToken: cancellation.token })
    const frontend = terminals[0].pty
    const output = jest.fn()
    frontend.onDidWrite(output)
    frontend.open(undefined)
    await running
    await expect(frontend.close()).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledWith('Failed to cancel process: Error: termination unconfirmed')
    expect(frontend.isBusy()).toBe(true)
    expect(process.child.kill).not.toHaveBeenCalled()
    expect(cancellation.dispose).not.toHaveBeenCalled()
    process.data('still alive')
    expect(output).toHaveBeenCalledWith('still alive')
    await frontend.close()
    expect(cancel).toHaveBeenCalledTimes(2)
    expect(frontend.isBusy()).toBe(true)
    process.exit(7)
    expect(frontend.isBusy()).toBe(false)
    expect(frontend.lastExitCode).toBe(7)
    expect(cancellation.dispose).toHaveBeenCalledTimes(1)
  })

  it('retains a closed busy terminal in the pool and removes it only on late actual exit', async () => {
    const first = createProcessMock()
    const second = createProcessMock()
    const running = BitbakeTerminal.runProcess(() => first.child, 'first', { cancel: async () => {} })
    const frontend = terminals[0].pty
    frontend.open(undefined)
    await running
    await frontend.close()
    expect(frontend.isBusy()).toBe(true)
    const subsequent = BitbakeTerminal.runProcess(() => second.child, 'second')
    expect(terminals).toHaveLength(2)
    terminals[1].pty.open(undefined)
    await subsequent
    first.exit(0)
    expect(frontend.isBusy()).toBe(false)
    expect(terminals[1].pty.isBusy()).toBe(true)
    await expect(frontend.runProcess(() => first.child, 'closed')).rejects.toThrow('Terminal is closed')
    second.exit(0)
    const third = createProcessMock()
    await BitbakeTerminal.runProcess(() => third.child, 'third')
    expect(terminals).toHaveLength(2)
    expect(terminals[1].pty.isBusy()).toBe(true)
    third.exit(0)
  })

  it('guards stale exit, output, token, resize and cancellation completion against a subsequent run', async () => {
    const first = createProcessMock()
    const second = createProcessMock()
    const cancellation = cancellationMock()
    const pending = deferred<void>()
    const cancel = jest.fn(async () => { await pending.promise })
    const running = BitbakeTerminal.runProcess(() => first.child, 'first', { cancel, cancellationToken: cancellation.token })
    const frontend = terminals[0].pty
    frontend.open(undefined)
    await running
    const staleExit = jest.mocked(first.child.onExit).mock.calls[0][0]
    const staleData = jest.mocked(first.child.onData).mock.calls[0][0]
    const staleAnnouncement = jest.mocked(first.child.onData).mock.calls[1][0]
    const subscriptions = [
      ...jest.mocked(first.child.onData).mock.results,
      ...jest.mocked(first.child.onExit).mock.results
    ].map(result => jest.spyOn(result.value, 'dispose'))
    cancellation.cancel()
    await nextTurn()
    expect(cancel).toHaveBeenCalledTimes(1)
    frontend.setDimensions({ columns: 90, rows: 25 })
    first.exit(0)
    const nextCancel = jest.fn(async () => {})
    const subsequent = BitbakeTerminal.runProcess(() => second.child, 'second', { cancel: nextCancel })
    expect(frontend.isBusy()).toBe(true)
    const output = jest.fn()
    frontend.onDidWrite(output)
    staleExit({ exitCode: 8 })
    staleData('stale output')
    staleAnnouncement('stale command')
    cancellation.subscribe.mock.calls[0][0]()
    pending.resolve()
    await subsequent
    await nextTurn()
    expect(frontend.isBusy()).toBe(true)
    expect(frontend.lastExitCode).toBe(0)
    expect(first.child.resize).not.toHaveBeenCalled()
    expect(second.child.resize).toHaveBeenCalledWith(90, 25)
    expect(nextCancel).not.toHaveBeenCalled()
    expect(second.child.kill).not.toHaveBeenCalled()
    expect(output).not.toHaveBeenCalled()
    subscriptions.forEach(dispose => { expect(dispose).toHaveBeenCalledTimes(1) })
    second.data('current output')
    expect(output).toHaveBeenCalledWith('current output')
    frontend.handleInput('\x03')
    await nextTurn()
    expect(nextCancel).toHaveBeenCalledWith(second.child)
    expect(cancel).toHaveBeenCalledTimes(1)
    second.exit(0)
  })

  it('spawns executable and literal argv with cwd, current environment and initial dimensions', async () => {
    const process = createProcessMock()
    const spawn = jest.spyOn(pty, 'spawn').mockReturnValue(process.child)
    const args = ['init', '/path with spaces', '$(touch unexpected); $HOME', "quote'\""]
    const running = BitbakeTerminal.runProgram('/path with spaces/bitbake-setup', args, {
      cwd: '/workspace', name: 'Setup', env: { SETUP_TEST: 'value' }
    })
    expect(spawn).not.toHaveBeenCalled()
    expect(terminals[0].pty.isBusy()).toBe(true)
    terminals[0].pty.open({ columns: 120, rows: 40 })

    await expect(running).resolves.toBe(process.child)
    expect(spawn).toHaveBeenCalledWith('/path with spaces/bitbake-setup', args, {
      cwd: '/workspace', env: { ...global.process.env, SETUP_TEST: 'value' }, cols: 120, rows: 40
    })
    expect(terminals[0].show).toHaveBeenCalledTimes(1)
    process.exit(0)
  })

  it('forwards output, resizes and reuses the terminal after a successful background execution', async () => {
    const process = createProcessMock()
    jest.spyOn(pty, 'spawn').mockReturnValue(process.child)
    const running = BitbakeTerminal.runProgram('bitbake-setup', ['list'], { background: true })
    const frontend = terminals[0].pty
    const output = jest.fn()
    frontend.onDidWrite(output)
    frontend.open(undefined)
    await running
    expect(terminals[0].show).not.toHaveBeenCalled()

    process.data('configurations\r\n')
    expect(output).toHaveBeenCalledWith('configurations\r\n')
    frontend.setDimensions({ columns: 100, rows: 30 })
    await Promise.resolve()
    expect(process.child.resize).toHaveBeenLastCalledWith(100, 30)
    process.exit(0)
    expect(frontend.isBusy()).toBe(false)
    expect(frontend.lastExitCode).toBe(0)

    const next = createProcessMock()
    jest.spyOn(pty, 'spawn').mockReturnValue(next.child)
    await BitbakeTerminal.runProgram('bitbake-setup', ['init'], { name: 'Initialize' })
    expect(vscode.window.createTerminal).toHaveBeenCalledTimes(1)
    expect(frontend.changeNameEmitter.fire).toHaveBeenCalledWith('Initialize')
    next.exit(0)
  })

  it('reveals a failed background process and reports its exit code', async () => {
    const process = createProcessMock()
    jest.spyOn(pty, 'spawn').mockReturnValue(process.child)
    const running = BitbakeTerminal.runProgram('program', [], { name: 'Setup', background: true })
    const frontend = terminals[0].pty
    frontend.open(undefined)
    await running
    process.exit(7)

    expect(frontend.lastExitCode).toBe(7)
    expect(frontend.changeNameEmitter.fire).toHaveBeenCalledWith('✖ Setup')
    expect(terminals[0].show).toHaveBeenCalledTimes(1)
  })

  it('reserves separate terminals for simultaneous executions and rejects a busy frontend', async () => {
    const first = createProcessMock()
    const second = createProcessMock()
    jest.spyOn(pty, 'spawn').mockReturnValueOnce(first.child).mockReturnValueOnce(second.child)
    const running = BitbakeTerminal.runProgram('first', [])
    const other = BitbakeTerminal.runProgram('second', [])
    expect(terminals).toHaveLength(2)
    const spawnAgain = jest.fn().mockResolvedValue(second.child)
    await expect(terminals[0].pty.runProcess(spawnAgain, 'third')).rejects.toThrow('Process already running')
    expect(spawnAgain).not.toHaveBeenCalled()
    terminals.forEach(terminal => { terminal.pty.open(undefined) })
    await Promise.all([running, other])
    first.exit(0)
    second.exit(0)
  })

  it('terminates only its own process on Ctrl-C or terminal close', async () => {
    const first = createProcessMock()
    const second = createProcessMock()
    jest.spyOn(pty, 'spawn').mockReturnValueOnce(first.child).mockReturnValueOnce(second.child)
    const running = BitbakeTerminal.runProgram('first', [])
    const other = BitbakeTerminal.runProgram('second', [])
    terminals.forEach(terminal => { terminal.pty.open(undefined) })
    await Promise.all([running, other])
    terminals[0].pty.handleInput('\x03')
    await Promise.resolve()
    expect(first.child.kill).toHaveBeenCalledTimes(1)
    expect(second.child.kill).not.toHaveBeenCalled()
    await terminals[1].pty.close()
    expect(second.child.kill).toHaveBeenCalledTimes(1)
    first.exit(0)
    second.exit(0)
  })

  it('waits for its queued process before cancelling it', async () => {
    const process = createProcessMock()
    let start!: (child: typeof process.child) => void
    const queued = new Promise<typeof process.child>(resolve => { start = resolve })
    const running = BitbakeTerminal.runProcess(async () => await queued, 'queued')
    terminals[0].pty.open(undefined)
    const closing = terminals[0].pty.close()
    expect(process.child.kill).not.toHaveBeenCalled()
    start(process.child)
    await Promise.all([running, closing])
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    process.exit(0)
  })

  it('keeps raw processes independent of the BitBake lock and cancels the queued BitBake process', async () => {
    const driver = new BitbakeDriver()
    const active = createProcessMock()
    const raw = createProcessMock()
    const queued = createProcessMock()
    const spawn = jest.spyOn(pty, 'spawn')
      .mockReturnValueOnce(active.child).mockReturnValueOnce(raw.child).mockReturnValueOnce(queued.child)
    const kill = jest.spyOn(driver, 'killBitbake').mockResolvedValue()
    const first = driver.runBitbakeCommand('first', 'First')
    terminals[0].pty.open(undefined)
    await first
    const program = BitbakeTerminal.runProgram('bitbake-setup', ['list'], { background: true })
    terminals[1].pty.open(undefined)
    await program
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(driver.bitbakeProcess).toBe(active.child)

    const next = driver.runBitbakeCommand('next', 'Next')
    terminals[2].pty.open(undefined)
    const closing = terminals[2].pty.close()
    expect(kill).not.toHaveBeenCalled()
    active.exit(0)
    await Promise.all([next, closing])
    expect(driver.bitbakeProcess).toBe(queued.child)
    expect(kill).toHaveBeenCalledTimes(1)
    expect(raw.child.kill).not.toHaveBeenCalled()
    raw.exit(0)
    queued.exit(0)
  })

  it('releases a frontend after spawn failure and closes failed tasks', async () => {
    const frontend = new BitbakePseudoTerminal()
    frontend.open(undefined)
    const output = jest.spyOn(frontend, 'output')
    const close = jest.fn()
    frontend.onDidClose(close)
    await expect(frontend.runProcess(async () => { throw new Error('spawn failed') }, 'program')).rejects.toThrow('spawn failed')
    expect(frontend.isBusy()).toBe(false)
    expect(frontend.lastExitCode).toBe(-1)
    expect(close).toHaveBeenCalledWith(-1)
    expect(output).toHaveBeenCalledWith(expect.stringContaining('spawn failed'))
    const process = createProcessMock()
    await frontend.runProcess(async () => process.child, 'retry')
    process.data('task output')
    process.exit(3)
    expect(frontend.outputDataString).toBe('task output')
    expect(close).toHaveBeenLastCalledWith(3)
  })

  it('handles spawn failure while a terminal resize is pending', async () => {
    jest.spyOn(pty, 'spawn').mockImplementation(() => { throw new Error('missing executable') })
    const running = BitbakeTerminal.runProgram('missing-program', [])
    const rejected = expect(running).rejects.toThrow('missing executable')
    terminals[0].pty.open({ columns: 100, rows: 30 })
    await rejected
    await new Promise(resolve => { setImmediate(resolve) })
    expect(terminals[0].pty.isBusy()).toBe(false)
  })

  it('captures real executable output and cwd through the shared lifecycle', async () => {
    const running = BitbakeTerminal.runProgram(global.process.execPath, [
      '-e', 'console.log(JSON.stringify({ cwd: process.cwd(), arg: process.argv[1], env: process.env.FRONTEND_TEST, columns: process.stdout.columns, rows: process.stdout.rows }))',
      'literal $HOME; $(exit 9)'
    ], { cwd: '/tmp', env: { FRONTEND_TEST: 'inherited' }, background: true })
    const result = finishProcessExecution(running, undefined, 10000)
    terminals[0].pty.open({ columns: 90, rows: 25 })
    const completed = await result
    expect(completed.status).toBe(0)
    expect(JSON.parse(completed.stdout.toString())).toEqual({
      cwd: '/tmp', arg: 'literal $HOME; $(exit 9)', env: 'inherited', columns: 90, rows: 25
    })
    expect(terminals[0].pty.isBusy()).toBe(false)
  })

  it.each(['Ctrl-C', 'close'])('terminates a real process on %s', async action => {
    const running = BitbakeTerminal.runProgram(global.process.execPath, [
      '-e', "console.log('ready'); setInterval(() => {}, 1000)"
    ], { background: true })
    const completed = finishProcessExecution(running, undefined, 10000)
    const frontend = terminals[0].pty
    frontend.open(undefined)
    const child = await running
    await new Promise<void>(resolve => {
      const listener = child.onData(data => {
        if (data.includes('ready')) {
          listener.dispose()
          resolve()
        }
      })
    })
    if (action === 'Ctrl-C') {
      frontend.handleInput('\x03')
    } else {
      await frontend.close()
    }
    await completed
    expect(frontend.isBusy()).toBe(false)
  })

  it('connects deferred lifecycle and frontend observers before the first post-spawn continuation', async () => {
    const process = createProcessMock()
    let settled = false
    let observed: unknown
    const completed = executeInteractive(() => {
      process.data('before spawn returned')
      queueMicrotask(() => {
        observed = {
          data: jest.mocked(process.child.onData).mock.calls.length,
          exit: jest.mocked(process.child.onExit).mock.calls.length,
          settled
        }
        process.data('early output')
        process.exit(0)
      })
      return process.child
    })
    void completed.then(() => { settled = true })
    const frontend = terminals[0].pty
    const output = jest.fn()
    frontend.onDidWrite(output)
    frontend.open(undefined)
    const result = await completed
    expect(observed).toEqual({ data: 3, exit: 2, settled: false })
    expect(result.stdout.toString()).toBe('early output')
    expect(result.outcome).toBe('exited')
    expect(output).toHaveBeenCalledWith('early output')
    expect(output).not.toHaveBeenCalledWith('before spawn returned')
    expect(frontend.isBusy()).toBe(false)
  })

  it.each(['Ctrl-C', 'close'])('routes managed %s cancellation through the interactive owner exactly once', async action => {
    const process = createProcessMock()
    const reply = deferred<{ input: string }>()
    let token!: vscode.CancellationToken
    const completed = executeInteractive(() => process.child, {
      interaction: () => pendingToken => { token = pendingToken; return reply.promise }
    })
    const frontend = terminals[0].pty
    frontend.open(undefined)
    await nextTurn()
    process.data('?')
    let closing: Promise<void> | undefined
    if (action === 'Ctrl-C') {
      frontend.handleInput('\x03')
      frontend.handleInput('\x03')
    } else {
      closing = frontend.close()
    }
    await nextTurn()
    expect(token.isCancellationRequested).toBe(true)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    expect(frontend.isBusy()).toBe(true)
    reply.resolve({ input: 'stale' })
    process.exit(0)
    expect((await completed).outcome).toBe('cancelled')
    await closing
    expect(process.child.write).not.toHaveBeenCalled()
    expect(frontend.isBusy()).toBe(false)
  })

  it('retains terminal custody after lifecycle termination expires without confirmed exit', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const process = createProcessMock()
    const completed = executeInteractive(() => process.child)
    const rejected = expect(completed).rejects.toThrow('exit was not observed within 30000ms')
    const frontend = terminals[0].pty
    frontend.open(undefined)
    await nextTurn()
    frontend.handleInput('\x03')
    await nextTurn()
    await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT)
    await rejected
    expect(jest.getTimerCount()).toBe(0)
    expect(frontend.isBusy()).toBe(true)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    await expect(frontend.runProcess(jest.fn(), 'unsafe reuse')).rejects.toThrow('Process already running')
    const other = createProcessMock()
    const running = BitbakeTerminal.runProcess(() => other.child, 'other')
    expect(terminals).toHaveLength(2)
    terminals[1].pty.open(undefined)
    await running
    other.exit(0)
    process.exit(0)
    expect(frontend.isBusy()).toBe(false)
    jest.useRealTimers()
  })

  it.each(['data', 'exit'])('keeps the frontend handoff safe when lifecycle %s attachment fails', async point => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const process = createProcessMock()
    const error = new Error('lifecycle observer failed')
    const register = point === 'data' ? process.child.onData : process.child.onExit
    jest.mocked(register).mockImplementationOnce(() => { throw error })
    jest.mocked(process.child.kill).mockImplementation(() => {
      // Termination runs only after the terminal acquired the child and its exit observer.
      expect(terminals[0].pty.isBusy()).toBe(true)
      expect(process.child.onExit).toHaveBeenCalledTimes(2)
    })
    const completed = executeInteractive(() => process.child)
    const rejected = expect(completed).rejects.toBe(error)
    const frontend = terminals[0].pty
    frontend.open(undefined)
    await nextTurn()
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    expect(frontend.isBusy()).toBe(true)
    process.exit(0)
    expect(frontend.isBusy()).toBe(false)
    if (point === 'exit') { await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT) }
    await rejected
    expect(jest.getTimerCount()).toBe(0)
    jest.useRealTimers()
  })

  it('preserves custody and original failure when frontend data attachment fails after lifecycle attachment', async () => {
    const process = createProcessMock()
    const onData = jest.mocked(process.child.onData).getMockImplementation()!
    const error = new Error('frontend observer failed')
    jest.mocked(process.child.onData).mockImplementationOnce(onData).mockImplementationOnce(() => { throw error })
    const completed = executeInteractive(() => process.child)
    const rejected = expect(completed).rejects.toBe(error)
    const frontend = terminals[0].pty
    frontend.open(undefined)
    await nextTurn()
    expect(frontend.isBusy()).toBe(true)
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    await expect(frontend.runProcess(jest.fn(), 'unsafe reuse')).rejects.toThrow('Process already running')
    process.exit(0)
    await rejected
    expect(frontend.isBusy()).toBe(false)
  })

  it('cancels a queued managed lifecycle on terminal close before any spawn', async () => {
    const spawn = jest.fn()
    const completed = executeInteractive(spawn)
    const rejected = expect(completed).rejects.toThrow('Canceled')
    await terminals[0].pty.close()
    await rejected
    terminals[0].pty.open(undefined)
    await nextTurn()
    expect(spawn).not.toHaveBeenCalled()
    expect(terminals[0].pty.isBusy()).toBe(false)
  })

  it('bounds total execution while the managed terminal is waiting for readiness', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const spawn = jest.fn()
    const completed = executeInteractive(spawn, { timeout: 5 })
    const rejected = expect(completed).rejects.toThrow('timed out after 5ms')
    await jest.advanceTimersByTimeAsync(5)
    await rejected
    expect(terminals[0].pty.isBusy()).toBe(false)
    terminals[0].pty.open(undefined)
    await nextTurn()
    expect(spawn).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
    jest.useRealTimers()
  })

  it('qualifies the registry list legacy handoff through the C2 setup driver with bounded real PTYs', async () => {
    const driver = new BitBakeSetupDriver()
    // Substitute only the executable at the PTY boundary: no registry or network access.
    const realSpawn = pty.spawn
    let child: ReturnType<typeof pty.spawn> | undefined
    let exitObserved = false
    let exitListener: { dispose: () => void } | undefined
    let observedExit: Promise<void> = Promise.resolve()
    let spawns = 0
    const spawn = jest.spyOn(pty, 'spawn').mockImplementation(() => {
      spawns++
      child = realSpawn('/bin/sh', ['-c', 'printf registry-handoff'], {})
      exitObserved = false
      observedExit = new Promise<void>(resolve => {
        exitListener = child!.onExit(() => { exitObserved = true; resolve() })
      })
      return child
    })
    try {
      for (let iteration = 0; iteration < 10; iteration++) {
        const running = driver.runBitbakeSetupCommand(['list', '--write-json', '/unused'], 'registry qualification', true)
        const completed = finishProcessExecution(running, undefined, 2000)
        terminals[0].pty.open(undefined)
        const result = await bounded(completed)
        await bounded(observedExit)
        expect(result.status).toBe(0)
        expect(result.stdout.toString()).toBe('registry-handoff')
        expect(terminals[0].pty.isBusy()).toBe(false)
        exitListener?.dispose()
        exitListener = undefined
      }
      expect(spawns).toBe(10)
    } finally {
      spawn.mockRestore()
      if (child !== undefined && !exitObserved) {
        child.kill()
        await bounded(observedExit)
      }
      exitListener?.dispose()
    }
  })

  it('characterizes the registry legacy capture boundary with deterministic early output', async () => {
    const process = createProcessMock()
    jest.spyOn(pty, 'spawn').mockImplementation(() => {
      queueMicrotask(() => { process.data('early') })
      return process.child
    })
    const driver = new BitBakeSetupDriver()
    const running = driver.runBitbakeSetupCommand(['list'], 'registry boundary', true)
    const completed = finishProcessExecution(running)
    const output = jest.fn()
    terminals[0].pty.onDidWrite(output)
    terminals[0].pty.open(undefined)
    await nextTurn()
    // C2 presents early output synchronously; the legacy capture still starts after startup.
    expect(output).toHaveBeenCalledWith('early')
    process.data('after startup')
    process.exit(0)
    expect((await completed).stdout.toString()).toBe('after startup')
  })

  it('executes a deferred interaction through a real PTY and observes its actual exit', async () => {
    let child: ReturnType<typeof pty.spawn> | undefined
    let exited = false
    const observed = deferred<void>()
    let observer: { dispose: () => void } | undefined
    let buffer = ''
    let answered = false
    const completed = executeInteractive(() => {
      child = pty.spawn('/bin/sh', ['-c', 'printf prompt; IFS= read -r answer; printf "<%s>" "$answer"'], {})
      observer = child.onExit(() => { exited = true; observed.resolve() })
      return child
    }, {
      timeout: 2000,
      interaction: data => {
        buffer += data
        if (answered || !buffer.includes('prompt')) { return undefined }
        answered = true
        return async () => ({ input: 'exact\n' })
      }
    })
    terminals[0].pty.open(undefined)
    try {
      const result = await bounded(completed)
      await bounded(observed.promise)
      expect(result).toMatchObject({ status: 0, outcome: 'exited' })
      expect(result.stdout.toString()).toContain('<exact>')
      expect(terminals[0].pty.isBusy()).toBe(false)
    } finally {
      if (child !== undefined && !exited) {
        child.kill()
        await bounded(observed.promise)
      }
      observer?.dispose()
    }
  })

  it('does not release frontend custody when its exit attachment fails even if the lifecycle observes exit', async () => {
    const process = createProcessMock()
    const frontend = new BitbakePseudoTerminal()
    const registerExit = jest.mocked(process.child.onExit).getMockImplementation()!
    const error = new Error('frontend exit observer failed')
    jest.mocked(process.child.onExit).mockImplementationOnce(registerExit).mockImplementationOnce(() => { throw error })
    const completed = finishProcessExecution((attach, cancel, token) => frontend.runProcess(() => {
      attach(process.child)
      return process.child
    }, 'failed frontend', { cancel, cancellationToken: token }))
    const rejected = expect(completed).rejects.toBe(error)
    frontend.open(undefined)
    await nextTurn()
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    process.exit(0)
    await rejected
    expect(frontend.isBusy()).toBe(true)
    await expect(frontend.runProcess(jest.fn(), 'unsafe reuse')).rejects.toThrow('Process already running')
    await frontend.close()
    expect(frontend.isBusy()).toBe(true)
  })

  it('terminates a child disclosed by frontend cancellation after a broken starter omits attach', async () => {
    const process = createProcessMock()
    const frontend = new BitbakePseudoTerminal()
    const error = new Error('frontend failed before lifecycle attachment')
    jest.mocked(process.child.onData).mockImplementationOnce(() => { throw error })
    const completed = finishProcessExecution((_attach, cancel, token) => frontend.runProcess(
      () => process.child, 'broken starter', { cancel, cancellationToken: token }
    ))
    const rejected = expect(completed).rejects.toBe(error)
    frontend.open(undefined)
    await nextTurn()
    expect(process.child.kill).toHaveBeenCalledTimes(1)
    expect(frontend.isBusy()).toBe(true)
    process.exit(0)
    await rejected
    expect(frontend.isBusy()).toBe(false)
    await frontend.close()
  })


  it('R1 F03 retries managed cancellation with deduplication and retains frontend custody until actual exit', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const process = createProcessMock()
    const completed = executeInteractive(() => process.child, { timeout: 1 })
    const result = completed.catch(error => error)
    const settlement = jest.fn()
    void completed.then(settlement, settlement)
    const frontend = terminals[0].pty
    frontend.open(undefined)
    await nextTurn()
    try {
      await jest.advanceTimersByTimeAsync(1 + BITBAKE_EXIT_TIMEOUT)
      const primary = await result
      expect(primary.message).toBe('Process timed out after 1ms')
      expect(frontend.isBusy()).toBe(true)
      expect(process.child.kill).toHaveBeenCalledTimes(1)
      expect(jest.getTimerCount()).toBe(0)
      frontend.handleInput('\x03')
      frontend.handleInput('\x03')
      await nextTurn()
      expect(process.child.kill).toHaveBeenCalledTimes(2)
      expect(frontend.isBusy()).toBe(true)
      await expect(frontend.runProcess(jest.fn(), 'unsafe reuse')).rejects.toThrow('Process already running')
      const closing = frontend.close()
      let closeSettled = false
      void closing.then(() => { closeSettled = true })
      await nextTurn()
      await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT - 1)
      expect(closeSettled).toBe(false)
      expect(process.child.kill).toHaveBeenCalledTimes(2)
      expect(frontend.isBusy()).toBe(true)
      await jest.advanceTimersByTimeAsync(1)
      await closing
      expect(closeSettled).toBe(true)
      expect(frontend.isBusy()).toBe(true)
      expect(jest.getTimerCount()).toBe(0)
      // A third request gets its own wait; it can complete early only on actual exit.
      const third = frontend.close()
      await nextTurn()
      expect(process.child.kill).toHaveBeenCalledTimes(3)
      expect(frontend.isBusy()).toBe(true)
      process.exit(0)
      await third
      expect(frontend.isBusy()).toBe(false)
      expect(jest.getTimerCount()).toBe(0)
      await frontend.close()
      expect(process.child.kill).toHaveBeenCalledTimes(3)
      expect(await result).toBe(primary)
      expect(settlement).toHaveBeenCalledTimes(1)
    } finally {
      process.exit(0)
    }
  })

  it('R1 F03 retains frontend custody while a termination operation remains pending beyond its deadline', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const process = createProcessMock()
    const kill = deferred<void>()
    jest.mocked(process.child.kill).mockImplementationOnce(() => kill.promise)
    const completed = executeInteractive(() => process.child)
    const rejected = expect(completed).rejects.toThrow('exit was not observed')
    const frontend = terminals[0].pty
    frontend.open(undefined)
    await nextTurn()
    frontend.handleInput('\x03')
    await nextTurn()
    await jest.advanceTimersByTimeAsync(BITBAKE_EXIT_TIMEOUT)
    await rejected
    try {
      frontend.handleInput('\x03')
      frontend.handleInput('\x03')
      await nextTurn()
      expect(process.child.kill).toHaveBeenCalledTimes(1)
      expect(frontend.isBusy()).toBe(true)
      expect(jest.getTimerCount()).toBe(0)
      kill.resolve()
      await nextTurn()
      expect(process.child.kill).toHaveBeenCalledTimes(1)
      expect(jest.getTimerCount()).toBe(0)
      frontend.handleInput('\x03')
      await nextTurn()
      expect(process.child.kill).toHaveBeenCalledTimes(2)
      expect(frontend.isBusy()).toBe(true)
    } finally {
      process.exit(0)
      kill.resolve()
    }
    await nextTurn()
    expect(frontend.isBusy()).toBe(false)
    expect(jest.getTimerCount()).toBe(0)
  })

})
