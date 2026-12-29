/* --------------------------------------------------------------------------------------------
 * Copyright (c) 2026 Savoir-faire Linux. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import fs from 'fs'
import os from 'os'
import path from 'path'
import * as vscode from 'vscode'
import { type IPty } from 'node-pty'
import { BitBakeSetupDriver } from '../../../driver/BitBakeSetupDriver'
import { runBitbakeSetupInteractive } from '../../../driver/BitBakeSetupInteraction'
import { BitbakeTerminal } from '../../../ui/BitbakeTerminal'
import { type ProcessRunOptions } from '../../../utils/ProcessFrontend'
import * as ProcessUtils from '../../../utils/ProcessUtils'
import { createProcessMock } from '../../utils/processMock'

jest.mock('vscode', () => ({
  ...jest.requireActual('../../../../../__mocks__/vscode'),
  CancellationTokenSource: jest.requireActual('vscode-jsonrpc').CancellationTokenSource,
  CancellationError: class CancellationError extends Error {},
  window: {
    ...jest.requireActual('../../../../../__mocks__/vscode').window,
    showQuickPick: jest.fn(),
    showInputBox: jest.fn()
  }
}))

const TOP = '/tmp/c4 top/工作'
const TOP_NOTE = `NOTE: Bitbake-setup is using ${TOP} as top directory.\r\n`
const SITE_NOTICE = 'A common site.conf file will be created, please check it is correct before running builds'
// Source-formatted synthetic fixtures, not untouched empirical captures. print_configs
// at Wrynose 33581c84 / wheel 2.19.0 pads names to max Python len + 1 and then
// inserts one space before the full description. PTY line endings are CRLF.
function menu (header: string, rows: Array<[string, string]>): string {
  const width = Math.max(...rows.map(([name]) => Array.from(name).length)) + 1
  return `\r\n${header}:\r\n` + rows.map(([name, description], i) =>
    `${i + 1}. ${name}${' '.repeat(width - Array.from(name).length)} ${description}\r\n`).join('') + '\r\n'
}
const INITIAL_CONTEXT = TOP_NOTE + `${TOP} looks like a new top directory. If you would like to use a different directory, answer "n" below and either:\r\n` +
  '\t1) Change the default bitbake-setup settings:\r\n\t\tbitbake-setup settings set default top-dir-prefix <PATH>\r\n' +
  '\t\tbitbake-setup settings set default top-dir-name <NAME>\r\n' +
  '\t2) Pass one or more options on the command line to change the top level directory in that invocation only:\r\n' +
  '\t\tbitbake-setup --setting default top-dir-prefix <PATH> ...\r\n' +
  '\t\tbitbake-setup --setting default top-dir-name <NAME> ...\r\n\r\n' +
  `${SITE_NOTICE}\r\n    ${TOP}/site.conf\r\n\r\n`
const CONFIG_MENU = menu('Available Configuration Templates', [
  ['oe-nodistro-master', 'OpenEmbedded nodistro master'], ['oe-nodistro-wrynose', 'OpenEmbedded nodistro Wrynose'],
  ['poky-master', 'Poky master'], ['poky-wrynose', 'Poky Wrynose']
])
const BITBAKE_MENU = menu('Available bitbake configurations', [['poky', 'Poky'], ['poky-with-sstate', 'Poky with sstate']])
const MACHINE_MENU = menu('Target machines', [['machine/qemux86-64', 'x86-64 system on QEMU'], ['machine/qemuarm64', 'ARMv8 system on QEMU']])
const DISTRO_MENU = menu('Target distributions', [['distro/poky', 'Yocto Project Reference Distro'], ['distro/poky-tiny', 'Poky alternative optimized for size']])
const DIRECTORY_CONTEXT = TOP_NOTE + "NOTE: Run 'bitbake-setup init --non-interactive poky-wrynose poky distro/poky machine/qemux86-64' to select this configuration non-interactively.\r\n\r\n"
const FINAL_CONTEXT = `Initializing a setup directory in\r\n    ${TOP}/poky-wrynose\r\n`
const cases = [
  { name: 'initial', context: INITIAL_CONTEXT, prompt: 'Proceed? (y/N): ', response: 'y\n' },
  { name: 'template', context: CONFIG_MENU, prompt: 'Please select one of the above configurations by its number: ', response: '1\n' },
  { name: 'bitbake', context: BITBAKE_MENU, prompt: 'Please select one of the above bitbake configurations by its number: ', response: '1\n' },
  { name: 'fragment', context: MACHINE_MENU, prompt: 'Please select one of the above options by its number: ', response: '1\n' },
  { name: 'directory', context: DIRECTORY_CONTEXT, prompt: 'Enter setup directory name [poky-wrynose]: ', response: '\n' },
  { name: 'final', context: FINAL_CONTEXT, prompt: 'Continue? (y/N): ', response: 'y\n' }
]
const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) { await Promise.resolve() } }
const splitCharacters = (text: string): string[] => text.split('') // Also splits UTF-16 surrogate pairs.
function mixedChunks (text: string): string[] {
  const result: string[] = []
  for (let i = 0, size = 1; i < text.length; size = size % 17 + 1) {
    result.push(text.slice(i, i + size)); i += size
  }
  return result
}

describe('runBitbakeSetupInteractive', () => {
  let proc: ReturnType<typeof createProcessMock>
  let driver: BitBakeSetupDriver
  let presentation: ProcessRunOptions | undefined

  beforeEach(() => {
    proc = createProcessMock()
    driver = new BitBakeSetupDriver()
    jest.spyOn(ProcessUtils.pty, 'spawn').mockReturnValue(proc.child)
    jest.spyOn(BitbakeTerminal, 'runProcess').mockImplementation(async (spawn, _command, options) => {
      presentation = options
      return await spawn({ columns: 100, rows: 30 })
    })
    jest.mocked(vscode.window.showQuickPick).mockImplementation(async items => {
      const choices = items as Array<vscode.QuickPickItem>
      return choices.find(item => item.label === 'Yes') ?? choices[0]
    })
    jest.mocked(vscode.window.showInputBox).mockResolvedValue('')
    jest.mocked(proc.child.kill).mockImplementation(() => { proc.exit(143) })
  })

  afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks(); jest.useRealTimers() })

  async function execute (chunks: string[]): Promise<ProcessUtils.InteractiveProcessResult> {
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    for (const chunk of chunks) { proc.data(chunk) }
    await flush()
    proc.exit(0)
    return await completed
  }

  it.each([
    ['supported markers', 'Proceed? (y/N): \r\nEnter setup directory name [example]: \r\nContinue? (y/N): '],
    ['menu and numeric prompt', MACHINE_MENU + cases[3].prompt],
    ['retry marker', 'Not a valid number, please try again: '],
    ['update marker', 'Apply these changes to the current configuration? (y/N): '],
    ['long physical lines', ('x'.repeat(8193) + '\r\n').repeat(9)]
  ])('R1 F01 keeps provisioning %s in C3 capture without reopening recognition', async (_name, output) => {
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    proc.data(FINAL_CONTEXT + cases[5].prompt)
    await flush()
    expect(proc.child.write).toHaveBeenCalledWith('y\n')
    proc.data('y\r\n' + output)
    await flush()
    proc.exit(17)
    const result = await completed
    expect(result).toMatchObject({ status: 17, outcome: 'exited' })
    expect(result.stdout.toString()).toContain(output)
    expect(vscode.window.showQuickPick).toHaveBeenCalledTimes(1)
    expect(vscode.window.showInputBox).not.toHaveBeenCalled()
    expect(proc.child.write).toHaveBeenCalledTimes(1)
    expect(proc.child.kill).not.toHaveBeenCalled()
  })

  it.each([
    INITIAL_CONTEXT + 'unrelated nonblank output\r\n',
    INITIAL_CONTEXT + "NOTE: Run 'bitbake-setup init --non-interactive poky-wrynose' to select this configuration non-interactively.\r\n",
    INITIAL_CONTEXT.replace(SITE_NOTICE, 'unrelated before site.conf\r\n' + SITE_NOTICE),
    INITIAL_CONTEXT.replace(`${TOP} looks like`, `interrupted top evidence\r\n${TOP} looks like`),
    INITIAL_CONTEXT + FINAL_CONTEXT,
    INITIAL_CONTEXT + 'Initializing a setup directory in\r\n'
  ])('R1 F02 rejects stale or interrupted initial context (case %#)', async context => {
    await expect(execute([context + cases[0].prompt])).rejects.toThrow('Unsupported bitbake-setup interaction')
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled()
    expect(proc.child.write).not.toHaveBeenCalled()
  })

  it.each(cases)('R1 F03 rejects a $name marker with an already available same-line suffix', async entry => {
    await expect(execute([entry.context + entry.prompt + 'unrelated suffix'])).rejects.toThrow(/prompt.*suffix/)
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled()
    expect(vscode.window.showInputBox).not.toHaveBeenCalled()
    expect(proc.child.write).not.toHaveBeenCalled()
  })

  it('R1 F03 rejects same-line content received while the response is pending', async () => {
    let answer!: (value: undefined) => void
    jest.mocked(vscode.window.showQuickPick).mockReturnValueOnce(new Promise<undefined>(resolve => { answer = resolve }))
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    const failure = expect(completed).rejects.toThrow(/prompt.*suffix/)
    proc.data(MACHINE_MENU + cases[3].prompt)
    proc.data('unrelated content')
    await flush()
    proc.exit(0)
    answer(undefined)
    await failure
    expect(proc.child.write).not.toHaveBeenCalled()
  })

  it('R1 F03 rejects a malformed suffix after handing a known reply to C3', async () => {
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    const failure = expect(completed).rejects.toThrow(/prompt.*suffix/)
    proc.data(MACHINE_MENU + cases[3].prompt)
    await flush()
    proc.data('1!unexpected\r\n')
    await flush()
    proc.exit(0)
    await failure
    expect(proc.child.write).toHaveBeenCalledTimes(1)
  })

  it.each(['timeout', 'cancel'] as const)('R1 preserves C3 %s during provisioning', async mode => {
    jest.useFakeTimers()
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    proc.data(FINAL_CONTEXT + cases[5].prompt)
    await flush()
    proc.data('x'.repeat(8193)) // No response echo or newline is required in provisioning.
    if (mode === 'timeout') {
      const failure = expect(completed).rejects.toThrow(/Process timed out/)
      await jest.advanceTimersByTimeAsync(ProcessUtils.BITBAKE_TIMEOUT)
      await failure
    } else {
      await presentation!.cancel!(proc.child)
      expect(await completed).toMatchObject({ status: 143, outcome: 'cancelled' })
    }
    expect(proc.child.kill).toHaveBeenCalledTimes(1)
    expect(proc.child.write).toHaveBeenCalledTimes(1)
  })

  it('R1 keeps final-prompt overlaps visible until the deferred decision resolves', async () => {
    let answer!: (value: vscode.QuickPickItem) => void
    jest.mocked(vscode.window.showQuickPick).mockReturnValueOnce(new Promise<vscode.QuickPickItem>(resolve => { answer = resolve }))
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    proc.data(FINAL_CONTEXT + cases[5].prompt)
    const call = jest.mocked(vscode.window.showQuickPick).mock.calls[0]
    proc.data('\r\n' + MACHINE_MENU + cases[3].prompt)
    await expect(completed).rejects.toThrow(/Overlapping process interactions/)
    expect(call[2]!.isCancellationRequested).toBe(true)
    answer((call[0] as vscode.QuickPickItem[])[1])
    await flush()
    expect(proc.child.write).not.toHaveBeenCalled()
    expect(vscode.window.showQuickPick).toHaveBeenCalledTimes(1)
  })

  it('R1 rejects multiple prompts in the final-prompt chunk before opening UI', async () => {
    await expect(execute([FINAL_CONTEXT + cases[5].prompt + '\r\n' + MACHINE_MENU + cases[3].prompt])).rejects.toThrow(/multiple prompts/)
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled()
    expect(proc.child.write).not.toHaveBeenCalled()
  })

  it('R1 prevents an affirmative final UI resolution after process exit from writing', async () => {
    let answer!: (value: vscode.QuickPickItem) => void
    jest.mocked(vscode.window.showQuickPick).mockReturnValueOnce(new Promise<vscode.QuickPickItem>(resolve => { answer = resolve }))
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    proc.data(FINAL_CONTEXT + cases[5].prompt)
    const call = jest.mocked(vscode.window.showQuickPick).mock.calls[0]
    proc.exit(23)
    answer((call[0] as vscode.QuickPickItem[])[1])
    expect(await completed).toMatchObject({ status: 23, outcome: 'exited' })
    await flush()
    expect(proc.child.write).not.toHaveBeenCalled()
    expect(proc.child.kill).not.toHaveBeenCalled()
  })

  it('R1 enters provisioning before synchronous output from C3 write and propagates write failure', async () => {
    jest.mocked(proc.child.write).mockImplementationOnce(() => {
      proc.data('Continue? (y/N): ' + 'x'.repeat(8193))
      throw new Error('PTY write failed')
    })
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    proc.data(FINAL_CONTEXT + cases[5].prompt)
    await expect(completed).rejects.toThrow('PTY write failed')
    expect(vscode.window.showQuickPick).toHaveBeenCalledTimes(1)
    expect(proc.child.kill).toHaveBeenCalledTimes(1)
  })

  it('R1 keeps explicit final refusal distinct from provisioning', async () => {
    jest.mocked(vscode.window.showQuickPick).mockImplementationOnce(async items => (items as vscode.QuickPickItem[])[0])
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    const failure = expect(completed).rejects.toThrow(/retry or update/)
    proc.data(FINAL_CONTEXT + cases[5].prompt)
    await flush()
    proc.data('N\r\nNot a valid number, please try again: ')
    await failure
    expect(proc.child.write).toHaveBeenCalledWith('N\n')
  })

  it.each(cases)('R1 allows trailing spaces and omitted echo after the $name reply', async entry => {
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    splitCharacters(entry.context + entry.prompt + '   ').forEach(proc.data)
    await flush()
    proc.data('  \r'); proc.data('\nordinary output\r'); proc.data('\n')
    proc.exit(0)
    expect(await completed).toMatchObject({ status: 0, outcome: 'exited' })
    expect(proc.child.write).toHaveBeenCalledWith(entry.response)
  })

  it.each(['Continue? (y/N): a', 'Please select one of the above options by its number: ',
    'Enter setup directory name [example]: text', '目录 🐧', '  spaced name  ', '\u00a0name'])('R1 accepts only the exact handed-off directory echo %j', async name => {
    jest.mocked(vscode.window.showInputBox).mockResolvedValueOnce(name)
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    proc.data(DIRECTORY_CONTEXT + cases[4].prompt)
    await flush()
    splitCharacters('  ' + name + '\r\n').forEach(proc.data)
    proc.data(FINAL_CONTEXT + cases[5].prompt)
    await flush()
    proc.exit(0)
    expect((await completed).outcome).toBe('exited')
    expect(jest.mocked(proc.child.write).mock.calls.map(call => call[0])).toEqual([name + '\n', 'y\n'])
    expect(vscode.window.showInputBox).toHaveBeenCalledTimes(1)
    expect(vscode.window.showQuickPick).toHaveBeenCalledTimes(1)
  })

  it.each(['', 'custom name'])('R1 allows source-qualified directory output without echo for reply %j', async name => {
    jest.mocked(vscode.window.showInputBox).mockResolvedValueOnce(name)
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    proc.data(DIRECTORY_CONTEXT + cases[4].prompt)
    await flush()
    splitCharacters(FINAL_CONTEXT + cases[5].prompt).forEach(proc.data)
    await flush()
    proc.exit(0)
    expect((await completed).outcome).toBe('exited')
    expect(proc.child.write).toHaveBeenCalledTimes(2)
  })

  it('R1 preserves source-qualified no-echo early exit for an existing setup', async () => {
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    proc.data(DIRECTORY_CONTEXT + cases[4].prompt)
    await flush()
    proc.data(`NOTE: Setup already initialized in:\r\n    ${TOP}/existing\r\nUse 'bitbake-setup status' to check it.\r\n`)
    proc.exit(0)
    expect((await completed).outcome).toBe('exited')
    expect(proc.child.write).toHaveBeenCalledTimes(1)
  })

  it('R1 permits the qualified blank lines in a fresh initial generation', async () => {
    await execute(splitCharacters(INITIAL_CONTEXT.replace(/\r\n\r\n/g, '\r\n\r\n\r\n') + cases[0].prompt))
    expect(proc.child.write).toHaveBeenCalledWith('y\n')
  })

  describe.each(cases)('$name framing', entry => {
    it.each(Array.from({ length: entry.prompt.length + 1 }, (_, i) => i))('accepts prompt split at UTF-16 position %i', async index => {
      await execute([entry.context, entry.prompt.slice(0, index), entry.prompt.slice(index)])
      expect(proc.child.write).toHaveBeenCalledTimes(1)
      expect(proc.child.write).toHaveBeenCalledWith(entry.response)
    })
    it.each(['characters', 'one chunk', 'mixed'] as const)('accepts %s including context', async mode => {
      const text = entry.context + entry.prompt
      await execute(mode === 'characters' ? splitCharacters(text) : mode === 'mixed' ? mixedChunks(text) : [text])
      expect(proc.child.write).toHaveBeenCalledTimes(1)
      expect(proc.child.write).toHaveBeenCalledWith(entry.response)
    })
    it('dismisses the UI with no terminal write', async () => {
      jest.mocked(vscode.window.showQuickPick).mockResolvedValue(undefined)
      jest.mocked(vscode.window.showInputBox).mockResolvedValue(undefined)
      const result = await execute([entry.context + entry.prompt])
      expect(result.outcome).toBe('cancelled')
      expect(proc.child.write).not.toHaveBeenCalled()
      expect(proc.child.kill).toHaveBeenCalledTimes(1)
    })
  })

  it('handles the source-reconstructed sequence, consecutive fragments, echoed input and final refusal at exit zero', async () => {
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    jest.mocked(vscode.window.showQuickPick).mockImplementation(async items => {
      const choices = items as Array<vscode.QuickPickItem>
      return choices.find(item => item.label.startsWith('poky-wrynose')) ?? choices.find(item => item.label === 'Yes') ?? choices[0]
    })
    const stages = [cases[0].context + cases[0].prompt, CONFIG_MENU + cases[1].prompt, BITBAKE_MENU + cases[2].prompt,
      MACHINE_MENU + cases[3].prompt, DISTRO_MENU + cases[3].prompt,
      DIRECTORY_CONTEXT.slice(TOP_NOTE.length) + cases[4].prompt, FINAL_CONTEXT + cases[5].prompt]
    for (let i = 0; i < stages.length; i++) {
      if (i === stages.length - 1) { jest.mocked(vscode.window.showQuickPick).mockImplementationOnce(async items => (items as vscode.QuickPickItem[])[0]) }
      mixedChunks(stages[i]).forEach(proc.data)
      await flush()
      // Space fragments arrive after recognition; PTY echoes the exact response.
      proc.data(' '); proc.data('  ')
      const response = jest.mocked(proc.child.write).mock.calls[i][0]
      splitCharacters(response.toString().replace('\n', '\r\n')).forEach(proc.data)
    }
    proc.exit(0)
    const result = await completed
    expect(jest.mocked(proc.child.write).mock.calls.map(call => call[0])).toEqual(['y\n', '4\n', '1\n', '1\n', '1\n', '\n', 'N\n'])
    expect(result).toMatchObject({ status: 0, outcome: 'refused' })
    expect(vscode.window.showQuickPick).toHaveBeenCalledTimes(6)
    expect(vscode.window.showInputBox).toHaveBeenCalledTimes(1)
    expect(proc.child.kill).not.toHaveBeenCalled()
  })

  it.each(['interaction chunks', 'characters', 'mixed'] as const)('replays the normalized actual 2.19.0 PTY capture with %s', async mode => {
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/bitbake-setup-interaction/init-final-refusal.json'), 'utf8')) as { transcript: string }
    const choices = ['Yes', 'poky-wrynose', 'poky', 'machine/qemux86-64', 'distro/poky', 'No']
    jest.mocked(vscode.window.showQuickPick).mockImplementation(async items => {
      const wanted = choices.shift()!
      return (items as vscode.QuickPickItem[]).find(item => item.label === wanted || item.label.startsWith(wanted + ' '))
    })
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    const markers = [cases[0].prompt, cases[1].prompt, cases[2].prompt, cases[3].prompt, cases[3].prompt, cases[4].prompt, cases[5].prompt]
    let offset = 0
    for (const marker of markers) {
      const index = fixture.transcript.indexOf(marker, offset)
      expect(index).toBeGreaterThanOrEqual(offset)
      const end = index + marker.length
      const text = fixture.transcript.slice(offset, end)
      const chunks = mode === 'characters' ? splitCharacters(text) : mode === 'mixed' ? mixedChunks(text) : [text]
      chunks.forEach(proc.data)
      await flush()
      offset = end
    }
    proc.data(fixture.transcript.slice(offset))
    proc.exit(0)
    expect(await completed).toMatchObject({ status: 0, outcome: 'refused' })
    expect(jest.mocked(proc.child.write).mock.calls.map(call => call[0])).toEqual(['y\n', '4\n', '1\n', '1\n', '1\n', '\n', 'N\n'])
    expect(choices).toEqual([])
  })

  it.each([cases[0], cases[5]])('preserves explicit $name refusal and actual confirmation context', async entry => {
    jest.mocked(vscode.window.showQuickPick).mockImplementationOnce(async items => (items as vscode.QuickPickItem[])[0])
    const result = await execute([entry.context + entry.prompt])
    expect(result).toMatchObject({ status: 0, outcome: 'refused' })
    expect(proc.child.write).toHaveBeenCalledWith('N\n')
    const options = jest.mocked(vscode.window.showQuickPick).mock.calls[0][1]!
    expect(options.placeHolder).toContain(TOP)
    expect(options.placeHolder).toContain(entry.name === 'initial' ? `${TOP}/site.conf` : `${TOP}/poky-wrynose`)
  })

  it.each(['/tmp/../top//workspace', '/tmp/trailing/', '../relative top'])('preserves Python path spelling in initial confirmation %j', async top => {
    const text = INITIAL_CONTEXT.split(`${TOP}/site.conf`).join(top + (top.endsWith('/') ? '' : '/') + 'site.conf').split(TOP).join(top)
    await execute([text + cases[0].prompt])
    expect(proc.child.write).toHaveBeenCalledWith('y\n')
    expect(jest.mocked(vscode.window.showQuickPick).mock.calls[0][1]!.placeHolder).toContain(top)
    if (!path.isAbsolute(top)) { expect(jest.mocked(vscode.window.showQuickPick).mock.calls[0][1]!.placeHolder).toContain(globalThis.process.cwd()) }
  })

  it.each(['', 'custom dir', '../sibling', '/absolute/path', '目录 🐧', 'name; $x `echo`'])('encodes directory %j without rewriting', async text => {
    jest.mocked(vscode.window.showInputBox).mockResolvedValueOnce(text)
    await execute([DIRECTORY_CONTEXT + cases[4].prompt])
    expect(proc.child.write).toHaveBeenCalledWith(text + '\n')
    expect(jest.mocked(vscode.window.showInputBox).mock.calls[0][0]!.validateInput!('')).toBeUndefined()
  })

  it.each(['a\nb', 'a\rb', '\x00', '\x03', '\x1b[A', '\x7f', '\x85', 'a'.repeat(8193)])('rejects terminal injection or oversized directory %j', async text => {
    jest.mocked(vscode.window.showInputBox).mockResolvedValueOnce(text)
    await expect(execute([DIRECTORY_CONTEXT + cases[4].prompt])).rejects.toThrow('Unsupported bitbake-setup interaction')
    expect(proc.child.write).not.toHaveBeenCalled()
    expect(jest.mocked(vscode.window.showInputBox).mock.calls[0][0]!.validateInput!(text)).toBeDefined()
  })

  it('preserves complete Unicode labels and actual option numbers', async () => {
    jest.mocked(vscode.window.showQuickPick).mockImplementationOnce(async items => (items as vscode.QuickPickItem[])[1])
    await execute(splitCharacters(menu('动态选择 🐧', [['a', '説明 🐧'], ['long 名称', '完全な説明']]) + cases[3].prompt))
    const items = jest.mocked(vscode.window.showQuickPick).mock.calls[0][0] as vscode.QuickPickItem[]
    expect(items.map(item => item.label)).toEqual(['a        説明 🐧', 'long 名称  完全な説明'])
    expect(proc.child.write).toHaveBeenCalledWith('2\n')
  })

  it('supports omitted selection stages and an omitted directory-name prompt', async () => {
    const completed = runBitbakeSetupInteractive(driver, ['init', '--setup-dir-name', 'fixed'], 'C4')
    proc.data(TOP_NOTE + 'NOTE: A site.conf file already exists. Please remove it if you would like to replace it with a default one\r\n')
    proc.data('Selecting the only available configuration poky-wrynose\r\nSelecting the only available bitbake configuration poky\r\n')
    proc.data(FINAL_CONTEXT + cases[5].prompt)
    await flush(); proc.exit(0)
    expect((await completed).outcome).toBe('exited')
    expect(proc.child.write).toHaveBeenCalledWith('y\n')
    expect(vscode.window.showQuickPick).toHaveBeenCalledTimes(1)
  })

  it.each([
    '1. a  A\r\n1. b  B\r\n', '2. a  A\r\n', '1. a  A\r\n3. b  B\r\n',
    '0. a  A\r\n', '-1. a  A\r\n', '01. a  A\r\n', '1) a A\r\n', '1.   \r\n',
    '1. a\x1b[0m\r\n', '1. a  A\r\nwrapped description\r\n', '',
    '1. a\r\n', '1. a  A\r\n2. a  A\r\n'
  ])('rejects malformed or incomplete menu rows %j', async rows => {
    await expect(execute(['\r\nTarget machines:\r\n' + rows + '\r\n' + cases[3].prompt])).rejects.toThrow(/menu/)
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled()
  })

  it.each([
    cases[1].prompt, cases[2].prompt, cases[3].prompt,
    MACHINE_MENU + cases[1].prompt, CONFIG_MENU + cases[2].prompt, CONFIG_MENU + cases[3].prompt,
    MACHINE_MENU + DISTRO_MENU + cases[3].prompt,
    'Target machines:\r\n1. a  A\r\n' + cases[3].prompt,
    MACHINE_MENU + 'ordinary intervening output\r\n' + cases[3].prompt
  ])('rejects missing, stale-kind or ambiguous menu context %j', async text => {
    await expect(execute([text])).rejects.toThrow(/menu/)
    expect(proc.child.write).not.toHaveBeenCalled()
  })

  it('rejects reuse of a consumed menu', async () => {
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    proc.data(MACHINE_MENU + cases[3].prompt); await flush()
    proc.data('1\r\n' + cases[3].prompt)
    await expect(completed).rejects.toThrow(/fresh menu/)
    expect(proc.child.write).toHaveBeenCalledTimes(1)
    expect(vscode.window.showQuickPick).toHaveBeenCalledTimes(1)
  })

  it.each([
    cases[0].prompt, cases[5].prompt, cases[4].prompt,
    TOP_NOTE + cases[0].prompt,
    INITIAL_CONTEXT.replace(`${TOP}/site.conf`, '/wrong/site.conf') + cases[0].prompt,
    INITIAL_CONTEXT.replace(`    ${TOP}/site.conf\r\n`, '') + cases[0].prompt,
    INITIAL_CONTEXT.replace(TOP_NOTE, '') + cases[0].prompt,
    FINAL_CONTEXT.replace(`    ${TOP}`, '    relative') + cases[5].prompt,
    'Initializing a setup directory in\r\n' + cases[5].prompt,
    FINAL_CONTEXT + 'explanatory output\r\n' + cases[5].prompt,
    TOP_NOTE + TOP_NOTE + cases[4].prompt,
    DIRECTORY_CONTEXT + 'Enter setup directory name []: ',
    MACHINE_MENU + 'Please select one of the above things by its number: '
  ])('fails closed on missing, inconsistent or malformed essential context %j', async text => {
    await expect(execute([text])).rejects.toThrow('Unsupported bitbake-setup interaction')
    expect(proc.child.write).not.toHaveBeenCalled()
  })

  it.each(['Not a valid number, please try again: ', 'Number 9 not one of [1, 2], please try again: ', 'Apply these changes to the current configuration? (y/N): '])('rejects unsupported protocol %j', async text => {
    await expect(execute(splitCharacters(text))).rejects.toThrow(/retry or update/)
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled()
  })

  it('ignores ordinary documentation, explanatory numbering and prompt substrings', async () => {
    const text = 'Documentation: Proceed? (y/N): \r\nExamples:\r\n1) Change settings\r\n2) Pass options\r\n' +
      'The prompt is Please select one of the above options by its number: \r\n' +
      'Example: Enter setup directory name [example]: \r\nExample: Continue? (y/N): \r\n'
    expect((await execute(mixedChunks(text))).outcome).toBe('exited')
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled()
    expect(vscode.window.showInputBox).not.toHaveBeenCalled()
    expect(proc.child.write).not.toHaveBeenCalled()
  })

  it('leaves unknown prompts to the existing C3 timeout', async () => {
    jest.useFakeTimers()
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    const failure = expect(completed).rejects.toThrow(/Process timed out/)
    proc.data('Some future prompt: ')
    await jest.advanceTimersByTimeAsync(ProcessUtils.BITBAKE_TIMEOUT)
    await failure
    expect(proc.child.kill).toHaveBeenCalledTimes(1)
    expect(proc.child.write).not.toHaveBeenCalled()
  })

  it.each([
    'x'.repeat(8193),
    TOP_NOTE + ('x'.repeat(8000) + '\r\n').repeat(9),
    menu('Target machines', Array.from({ length: 257 }, (_, i) => [`option${i}`, ''] as [string, string])),
    menu('Target machines', Array.from({ length: 40 }, (_, i) => [`option${i}`, 'x'.repeat(1000)] as [string, string])),
    'Initializing a setup directory in\r\n    /' + 'x'.repeat(8192)
  ])('rejects supported recognition limits (case %#)', async text => {
    await expect(execute(mixedChunks(text))).rejects.toThrow(/exceeds/)
    expect(proc.child.write).not.toHaveBeenCalled()
  })

  it('does not retain ordinary long-running output', async () => {
    await execute(Array.from({ length: 10000 }, () => 'ordinary output without semantic context\r\n'))
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled()
  })

  it('releases destination context after final confirmation for long-running output', async () => {
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    proc.data(TOP_NOTE + FINAL_CONTEXT + cases[5].prompt)
    await flush()
    proc.data('y\r\n')
    for (let i = 0; i < 10000; i++) { proc.data('ordinary build output\r\n') }
    proc.exit(0)
    expect((await completed).outcome).toBe('exited')
  })

  it('rejects two prompts in one chunk before any UI or response', async () => {
    await expect(execute([MACHINE_MENU + cases[3].prompt + '\r\n' + DISTRO_MENU + cases[3].prompt])).rejects.toThrow(/multiple prompts/)
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled()
    expect(proc.child.write).not.toHaveBeenCalled()
  })

  it('lets C3 reject overlapping UI and cancel the original interaction token', async () => {
    jest.mocked(vscode.window.showQuickPick).mockImplementation(() => new Promise(() => {}))
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    proc.data(MACHINE_MENU + cases[3].prompt)
    const token = jest.mocked(vscode.window.showQuickPick).mock.calls[0][2]!
    proc.data('\r\n' + DISTRO_MENU + cases[3].prompt)
    await expect(completed).rejects.toThrow(/Overlapping process interactions/)
    expect(token.isCancellationRequested).toBe(true)
    expect(vscode.window.showQuickPick).toHaveBeenCalledTimes(1)
  })

  it.each(cases)('forwards a cancellable $name UI token and prevents late writes after exit', async entry => {
    let answer!: (value: undefined) => void
    const pending = new Promise<undefined>(resolve => { answer = resolve })
    jest.mocked(vscode.window.showQuickPick).mockReturnValue(pending)
    jest.mocked(vscode.window.showInputBox).mockReturnValue(pending)
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    proc.data(entry.context + entry.prompt)
    const call = entry.name === 'directory' ? jest.mocked(vscode.window.showInputBox).mock.calls[0] : jest.mocked(vscode.window.showQuickPick).mock.calls[0].slice(1)
    const token = call[1] as vscode.CancellationToken
    expect(token.isCancellationRequested).toBe(false)
    proc.exit(7)
    expect(token.isCancellationRequested).toBe(true)
    answer(undefined)
    expect((await completed).status).toBe(7)
    expect(proc.child.write).not.toHaveBeenCalled()
    expect(proc.child.kill).not.toHaveBeenCalled()
  })

  it('attaches lifecycle immediately after synchronous spawn and forwards managed cancellation and startup token', async () => {
    jest.mocked(BitbakeTerminal.runProcess).mockImplementationOnce(async (spawn, _command, options) => {
      presentation = options
      const child = spawn(undefined)
      expect(child).toBe(proc.child)
      expect(proc.child.onData).toHaveBeenCalled()
      expect(proc.child.onExit).toHaveBeenCalled()
      proc.data('early output\r\n')
      return await child
    })
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'Specific terminal')
    expect(presentation).toMatchObject({ name: 'Specific terminal', background: false, cancel: expect.any(Function), cancellationToken: expect.any(Object) })
    expect(presentation!.cancellationToken!.isCancellationRequested).toBe(false)
    await presentation!.cancel!(proc.child)
    expect((await completed).outcome).toBe('cancelled')
    expect(presentation!.cancellationToken!.isCancellationRequested).toBe(true)
    expect(proc.child.kill).toHaveBeenCalledTimes(1)
  })

  it('runs through the real C1 terminal frontend and C2 spawner with C3 reply ownership', async () => {
    jest.mocked(BitbakeTerminal.runProcess).mockRestore()
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4 terminal integration')
    await flush()
    expect(ProcessUtils.pty.spawn).toHaveBeenCalledTimes(1)
    proc.data(FINAL_CONTEXT + cases[5].prompt)
    await flush()
    expect(proc.child.write).toHaveBeenCalledWith('y\n')
    proc.exit(0)
    expect((await completed).outcome).toBe('exited')
    expect(vscode.window.createTerminal).toHaveBeenCalled()
  })

  it('cancels delayed frontend startup without spawning after the deadline', async () => {
    jest.useFakeTimers()
    jest.mocked(BitbakeTerminal.runProcess).mockImplementationOnce(async (_spawn, _command, options) => await new Promise((_resolve, reject) => {
      presentation = options
      options!.cancellationToken!.onCancellationRequested(() => { reject(new Error('startup cancelled')) })
    }))
    const completed = runBitbakeSetupInteractive(driver, ['init'], 'C4')
    const failure = expect(completed).rejects.toThrow(/Process timed out/)
    await jest.advanceTimersByTimeAsync(ProcessUtils.BITBAKE_TIMEOUT)
    await failure
    expect(presentation!.cancellationToken!.isCancellationRequested).toBe(true)
    expect(ProcessUtils.pty.spawn).not.toHaveBeenCalled()
  })

  it('preserves caller arguments, driver PATH, shell composition and terminal presentation', async () => {
    driver.loadSettings({ bitbakeSetupPath: '/custom setup/bin' })
    const args = ['--no-network', '--global-settings', '/tmp/settings with spaces', '--setting', 'default', 'top-dir-name', 'init', 'init', 'config; literal', '--setup-dir-name=dir with spaces']
    const original = [...args]
    Object.freeze(args)
    const completed = runBitbakeSetupInteractive(driver, args, 'Named terminal')
    proc.exit(0); await completed
    expect(args).toEqual(original)
    const [shell, argv, options] = jest.mocked(ProcessUtils.pty.spawn).mock.calls[0]
    expect(shell).toBe(globalThis.process.env.SHELL ?? '/bin/sh')
    expect(argv).toEqual(['-c', 'exec bitbake-setup "$@"', 'bitbake-setup', '--color', 'never', ...args])
    expect(options!.env!.PATH).toBe(['/custom setup/bin', globalThis.process.env.PATH].filter(Boolean).join(path.delimiter))
    expect(presentation).toMatchObject({ name: 'Named terminal', background: false })
  })

  it.each([
    [], ['list'], ['update'], ['init', '--non-interactive'], ['init', '--non-i'], ['--color', 'always', 'init'],
    ['--color=auto', 'init'], ['init', '--color', 'never'], ['--quiet', 'init'], ['-q', 'init'], ['--unknown', 'init'],
    ['--setting', 'default', 'init'], ['--global-settings'], ['init', '--source-overrides'], ['--help'], ['init', '--use-local-source', 'one']
  ].map(args => ({ args })))('rejects unsupported or conflicting CLI arguments $args before spawn', async ({ args }) => {
    await expect(runBitbakeSetupInteractive(driver, args, 'C4')).rejects.toThrow(/Unsupported/)
    expect(ProcessUtils.pty.spawn).not.toHaveBeenCalled()
    expect(BitbakeTerminal.runProcess).not.toHaveBeenCalled()
  })

  it.each([
    ['--color', 'never', 'init'], ['--color=never', '--debug', 'init'],
    ['--global-settings=/tmp/a', '--setting', 'default', 'registry', '/local', 'init', '--source-overrides=a.json', '--skip-selection', 'machine', '-L', 'source', '/local', '--no-init-vscode'],
    ['init', '--', '--literal-config']
  ].map(args => ({ args })))('accepts qualified CLI argument grammar $args', async ({ args }) => {
    const completed = runBitbakeSetupInteractive(driver, args, 'C4')
    proc.exit(0)
    expect((await completed).outcome).toBe('exited')
    expect(jest.mocked(ProcessUtils.pty.spawn).mock.calls[0][1]).toEqual(['-c', 'exec bitbake-setup "$@"', 'bitbake-setup', '--color', 'never', ...args])
  })

  it('propagates spawn failures', async () => {
    jest.mocked(ProcessUtils.pty.spawn).mockImplementationOnce(() => { throw new Error('spawn failed') })
    await expect(runBitbakeSetupInteractive(driver, ['init'], 'C4')).rejects.toThrow('spawn failed')
  })

  it('returns the C3 result object unchanged', async () => {
    const expected = { outcome: 'refused', status: 0 } as ProcessUtils.InteractiveProcessResult
    // Preserve the overloaded function's public types outside this test-local spy.
    const spy = jest.spyOn(ProcessUtils, 'finishProcessExecution')
    spy.mockResolvedValueOnce(expected)
    expect(await runBitbakeSetupInteractive(driver, ['init'], 'C4')).toBe(expected)
  })

  it('contains no direct PTY write, kill or dispose operations', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../../driver/BitBakeSetupInteraction.ts'), 'utf8')
    expect(source).not.toMatch(/\.(write|kill|dispose)\s*\(/)
    expect(source.match(/^export /gm)).toHaveLength(1)
  })
})

// Explicit opt-in; ordinary regression never depends on research installations.
// This executes the actual adapter, C2 driver, C3 lifecycle and node-pty. Native
// UI is replaced by sequential deterministic decisions; Electron is not tested.
const realPtyTest = process.env.BITBAKE_SETUP_C4_PTY === '1' ? it : it.skip
realPtyTest('qualifies installed bitbake-setup 2.19.0 through the actual adapter, refusing before acquisition', async () => {
  function configuredPath (name: string): string {
    const value = process.env[name]
    if (value === undefined || !path.isAbsolute(value)) { throw new Error(`${name} must identify an absolute path when BITBAKE_SETUP_C4_PTY=1`) }
    return value
  }
  const executable = configuredPath('BITBAKE_SETUP_C4_EXECUTABLE')
  const registry = configuredPath('BITBAKE_SETUP_C4_REGISTRY')
  const artifact = configuredPath('BITBAKE_SETUP_C4_EVIDENCE')
  try {
    if (path.basename(executable) !== 'bitbake-setup' || !fs.statSync(executable).isFile()) { throw new Error('expected a bitbake-setup executable file') }
    fs.accessSync(executable, fs.constants.X_OK)
  } catch (error) { throw new Error(`Invalid BITBAKE_SETUP_C4_EXECUTABLE: ${String(error)}`) }
  try {
    if (!fs.statSync(registry).isDirectory()) { throw new Error('expected a local registry directory') }
    fs.accessSync(registry, fs.constants.R_OK | fs.constants.X_OK)
    JSON.parse(fs.readFileSync(path.join(registry, 'configurations/poky-wrynose.conf.json'), 'utf8'))
  } catch (error) { throw new Error(`Invalid BITBAKE_SETUP_C4_REGISTRY: ${String(error)}`) }
  await fs.promises.mkdir(artifact, { recursive: true })
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'bitbake-c4-'))
  const decisions: Array<{ title: string | undefined, labels?: string[], choice: string | undefined }> = []
  const transmitted: string[] = []
  const exits: Array<{ exitCode: number, signal?: number }> = []
  const spawned: Array<{ pid: number, shell: string, argv: string[] | string }> = []
  let child: IPty | undefined
  let raw = ''
  const observed: Array<{ dispose: () => void }> = []
  const actualSpawn = ProcessUtils.pty.spawn.bind(ProcessUtils.pty)
  const selected = ['Yes', 'poky-wrynose', 'poky', 'machine/qemux86-64', 'distro/poky', 'No']
  let result: ProcessUtils.InteractiveProcessResult | undefined
  let probeError: unknown
  let cleanupError: unknown
  let resolveExit!: () => void
  const exitObserved = new Promise<void>(resolve => { resolveExit = resolve })
  let watchdog!: ReturnType<typeof setTimeout>
  const deadline = new Promise<never>((_resolve, reject) => { watchdog = setTimeout(() => { reject(new Error('Probe exceeded 20000ms')) }, 20000) })
  try {
    jest.spyOn(ProcessUtils.pty, 'spawn').mockImplementation((...args) => {
      child = actualSpawn(...args)
      spawned.push({ pid: child.pid, shell: args[0], argv: args[1] })
      const write = child.write.bind(child)
      jest.spyOn(child, 'write').mockImplementation(input => { transmitted.push(input.toString()); write(input) })
      observed.push(child.onData(data => { raw += data }))
      observed.push(child.onExit(event => { exits.push(event); resolveExit() }))
      return child
    })
    jest.spyOn(BitbakeTerminal, 'runProcess').mockImplementation(async (spawn) => await spawn(undefined))
    jest.mocked(vscode.window.showQuickPick).mockImplementation(async (items, options) => {
      const choices = items as vscode.QuickPickItem[]
      const wanted = selected.shift()
      const choice = choices.find(item => item.label === wanted || item.label.startsWith(wanted! + ' '))
      decisions.push({ title: options?.title, labels: choices.map(item => item.label), choice: choice?.label })
      if (choice === undefined) { throw new Error('Unexpected real PTY menu') }
      return choice
    })
    jest.mocked(vscode.window.showInputBox).mockImplementation(async options => {
      decisions.push({ title: options?.title, choice: '' })
      return ''
    })
    const driver = new BitBakeSetupDriver()
    // C2's setting prepends a directory to PATH; it is not an executable path.
    driver.loadSettings({ bitbakeSetupPath: path.dirname(executable) })
    const args = ['--no-network', '--global-settings', path.join(root, 'settings.conf'),
      '--setting', 'default', 'top-dir-prefix', root, '--setting', 'default', 'top-dir-name', 'probe-workspace',
      '--setting', 'default', 'registry', registry, 'init']
    result = await Promise.race([runBitbakeSetupInteractive(driver, args, 'C4 real PTY'), deadline])
    const siteExists = fs.existsSync(path.join(root, 'probe-workspace/site.conf'))
    const layersExist = fs.existsSync(path.join(root, 'probe-workspace/poky-wrynose/layers'))
    expect(result).toMatchObject({ outcome: 'refused', status: 0 })
    expect(exits).toEqual([{ exitCode: 0, signal: 0 }])
    expect(transmitted).toEqual(['y\n', '4\n', '1\n', '1\n', '1\n', '\n', 'N\n'])
    expect(decisions.map(item => item.title)).toEqual(['Proceed?', 'Available Configuration Templates:', 'Available bitbake configurations:', 'Target machines:', 'Target distributions:', 'Enter setup directory name', 'Continue?'])
    expect(siteExists).toBe(true)
    expect(layersExist).toBe(false)
    expect(selected).toEqual([])
    expect(spawned).toHaveLength(1)
  } catch (error) {
    probeError = error
  } finally {
    clearTimeout(watchdog)
    if (child !== undefined && exits.length === 0) {
      let timer!: ReturnType<typeof setTimeout>
      try {
        child.kill()
        await Promise.race([exitObserved, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { reject(new Error('Probe child exit unconfirmed')) }, 3000) })])
      } catch (error) { cleanupError = error } finally { clearTimeout(timer) }
    }
    await fs.promises.writeFile(path.join(artifact, 'real-pty-raw.txt'), raw)
    await fs.promises.writeFile(path.join(artifact, 'real-pty.json'), JSON.stringify({
      root, executable, registry, spawned, decisions, transmitted, exits, outcome: result?.outcome, status: result?.status,
      siteExists: fs.existsSync(path.join(root, 'probe-workspace/site.conf')),
      layersExist: fs.existsSync(path.join(root, 'probe-workspace/poky-wrynose/layers')),
      failure: probeError === undefined ? undefined : String(probeError)
    }, null, 2))
    observed.forEach(subscription => { subscription.dispose() })
    jest.restoreAllMocks()
    const exitConfirmed = child === undefined || exits.length > 0
    if (exitConfirmed) {
      try { await fs.promises.rm(root, { recursive: true, force: true }) } catch (error) { cleanupError = error }
    }
    await fs.promises.writeFile(path.join(artifact, 'real-pty-cleanup.json'), JSON.stringify({
      root, removed: !fs.existsSync(root), exitConfirmed, spawned, exits,
      failure: cleanupError === undefined ? undefined : String(cleanupError)
    }, null, 2))
  }
  if (cleanupError !== undefined) { throw new Error(`Probe cleanup failed: ${String(cleanupError)}; probe failure: ${String(probeError)}`) }
  if (probeError !== undefined) { throw probeError }
}, 30000)
