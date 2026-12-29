/* --------------------------------------------------------------------------------------------
 * Copyright (c) 2023 Savoir-faire Linux. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import { BitBakeProjectScanner } from '../../../driver/BitBakeProjectScanner'
import { BitbakeDriver } from '../../../driver/BitbakeDriver'
import { BitbakeStatusBar } from '../../../ui/BitbakeStatusBar'

jest.mock('vscode', () => ({
  ...jest.requireActual('../../../../../__mocks__/vscode'),
  tasks: { onDidStartTask: jest.fn(), onDidEndTask: jest.fn() }
}))

describe('BitbakeStatusBar', () => {
  it('identifies the missing BitBake folder and clears the warning on reload', async () => {
    const driver = new BitbakeDriver()
    const { statusBarItem } = new BitbakeStatusBar(new BitBakeProjectScanner(driver))
    const pathToBitbakeFolder = `${__dirname}/missing-bitbake`
    driver.loadSettings({ pathToBitbakeFolder, commandWrapper: 'env' }, __dirname)

    expect(await driver.checkBitbakeSettingsSanity()).toBe(false)
    expect(statusBarItem.text).toContain('Wrong pathToBitbakeFolder')
    expect(statusBarItem.tooltip).toContain(pathToBitbakeFolder)

    driver.loadSettings({ pathToBitbakeFolder: __dirname }, __dirname)
    expect(statusBarItem.text).toContain('not configured')
  })
})
