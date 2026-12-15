/* --------------------------------------------------------------------------------------------
 * Copyright (c) 2023 Savoir-faire Linux. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { type IPty } from 'node-pty'
import * as vscode from 'vscode'
import { logger } from '../lib/src/utils/OutputLogger'
import path from 'path'
import { type ProcessFrontend, type ProcessSpawner, type ProcessRunOptions, type ProgramRunOptions } from '../utils/ProcessFrontend'
import { type KillProcessFunction, pty } from '../utils/ProcessUtils'

const endOfLine: string = '\r\n'
const emphasisedAsterisk: string = '\x1b[7m * \x1b[0m'

const bitbakeTerminals: BitbakeTerminal[] = []

export class BitbakePseudoTerminal implements vscode.Pseudoterminal, ProcessFrontend {
  private readonly writeEmitter = new vscode.EventEmitter<string>()
  private readonly closeEmitter = new vscode.EventEmitter<number>()
  readonly changeNameEmitter = new vscode.EventEmitter<string>()
  onDidWrite = this.writeEmitter.event
  onDidClose = this.closeEmitter.event
  onDidChangeName = this.changeNameEmitter.event
  readonly onDidOpen = new vscode.EventEmitter<void>()
  lastExitCode: number = 0
  outputDataString: string = ''
  private dimensions: vscode.TerminalDimensions | undefined

  readonly parentTerminal: BitbakeTerminal | undefined
  private closed = false
  private execution: {
    process: Promise<IPty>
    child?: IPty
    cancel: KillProcessFunction
    cancelStartup?: () => void
    cancellation?: Promise<void>
  } | undefined
  private didOpen!: () => void
  private readonly ready = new Promise<void>((resolve) => { this.didOpen = resolve })

  private isTaskTerminal (): boolean {
    // If parentTerminal is undefined, we are running in a task terminal which handles some events itself
    return this.parentTerminal === undefined
  }

  open (initialDimensions: vscode.TerminalDimensions | undefined): void {
    this.dimensions = initialDimensions
    this.didOpen()
    this.onDidOpen.fire()
    this.resizePty()
  }

  setDimensions (dimensions: vscode.TerminalDimensions): void {
    this.dimensions = dimensions
    this.resizePty()
  }

  private resizePty (): void {
    const execution = this.execution
    void execution?.process.then((process) => {
      if (this.execution !== execution || this.dimensions === undefined) { return }
      process?.resize(this.dimensions.columns, this.dimensions.rows)
    }, () => {
      // runProcess reports spawn failures; a queued resize has no process to update.
    })
  }

  async close (): Promise<void> {
    this.closed = true
    this.execution?.cancelStartup?.()
    // Keep an unresolved child in the pool so it cannot be lost or reused.
    if (!this.isBusy()) { this.removeFromPool() }
    if (this.isBusy()) {
      await this.cancelProcess()
    }
  }

  handleInput (data: string): void {
    if (this.execution === undefined) {
      this.closed = true
      this.closeEmitter.fire(0)
      this.removeFromPool()
    } else {
      if (!this.isTaskTerminal()) {
        if (data === '\x03') {
          logger.info('Process killed by user')
          void this.cancelProcess()
        }
      }
    }
  }

  private removeFromPool (): void {
    const index = bitbakeTerminals.indexOf(this.parentTerminal as BitbakeTerminal)
    if (index !== -1) { bitbakeTerminals.splice(index, 1) }
  }

  isBusy (): boolean {
    return this.execution !== undefined
  }

  constructor (parentTerminal?: BitbakeTerminal) {
    this.parentTerminal = parentTerminal
  }

  private async cancelProcess (execution = this.execution): Promise<void> {
    if (execution === undefined || this.execution !== execution) { return }
    if (execution.cancellation !== undefined) { return await execution.cancellation }
    execution.cancellation = (async () => {
      let child: IPty
      try {
        child = await execution.process
      } catch {
        // Attachment can fail after acquisition. Public startup rejection must not lose custody.
        if (execution.child === undefined) { return }
        child = execution.child
      }
      if (this.execution !== execution) { return }
      try {
        await execution.cancel(child)
      } catch (error) {
        logger.error('Failed to cancel process: ' + String(error))
      }
    })()
    try {
      await execution.cancellation
    } finally {
      // Resolution does not prove exit. Permit an explicit later retry.
      execution.cancellation = undefined
    }
  }

  output (line: string): void {
    this.writeEmitter.fire(line)
  }

  public async runProcess (spawn: ProcessSpawner, command: string, options: ProcessRunOptions = {}): Promise<IPty> {
    const terminalName = options.name
    if (this.execution !== undefined) {
      throw new Error('Process already running')
    }
    if (this.closed) { throw new Error('Terminal is closed') }

    // Reserve this frontend synchronously, including while the process is queued.
    let resolve!: (child: IPty) => void
    let reject!: (error: unknown) => void
    const execution = {
      process: new Promise<IPty>((resolveProcess, rejectProcess) => {
        resolve = resolveProcess
        reject = rejectProcess
      }),
      child: undefined as IPty | undefined,
      cancel: options.cancel ?? (async (child: IPty) => { child.kill() }),
      cancelStartup: options.cancellationToken === undefined ? undefined : () => { cancelStartup() }
    }
    this.execution = execution
    let spawnStarted = false
    let cancellationSubscription: vscode.Disposable | undefined
    let dataSubscription: vscode.Disposable | undefined
    let listener: vscode.Disposable | undefined
    let exitSubscription: vscode.Disposable | undefined
    let attachmentFailed = false

    const dispose = (subscription: vscode.Disposable | undefined): void => {
      try {
        subscription?.dispose()
      } catch (error) {
        logger.error('Failed to dispose process subscription: ' + String(error))
      }
    }
    const disposeData = (): void => {
      const subscriptions = [dataSubscription, listener]
      dataSubscription = listener = undefined
      subscriptions.forEach(dispose)
    }

    const release = (): void => {
      if (this.execution !== execution) { return }
      dispose(cancellationSubscription)
      cancellationSubscription = undefined
      this.execution = undefined
      if (this.closed) { this.removeFromPool() }
    }
    const fail = (error: unknown): void => {
      if (this.execution !== execution) { return }
      reject(error)
      attachmentFailed = true
      disposeData()
      if (execution.child === undefined) { release() }
      this.lastExitCode = -1
      this.output(emphasisedAsterisk + ' Failed to start process: ' + String(error) + endOfLine)
      if (execution.child === undefined) {
        if (this.isTaskTerminal()) { this.closeEmitter.fire(-1) }
      } else {
        if (exitSubscription === undefined) {
          this.output(emphasisedAsterisk + ' Cannot observe process exit; terminal remains reserved until exit can be confirmed.' + endOfLine)
        }
        void this.cancelProcess(execution)
      }
    }

    const attach = (child: IPty): void => {
      execution.child = child
      try {
        // Establish exit observation before any fallible data attachment.
        exitSubscription = child.onExit((event) => {
          if (this.execution !== execution) { return }
          disposeData()
          dispose(exitSubscription)
          release()
          this.lastExitCode = event.exitCode ?? -1
          if (event.exitCode !== 0) {
            this.output(emphasisedAsterisk + ' Process failed with code ' + event.exitCode + endOfLine)
            if (!this.isTaskTerminal()) {
              this.changeNameEmitter.fire('✖ ' + terminalName)
              if (!this.closed) { this.parentTerminal?.terminal?.show() }
            }
          } else {
            this.output(emphasisedAsterisk + ' Process exited successfully' + endOfLine)
            if (!this.isTaskTerminal()) { this.changeNameEmitter.fire('✔ ' + terminalName) }
          }
          if (!this.isTaskTerminal()) { this.output(emphasisedAsterisk + ' Terminal will be reused by BitBake, press any key to close it.' + endOfLine) }
          if (this.isTaskTerminal()) { this.closeEmitter.fire(event.exitCode ?? -1) }
        })
        dataSubscription = child.onData((data) => {
          if (this.execution !== execution || attachmentFailed) { return }
          this.output(data.toString())
          if (this.isTaskTerminal()) {
            this.outputDataString += data.toString()
          }
        })
        listener = child.onData(() => {
          if (this.execution !== execution || attachmentFailed) { return }
          // First output is the existing signal that the terminal can present the command.
          this.output(emphasisedAsterisk + ' Executing command: ' + command + endOfLine)
          const subscription = listener
          listener = undefined
          dispose(subscription)
        })
      } catch (error) {
        fail(error)
        return
      }
      resolve(child)
      this.resizePty()
    }

    const cancelStartup = (): void => {
      if (this.execution !== execution) { return }
      if (spawnStarted) {
        // Once spawn has been invoked, retain custody and wait for its child.
        void this.cancelProcess(execution)
        return
      }
      release()
      reject(new vscode.CancellationError())
    }
    if (options.cancellationToken?.isCancellationRequested === true) {
      cancelStartup()
    } else {
      cancellationSubscription = options.cancellationToken?.onCancellationRequested(cancelStartup)
      if (this.execution !== execution) { dispose(cancellationSubscription) }
    }

    void this.ready.then(() => {
      if (this.execution !== execution) { return }
      // Recheck at the spawn boundary, even if token delivery is deferred.
      if (options.cancellationToken?.isCancellationRequested === true) {
        cancelStartup()
        return
      }
      spawnStarted = true
      const child = spawn(this.dimensions)
      // node-pty events do not replay. Attach before yielding when spawn is synchronous.
      if ('then' in child) {
        return child.then(attach)
      } else {
        attach(child)
      }
    }).catch(fail)

    return await execution.process
  }
}

export class BitbakeTerminal {
  readonly terminal: vscode.Terminal
  readonly pty: BitbakePseudoTerminal

  /// Run an executable and argv directly, outside any BitBake shell environment.
  static async runProgram (executable: string, args: string[], options: ProgramRunOptions = {}): Promise<IPty> {
    const command = [executable, ...args].map(arg => JSON.stringify(arg)).join(' ')
    return await this.runProcess(async dimensions => pty.spawn(executable, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      cols: dimensions?.columns,
      rows: dimensions?.rows
    }), command, options)
  }

  static async runProcess (spawn: ProcessSpawner, command: string, options: ProcessRunOptions = {}): Promise<IPty> {
    const terminalName = options.name ?? 'BitBake'
    const terminal = bitbakeTerminals.find(t => !t.pty.isBusy()) ?? new BitbakeTerminal(terminalName)
    terminal.pty.changeNameEmitter.fire(terminalName)
    return await terminal.pty.runProcess((dimensions) => {
      if (options.background !== true) { terminal.terminal.show() }
      return spawn(dimensions)
    }, command, { ...options, name: terminalName })
  }

  constructor (terminalName: string) {
    this.pty = new BitbakePseudoTerminal(this)
    bitbakeTerminals.push(this)
    const extensionTerminalOptions: vscode.ExtensionTerminalOptions = {
      name: terminalName,
      pty: this.pty,
      iconPath: {
        light: vscode.Uri.file(path.join(__dirname, '/../../images/yocto-light-icon.svg')),
        dark: vscode.Uri.file(path.join(__dirname, '/../../images/yocto-view-icon.svg'))
      }
    }
    this.terminal = vscode.window.createTerminal(extensionTerminalOptions)
  }
}
