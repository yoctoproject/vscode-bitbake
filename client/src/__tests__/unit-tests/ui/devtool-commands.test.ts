/* --------------------------------------------------------------------------------------------
 * Copyright (c) 2023 Savoir-faire Linux. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import * as vscode from 'vscode'
import type childProcess from 'child_process'
import { BitbakeWorkspace } from '../../../ui/BitbakeWorkspace'
import { BitBakeProjectScanner } from '../../../driver/BitBakeProjectScanner'
import { mockVscodeExtensionContext } from '../../utils/vscodeMock'
import { setBitbakeESDKMode } from '../../../driver/BitbakeESDK'
import { BitbakeDriver } from '../../../driver/BitbakeDriver'
import { addDevtoolDebugBuild, registerDevtoolCommands } from '../../../ui/DevtoolCommands'
import { clientNotificationManager } from '../../../ui/ClientNotificationManager'
import * as ProcessUtils from '../../../utils/ProcessUtils'
import { LanguageClient } from 'vscode-languageclient/node'
import { IPty } from 'node-pty'
import { BitbakeScanResult } from '../../../lib/src/types/BitbakeScanResult'

jest.mock('vscode')

function mockExtensionContext (bitBakeProjectScanner: BitBakeProjectScanner): (...args: unknown[]) => unknown {
  const bitbakeWorkspace = new BitbakeWorkspace()
  const contextMock = mockVscodeExtensionContext()
  const clientMock = jest.fn() as unknown as LanguageClient

  let ideSDKCommand = () => {}
  vscode.commands.registerCommand = jest.fn().mockImplementation(
    (command: string, callback: (...args: unknown[]) => unknown): void => {
      if (command === 'bitbake.devtool-ide-sdk') {
        ideSDKCommand = callback
      }
    })
  registerDevtoolCommands(contextMock, bitbakeWorkspace, bitBakeProjectScanner, clientMock)
  expect(ideSDKCommand).toBeDefined()
  return ideSDKCommand
}

describe('Devtool ide-sdk command', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  it('should detect missing settings', async () => {
    const bitBakeProjectScanner = new BitBakeProjectScanner(new BitbakeDriver())
    const ideSDKCommand = mockExtensionContext(bitBakeProjectScanner)

    clientNotificationManager.showSDKConfigurationError = jest.fn()
    await ideSDKCommand('busybox')
    expect(clientNotificationManager.showSDKConfigurationError).toHaveBeenCalled()
  })

  it('should detect ide-sdk missing', async () => {
    const bitBakeProjectScanner = new BitBakeProjectScanner(new BitbakeDriver())
    bitBakeProjectScanner.bitbakeDriver.bitbakeSettings = {
      pathToBitbakeFolder: '',
      sdkImage: 'core-image-minimal'
    }
    jest.spyOn(bitBakeProjectScanner, 'activeScanResult', 'get').mockReturnValue({'_bitbakeVersion': '1.0.0'} as BitbakeScanResult)
    const ideSDKCommand = mockExtensionContext(bitBakeProjectScanner)

    jest.spyOn(BitbakeDriver.prototype, 'runBitbakeCommand').mockReturnValue(undefined as unknown as Promise<IPty>)
    jest.spyOn(ProcessUtils, 'finishProcessExecution').mockReturnValue({ status: 1 } as unknown as Promise<childProcess.SpawnSyncReturns<Buffer>>)

    clientNotificationManager.showSDKUnavailableError = jest.fn()
    await ideSDKCommand('busybox')
    expect(clientNotificationManager.showSDKUnavailableError).toHaveBeenCalled()
  })

  it('should properly format ide-sdk command', async () => {
    const bitBakeProjectScanner = new BitBakeProjectScanner(new BitbakeDriver())
    bitBakeProjectScanner.bitbakeDriver.bitbakeSettings = {
      pathToBitbakeFolder: '',
      sdkImage: 'core-image-minimal',
      sshTarget: 'root@192.168.0.3'
    }
    jest.spyOn(bitBakeProjectScanner, 'activeScanResult', 'get').mockReturnValue({'_bitbakeVersion': '3.0.0'} as BitbakeScanResult)
    const ideSDKCommand = mockExtensionContext(bitBakeProjectScanner)

    const commandSpy = jest.spyOn(BitbakeDriver.prototype, 'runBitbakeCommand').mockReturnValue(undefined as unknown as Promise<IPty>)
    jest.spyOn(ProcessUtils, 'finishProcessExecution').mockReturnValue({ status: 0 } as unknown as Promise<childProcess.SpawnSyncReturns<Buffer>>)

    jest.spyOn(vscode.window, 'showInformationMessage').mockReturnValue({ then: jest.fn() } as unknown as Thenable<vscode.MessageItem | undefined>)
    await ideSDKCommand('busybox')
    expect(commandSpy).toHaveBeenCalledWith('devtool ide-sdk -i code busybox core-image-minimal -t root@192.168.0.3', expect.anything())
  })

  it('should wait for ide-sdk to finish successfully before notifying', async () => {
    const bitBakeProjectScanner = new BitBakeProjectScanner(new BitbakeDriver())
    bitBakeProjectScanner.bitbakeDriver.bitbakeSettings = {
      pathToBitbakeFolder: '',
      sdkImage: 'core-image-minimal'
    }
    jest.spyOn(bitBakeProjectScanner, 'activeScanResult', 'get').mockReturnValue({'_bitbakeVersion': '3.0.0'} as BitbakeScanResult)
    const ideSDKCommand = mockExtensionContext(bitBakeProjectScanner)
    const process = Promise.resolve({} as IPty)
    let finishProcess: (result: childProcess.SpawnSyncReturns<Buffer>) => void
    const processFinished = new Promise<childProcess.SpawnSyncReturns<Buffer>>((resolve) => {
      finishProcess = resolve
    })

    jest.spyOn(BitbakeDriver.prototype, 'runBitbakeCommand').mockReturnValue(process)
    jest.spyOn(ProcessUtils, 'finishProcessExecution').mockReturnValue(processFinished)
    const informationMessageSpy = jest.spyOn(vscode.window, 'showInformationMessage').mockReturnValue({ then: jest.fn() } as unknown as Thenable<vscode.MessageItem | undefined>)

    const commandPromise = ideSDKCommand('busybox')
    await Promise.resolve()
    expect(informationMessageSpy).not.toHaveBeenCalled()

    finishProcess!({ status: 0 } as childProcess.SpawnSyncReturns<Buffer>)
    await commandPromise
    expect(informationMessageSpy).toHaveBeenCalledWith('Devtool workspace for busybox successfully configured', 'Open Workspace')
  })
})

describe('devtool modify --debug-build', () => {
  afterEach(() => {
    setBitbakeESDKMode(false)
    jest.restoreAllMocks()
  })

  it.each([
    { esdk: true, help: '  --debug-build', status: 0, expected: ' --debug-build' },
    { esdk: false, help: '  --debug-build  Enable debug builds', status: 0, expected: ' --debug-build' },
    { esdk: false, help: '  --no-overrides', status: 0, expected: '' },
    { esdk: false, help: '  --debug-build', status: 1, expected: '' }
  ])('checks devtool help for %j', async ({ esdk, help, status, expected }) => {
    setBitbakeESDKMode(esdk)
    const driver = new BitbakeDriver()
    driver.loadSettings({})
    const run = jest.spyOn(driver, 'runBitbakeCommand').mockResolvedValue({} as IPty)
    jest.spyOn(ProcessUtils, 'finishProcessExecution').mockResolvedValue({
      status, stdout: Buffer.from(help)
    } as childProcess.SpawnSyncReturns<Buffer>)
    const scan = { _bitbakeVersion: esdk ? '3.0.0' : '2.8.1' } as BitbakeScanResult
    expect(await addDevtoolDebugBuild('devtool modify busybox', scan, driver)).toBe('devtool modify busybox' + expected)
    expect(run).toHaveBeenCalledWith('devtool modify --help', expect.any(String))
  })

  it.each([
    { version: '2.12.0', disabled: false, expected: ' --debug-build' },
    { version: '3.0.0', disabled: true, expected: '' },
    { version: '2.8.1', disabled: true, expected: '' }
  ])('skips the probe for %j', async ({ version, disabled, expected }) => {
    const driver = new BitbakeDriver()
    driver.loadSettings({ disableDevtoolDebugBuild: disabled })
    const run = jest.spyOn(driver, 'runBitbakeCommand').mockResolvedValue({} as IPty)
    const scan = { _bitbakeVersion: version } as BitbakeScanResult
    expect(await addDevtoolDebugBuild('', scan, driver)).toBe(expected)
    expect(run).not.toHaveBeenCalled()
  })
})
