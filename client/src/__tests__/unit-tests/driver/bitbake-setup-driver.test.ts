/* --------------------------------------------------------------------------------------------
 * Copyright (c) 2023 Savoir-faire Linux. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import path from 'path'
import { BitBakeSetupDriver } from '../../../driver/BitBakeSetupDriver'
import { type ProcessFrontend } from '../../../utils/ProcessFrontend'
import * as ProcessUtils from '../../../utils/ProcessUtils'
import { createProcessMock } from '../../utils/processMock'
import { BitbakeTerminal } from '../../../ui/BitbakeTerminal'

jest.mock('vscode')

describe('BitBakeSetupDriver', () => {
  let originalEnv: NodeJS.ProcessEnv
  let frontend: ProcessFrontend
  let driver: BitBakeSetupDriver

  beforeEach(() => {
    originalEnv = process.env
    process.env = { ...originalEnv, PATH: '/host/bin', SHELL: '/bin/sh' }
    frontend = { runProcess: jest.fn(async spawn => await spawn(undefined)) }
    driver = new BitBakeSetupDriver(frontend)
  })

  afterEach(() => {
    process.env = originalEnv
    jest.restoreAllMocks()
  })

  it('expands and sanitizes the additional search path setting', async () => {
    driver.loadSettings(
      { bitbakeSetupPath: '${workspaceFolder}/setup$dir' },
      '/workspace'
    )

    const processMock = createProcessMock()
    const spawn = jest.spyOn(ProcessUtils.pty, 'spawn').mockReturnValue(processMock.child)

    await driver.runBitbakeSetupCommand([], 'Setup')

    expect(spawn).toHaveBeenCalledWith('/bin/sh', [
      '-c',
      'exec bitbake-setup "$@"',
      'bitbake-setup'
    ], {
      env: {
        ...process.env,
        PATH: ['/workspace/setupdir', '/host/bin'].join(path.delimiter)
      }
    })
  })

  it('uses the host PATH unchanged when no additional path is configured', async () => {
    driver.loadSettings({})

    const processMock = createProcessMock()
    const spawn = jest.spyOn(ProcessUtils.pty, 'spawn').mockReturnValue(processMock.child)

    await driver.runBitbakeSetupCommand(['--help'], 'Setup', true)

    expect(frontend.runProcess).toHaveBeenCalledWith(expect.any(Function), 'exec bitbake-setup "$@"', {
      name: 'Setup',
      background: true
    })
    expect(spawn).toHaveBeenCalledWith('/bin/sh', [
      '-c',
      'exec bitbake-setup "$@"',
      'bitbake-setup',
      '--help'
    ], {
      env: process.env
    })
  })

  it('passes arguments as shell positional parameters', async () => {
    const processMock = createProcessMock()
    const spawn = jest.spyOn(ProcessUtils.pty, 'spawn').mockReturnValue(processMock.child)
    const args = ['init', '/path with spaces', '$(touch unexpected); $HOME', "quote'\\\""]

    await driver.runBitbakeSetupCommand(args, 'Setup')

    expect(spawn).toHaveBeenCalledWith('/bin/sh', [
      '-c',
      'exec bitbake-setup "$@"',
      'bitbake-setup',
      ...args
    ], {
      env: process.env
    })
  })

  it('propagates frontend errors to the caller', async () => {
    jest.mocked(frontend.runProcess).mockRejectedValue(new Error('spawn failed'))
    await expect(driver.runBitbakeSetupCommand(['--help'], 'Setup')).rejects.toThrow('spawn failed')
  })

  it('returns the spawned child synchronously to the frontend with unchanged default presentation', async () => {
    const processMock = createProcessMock()
    jest.spyOn(ProcessUtils.pty, 'spawn').mockReturnValue(processMock.child)
    let spawned: unknown
    jest.mocked(frontend.runProcess).mockImplementation(async spawn => {
      const child = spawn({ columns: 120, rows: 40 })
      spawned = child
      return await child
    })
    await expect(driver.runBitbakeSetupCommand(['list'], 'Setup')).resolves.toBe(processMock.child)
    expect(spawned).toBe(processMock.child)
    expect(frontend.runProcess).toHaveBeenCalledWith(expect.any(Function), 'exec bitbake-setup "$@"', {
      name: 'Setup', background: false
    })
    expect(ProcessUtils.pty.spawn).toHaveBeenCalledWith('/bin/sh', [
      '-c', 'exec bitbake-setup "$@"', 'bitbake-setup', 'list'
    ], { env: process.env })
  })

  it('uses BitbakeTerminal by default and supports an explicit per-command frontend override', async () => {
    const processMock = createProcessMock()
    const terminal = jest.spyOn(BitbakeTerminal, 'runProcess').mockResolvedValue(processMock.child)
    const defaultDriver = new BitBakeSetupDriver()
    await expect(defaultDriver.runBitbakeSetupCommand(['--help'], 'Default')).resolves.toBe(processMock.child)
    expect(terminal).toHaveBeenCalledTimes(1)
    expect(terminal).toHaveBeenCalledWith(expect.any(Function), 'exec bitbake-setup "$@"', {
      name: 'Default', background: false
    })

    const override: ProcessFrontend = { runProcess: jest.fn().mockResolvedValue(processMock.child) }
    await driver.runBitbakeSetupCommand(['list'], 'Override', true, override)
    expect(override.runProcess).toHaveBeenCalledWith(expect.any(Function), 'exec bitbake-setup "$@"', {
      name: 'Override', background: true
    })
    expect(frontend.runProcess).not.toHaveBeenCalled()
    expect(terminal).toHaveBeenCalledTimes(1)
    // The override does not replace the driver's constructor-injected default.
    jest.spyOn(ProcessUtils.pty, 'spawn').mockReturnValue(processMock.child)
    await driver.runBitbakeSetupCommand([], 'Injected')
    expect(frontend.runProcess).toHaveBeenCalledTimes(1)
    expect(override.runProcess).toHaveBeenCalledTimes(1)
  })

  it.each(['/custom/shell', undefined])('uses the configured shell or /bin/sh fallback (%s)', async shell => {
    if (shell === undefined) { delete process.env.SHELL } else { process.env.SHELL = shell }
    const processMock = createProcessMock()
    const spawn = jest.spyOn(ProcessUtils.pty, 'spawn').mockReturnValue(processMock.child)
    const args = ['', 'a b', 'a;b', '$HOME', '--', '"quoted"', 'line\nbreak']
    const environment = { ...process.env }
    await driver.runBitbakeSetupCommand(args, 'Shell')
    expect(spawn).toHaveBeenCalledWith(shell ?? '/bin/sh', [
      '-c', 'exec bitbake-setup "$@"', 'bitbake-setup', ...args
    ], { env: environment })
    expect(args).toEqual(['', 'a b', 'a;b', '$HOME', '--', '"quoted"', 'line\nbreak'])
    expect(process.env).toEqual(environment)
  })

  it.each(['', undefined])('prepends the configured PATH when host PATH is %s', async hostPath => {
    if (hostPath === undefined) { delete process.env.PATH } else { process.env.PATH = hostPath }
    process.env.SETUP_DRIVER_TEST = 'preserved'
    driver.loadSettings({ bitbakeSetupPath: '/setup/bin' })
    const processMock = createProcessMock()
    const spawn = jest.spyOn(ProcessUtils.pty, 'spawn').mockReturnValue(processMock.child)
    const environment = { ...process.env }
    await driver.runBitbakeSetupCommand(['list'], 'Path')
    expect(spawn).toHaveBeenCalledWith('/bin/sh', [
      '-c', 'exec bitbake-setup "$@"', 'bitbake-setup', 'list'
    ], { env: { ...environment, PATH: '/setup/bin' } })
    expect(process.env).toEqual(environment)
  })
})
