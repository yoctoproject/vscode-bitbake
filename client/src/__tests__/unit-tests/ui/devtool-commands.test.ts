/* --------------------------------------------------------------------------------------------
 * Copyright (c) 2023 Savoir-faire Linux. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import * as vscode from 'vscode'
import type childProcess from 'child_process'
import { BitbakeWorkspace } from '../../../ui/BitbakeWorkspace'
import { BitBakeProjectScanner } from '../../../driver/BitBakeProjectScanner'
import { mockVscodeExtensionContext } from '../../utils/vscodeMock'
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

  it('should properly detect devtool modify options', async () => {
    // Test addDevtoolDebugBuild
    const driver = new BitbakeDriver()
    expect(await addDevtoolDebugBuild('', {_bitbakeVersion: '3.0.0'} as BitbakeScanResult, driver)).toBe(' --debug-build')
    driver.bitbakeSettings.disableDevtoolDebugBuild = true
    expect(await addDevtoolDebugBuild('', {_bitbakeVersion: '3.0.0'} as BitbakeScanResult, driver)).toBe('')

    driver.bitbakeSettings.disableDevtoolDebugBuild = false
    jest.spyOn(driver, 'runBitbakeCommand').mockResolvedValue({} as IPty)
    const help = jest.spyOn(ProcessUtils, 'finishProcessExecution')
    help.mockResolvedValueOnce({ status: 0, stdout: Buffer.from('--no-overrides') } as childProcess.SpawnSyncReturns<Buffer>)
    expect(await addDevtoolDebugBuild('', {_bitbakeVersion: '1.0.0'} as BitbakeScanResult, driver)).toBe('')

    // Older releases can include a backport of --debug-build.
    help.mockResolvedValueOnce({ status: 0, stdout: Buffer.from('--debug-build') } as childProcess.SpawnSyncReturns<Buffer>)
    expect(await addDevtoolDebugBuild('', {_bitbakeVersion: '2.8.0'} as BitbakeScanResult, driver)).toBe(' --debug-build')
  })
})
