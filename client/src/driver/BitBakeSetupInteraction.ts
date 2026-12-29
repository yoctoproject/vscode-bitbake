/* --------------------------------------------------------------------------------------------
 * Copyright (c) 2026 Savoir-faire Linux. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import path from 'path'
import * as vscode from 'vscode'
import { type BitBakeSetupDriver } from './BitBakeSetupDriver'
import { BitbakeTerminal } from '../ui/BitbakeTerminal'
import { type ProcessFrontend } from '../utils/ProcessFrontend'
import { finishProcessExecution, type InteractiveProcessResult, type ProcessExecutionOptions } from '../utils/ProcessUtils'

// Limits are UTF-16 code units, not bytes: 8 Ki units/line, 64 Ki units/context,
// 32 Ki units of visible menu labels and at most 256 options. C3's stdout capture
// is separate and intentionally not bounded here.
const LINE_LIMIT = 8 * 1024
const CONTEXT_LIMIT = 64 * 1024
const MENU_LIMIT = 32 * 1024
const OPTION_LIMIT = 256
const TEMPLATE_HEADER = 'Available Configuration Templates:'
const BITBAKE_HEADER = 'Available bitbake configurations:'
const SELECT_CONFIG = 'Please select one of the above configurations by its number:'
const SELECT_BITBAKE = 'Please select one of the above bitbake configurations by its number:'
const SELECT_FRAGMENT = 'Please select one of the above options by its number:'
const SITE_NOTICE = 'A common site.conf file will be created, please check it is correct before running builds'
const DESTINATION_NOTICE = 'Initializing a setup directory in'
// input() does not print a newline itself. Without terminal echo these qualified
// directory-response announcements can start on the physical prompt line.
const DIRECTORY_OUTPUT = [DESTINATION_NOTICE, 'NOTE: Setup already initialized in:']
const INITIAL_GUIDANCE = [
  '\t1) Change the default bitbake-setup settings:',
  '\t\tbitbake-setup settings set default top-dir-prefix <PATH>',
  '\t\tbitbake-setup settings set default top-dir-name <NAME>',
  '\t2) Pass one or more options on the command line to change the top level directory in that invocation only:',
  '\t\tbitbake-setup --setting default top-dir-prefix <PATH> ...',
  '\t\tbitbake-setup --setting default top-dir-name <NAME> ...'
]
type Interaction = NonNullable<ReturnType<NonNullable<ProcessExecutionOptions['interaction']>>>
type Option = vscode.QuickPickItem & { number: number }
type Menu = { header: string, options: Option[], size: number, closed: boolean, invalid: boolean }

function protocolError (reason: string): never {
  throw new Error('Unsupported bitbake-setup interaction: ' + reason)
}

function safeText (text: string): boolean {
  // Includes CR/LF, C0, DEL and C1 terminal controls, without restricting paths,
  // spaces, punctuation or Unicode. Python uses the nonempty input verbatim in
  // os.path.join; absolute paths and ../ components are not forbidden by its CLI.
  // eslint-disable-next-line no-control-regex
  return !/[\x00-\x1f\x7f-\x9f]/.test(text)
}

function directoryError (text: string): string | undefined {
  return !safeText(text) ? 'Directory input must not contain terminal control characters.'
    : text.length > LINE_LIMIT ? 'Directory input exceeds 8192 UTF-16 code units.' : undefined
}

function topContext (top: string): string {
  return path.isAbsolute(top) ? top : `${top} (relative to ${process.cwd()})`
}

function confirmation (prompt: string, detail: string): Interaction {
  return async token => {
    const items = [{ label: 'No', detail, input: 'N\n', refused: true as const }, { label: 'Yes', detail, input: 'y\n' }]
    const answer = await vscode.window.showQuickPick(items, { title: prompt, placeHolder: detail, ignoreFocusOut: true }, token)
    return answer === undefined ? undefined : { input: answer.input, ...(answer.refused === true ? { refused: true } : {}) }
  }
}

// Accept only the inspected init grammar. Do not rely on argparse's ambiguous
// abbreviations, and never allow quiet mode to suppress destination evidence.
function interactiveArgs (args: string[]): string[] {
  let init = false
  let positionalOnly = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (positionalOnly) { continue }
    if (init && arg === '--') { positionalOnly = true; continue }
    if (!arg.startsWith('-')) {
      if (!init) {
        if (arg !== 'init') { protocolError('only init is supported') }
        init = true
      }
      continue
    }
    const [flag, ...equals] = arg.split('=')
    const arities: Record<string, number> = init
      ? { '--source-overrides': 1, '--setup-dir-name': 1, '--skip-selection': 1, '-L': 2, '--use-local-source': 2, '--init-vscode': 0, '--no-init-vscode': 0 }
      : { '-d': 0, '--debug': 0, '--no-network': 0, '--global-settings': 1, '--setting': 3, '--color': 1 }
    const count = arities[flag]
    if (count === undefined || (equals.length > 0 && count !== 1)) { protocolError('unsupported CLI option ' + arg) }
    const values = equals.length > 0 ? [equals.join('=')] : args.slice(i + 1, i + 1 + count)
    if (values.length !== count || values.some(value => value === '' || value.startsWith('--'))) { protocolError('missing CLI option value') }
    if (flag === '--color' && values[0] !== 'never') { protocolError('conflicting color option') }
    if (equals.length === 0) { i += count }
  }
  if (!init) { protocolError('init subcommand is required') }
  return ['--color', 'never', ...args]
}

// The protocol is qualified against Wrynose 33581c84 and the 2.19.0 wheel.
// Keep only the current physical line and semantic evidence, never whole stdout.
class SetupRecognizer {
  private line = ''
  private afterCR = false
  private consumed = false
  private echo: string | undefined
  private suffix = ''
  private directoryReply = false
  private provisioning = false
  private contextSize = 0
  private top: string | undefined
  private initialFresh = false
  private newTop = false
  private site: string | undefined
  private awaitingPath: 'site' | 'destination' | undefined
  private destination: string | undefined
  private directoryReady = false
  private header: string | undefined
  private menu: Menu | undefined

  readonly recognize = (data: string): Interaction | undefined => {
    if (this.provisioning) { return undefined } // C3 still captures output and owns exit, timeout and cancellation.
    let interaction: Interaction | undefined
    for (const char of data) {
      if (char === '\n' && this.afterCR) { this.afterCR = false; continue }
      this.afterCR = char === '\r'
      if (char === '\r' || char === '\n') {
        if (this.consumed && this.suffix !== '' && this.suffix !== this.echo) {
          if (!this.directoryReply || !DIRECTORY_OUTPUT.includes(this.suffix)) { protocolError('incomplete prompt response echo suffix') }
          this.completeLine(this.suffix)
        } else if (!this.consumed) { this.completeLine(this.line) }
        this.line = ''
        this.consumed = false
        this.echo = undefined
        this.suffix = ''
        this.directoryReply = false
        continue
      }
      if (this.consumed) {
        // Before reply handoff only prompt whitespace is allowed. Afterwards an
        // optional exact response echo may follow it; echo is never required.
        // Leading response spaces cannot be distinguished from prompt padding.
        if (this.suffix === '' && char === ' ') { continue }
        this.suffix += char
        if (this.echo === undefined || (!this.echo.startsWith(this.suffix) &&
            !(this.directoryReply && DIRECTORY_OUTPUT.some(line => line.startsWith(this.suffix))))) { protocolError('unexpected prompt suffix') }
        continue
      }
      this.line += char
      if (this.line.length > LINE_LIMIT) { protocolError('line exceeds 8192 UTF-16 code units') }
      if (this.top !== undefined || this.menu !== undefined || this.awaitingPath !== undefined) {
        this.contextSize += char.length
        if (this.contextSize > CONTEXT_LIMIT) { protocolError('context exceeds 65536 UTF-16 code units') }
      }
      // A real input() prompt ends in ': '. Check only that boundary, including
      // when the trailing space arrives in a later chunk; never rescan stdout.
      if (char !== ' ' || !this.line.endsWith(': ')) { continue }
      const next = this.prompt(this.line.slice(0, -1))
      if (next === undefined) { continue }
      if (interaction !== undefined) { protocolError('multiple prompts in one chunk') }
      const final = this.line === 'Continue? (y/N): '
      const directory = this.line.startsWith('Enter setup directory name [')
      interaction = async token => {
        const reply = await next(token)
        if (token.isCancellationRequested) { return undefined }
        if (reply !== undefined) {
          if (this.consumed) {
            this.echo = reply.input.slice(0, -1).replace(/^ */, '')
            this.directoryReply = directory
          }
          // This is the deferred reply handoff boundary, not evidence of a PTY
          // write. C3 alone checks liveness and writes; it provides no write ack.
          // Keep recognizing while the UI is pending, including overlaps.
          if (final && reply.refused !== true) { this.provisioning = true }
        }
        return reply
      }
      this.consumed = true
      this.line = ''
      this.contextSize = 0
      this.header = undefined
    }
    return interaction
  }

  private completeLine (line: string): void {
    if (this.awaitingPath !== undefined) {
      if (!line.startsWith('    ') || line.length === 4 || !safeText(line.slice(4)) ||
          (this.awaitingPath === 'destination' && !path.isAbsolute(line.slice(4)))) { protocolError('missing destination path') }
      const value = line.slice(4)
      if (this.awaitingPath === 'site') {
        // Python's os.path.join preserves ../ and repeated separators in top_dir.
        // Compare its printed spelling instead of normalizing a user's path.
        const expected = this.top === undefined ? undefined : this.top + (this.top.endsWith(path.sep) ? '' : path.sep) + 'site.conf'
        if (value !== expected) { protocolError('inconsistent site.conf destination') }
        this.site = value
      } else {
        this.destination = value
      }
      this.awaitingPath = undefined
      return
    }
    const top = /^NOTE: Bitbake-setup is using (.+) as top directory\.$/.exec(line)
    if (top !== null) {
      if (this.top !== undefined || !safeText(top[1])) { protocolError('ambiguous top directory') }
      this.top = top[1]
      this.initialFresh = true
      this.contextSize = line.length
      return
    }
    if (this.initialFresh && !this.newTop && this.top !== undefined && line === `${this.top} looks like a new top directory. If you would like to use a different directory, answer "n" below and either:`) {
      this.newTop = true
      return
    }
    if (line !== '' && this.initialFresh && !(this.newTop && this.site === undefined && (INITIAL_GUIDANCE.includes(line) || line === SITE_NOTICE))) {
      // Invalidate only the optional initial confirmation generation. Retain the
      // source's top spelling for later directory context when Proceed is omitted.
      this.initialFresh = false
      this.newTop = false
      this.site = undefined
    }
    if (line === SITE_NOTICE) {
      if (!this.initialFresh || !this.newTop || this.site !== undefined) { protocolError('missing or ambiguous site.conf context') }
      this.awaitingPath = 'site'
      return
    }
    if (/^NOTE: Run 'bitbake-setup init --non-interactive .+' to select this configuration non-interactively\.$/.test(line)) {
      if (this.top === undefined || this.directoryReady) { protocolError('missing or ambiguous directory context') }
      this.directoryReady = true
      return
    }
    if (line === DESTINATION_NOTICE) {
      if (this.destination !== undefined || this.menu !== undefined) { protocolError('ambiguous initialization destination') }
      this.awaitingPath = 'destination'
      return
    }
    if (this.destination !== undefined && line !== '') { protocolError('interrupted destination context') }
    if (line === '') {
      if (this.menu !== undefined) { this.menu.closed = true }
      this.header = undefined
      return
    }
    if (this.menu !== undefined || this.header !== undefined) {
      const row = /^([1-9][0-9]*)\. (.+)$/.exec(line)
      if (row !== null || this.menu !== undefined) {
        this.menu ??= { header: this.header!, options: [], size: 0, closed: false, invalid: false }
        const menu = this.menu
        const label = row?.[2].trimEnd() ?? ''
        const number = Number(row?.[1])
        if (menu.closed || row === null || !/\S {2}/.test(row[2]) || label.trim() === '' || !safeText(label) ||
            number !== menu.options.length + 1 || menu.options.some(option => option.label === label)) {
          menu.invalid = true
          return
        }
        if (menu.options.length >= OPTION_LIMIT || menu.size + label.length > MENU_LIMIT) { protocolError('menu exceeds supported limits') }
        menu.options.push({ label, number })
        menu.size += label.length
        return
      }
    }
    // Dynamic fragment descriptions are unindented print_configs headers. They
    // become menu candidates only when immediately followed by numbered rows.
    this.header = /^[^\s].*:$/.test(line) && !line.startsWith('NOTE:') && safeText(line) ? line : undefined
  }

  private prompt (prompt: string): Interaction | undefined {
    if (prompt === 'Apply these changes to the current configuration? (y/N):' ||
        prompt === 'Not a valid number, please try again:' || /^Number .+ not one of .+, please try again:$/.test(prompt)) {
      protocolError('retry or update prompt')
    }
    if (prompt === 'Proceed? (y/N):') {
      if (!this.initialFresh || this.top === undefined || !this.newTop || this.site === undefined || this.menu !== undefined || this.awaitingPath !== undefined || this.destination !== undefined) { protocolError('missing initial confirmation context') }
      const detail = `Top directory: ${topContext(this.top)}. ${SITE_NOTICE}: ${this.site}`
      this.newTop = false
      this.initialFresh = false
      this.site = undefined
      return confirmation('Proceed?', detail)
    }
    if (prompt === 'Continue? (y/N):') {
      if (this.destination === undefined || this.awaitingPath !== undefined) { protocolError('missing final confirmation destination') }
      const destination = this.destination
      this.destination = undefined
      this.top = undefined
      return confirmation('Continue?', `Initialize setup directory: ${destination}`)
    }
    if ([SELECT_CONFIG, SELECT_BITBAKE, SELECT_FRAGMENT].includes(prompt)) {
      const menu = this.menu
      if (menu === undefined || menu.invalid || !menu.closed || menu.options.length === 0 ||
          (prompt === SELECT_CONFIG && menu.header !== TEMPLATE_HEADER) ||
          (prompt === SELECT_BITBAKE && menu.header !== BITBAKE_HEADER) ||
          (prompt === SELECT_FRAGMENT && [TEMPLATE_HEADER, BITBAKE_HEADER].includes(menu.header))) { protocolError('missing, malformed or ambiguous fresh menu') }
      this.menu = undefined
      return async token => {
        const selected = await vscode.window.showQuickPick(menu.options, { title: menu.header, placeHolder: prompt, ignoreFocusOut: true }, token)
        if (selected === undefined) { return undefined }
        if (!menu.options.includes(selected)) { protocolError('selection is not an emitted option') }
        return { input: `${selected.number}\n` }
      }
    }
    const directory = /^Enter setup directory name \[(.+)\]:$/.exec(prompt)
    if (directory !== null) {
      if (!this.directoryReady || this.top === undefined || this.menu !== undefined || directoryError(directory[1]) !== undefined) { protocolError('missing or invalid directory context') }
      this.directoryReady = false
      const top = this.top
      return async token => {
        const text = await vscode.window.showInputBox({
          title: 'Enter setup directory name',
          prompt: `Top directory: ${topContext(top)}. Leave empty to accept ${directory[1]}.`,
          placeHolder: directory[1],
          ignoreFocusOut: true,
          validateInput: directoryError
        }, token)
        if (text === undefined) { return undefined }
        const error = directoryError(text)
        if (error !== undefined) { protocolError(error) }
        return { input: text + '\n' }
      }
    }
    if (prompt.startsWith('Enter setup directory name [') || prompt.startsWith('Please select one of the above ')) { protocolError('malformed supported prompt') }
    return undefined // Unknown output remains subject to C3's existing timeout.
  }
}

/** Run qualified bitbake-setup init prompts through native cancellable VS Code UI.
 * The result describes process exit/refusal/cancellation, not workspace validity.
 * Refusal/cancellation may leave site.conf behind; no rollback is attempted.
 */
export async function runBitbakeSetupInteractive (
  driver: BitBakeSetupDriver,
  args: string[],
  terminalName: string
): Promise<InteractiveProcessResult> {
  const commandArgs = interactiveArgs(args)
  const recognizer = new SetupRecognizer()
  return await finishProcessExecution(async (attach, cancel, token) => {
    const frontend: ProcessFrontend = {
      runProcess: async (spawn, command, options) => await BitbakeTerminal.runProcess(dimensions => {
        const child = spawn(dimensions)
        // C2's setup spawner is synchronous. Attach C3 before returning to C2's
        // terminal frontend so no event can fall into an intervening await gap.
        if ('then' in child) { protocolError('setup spawner must be synchronous') }
        attach(child)
        return child
      }, command, { ...options, cancel, cancellationToken: token })
    }
    return await driver.runBitbakeSetupCommand(commandArgs, terminalName, false, frontend)
  }, { interaction: recognizer.recognize })
}
