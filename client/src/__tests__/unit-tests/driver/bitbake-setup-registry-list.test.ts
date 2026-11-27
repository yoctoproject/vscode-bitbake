/* --------------------------------------------------------------------------------------------
 * Copyright (c) 2026 Savoir-faire Linux. All rights reserved.
 * Licensed under the MIT License. See License.txt in the project root for license information.
 * ------------------------------------------------------------------------------------------ */

import fs from 'fs'
import path from 'path'
import { type IPty } from 'node-pty'

import { BitBakeSetupDriver } from '../../../driver/BitBakeSetupDriver'
import { logger } from '../../../lib/src/utils/OutputLogger'
import { listBitbakeSetupRegistryConfigurations } from '../../../utils/BitbakeSetupRegistryList'
import * as ProcessUtils from '../../../utils/ProcessUtils'

jest.mock('vscode')

describe('BitbakeSetupRegistryList', () => {
  let driver: BitBakeSetupDriver
  let payload: unknown
  let status: number

  beforeEach(() => {
    driver = new BitBakeSetupDriver()
    payload = {}
    status = 0
    jest.spyOn(logger, 'error').mockImplementation(() => {})
    jest.spyOn(fs.promises, 'rm')
    jest.spyOn(driver, 'runBitbakeSetupCommand').mockImplementation(async args => {
      await fs.promises.writeFile(args.at(-1)!, JSON.stringify(payload))
      return {} as IPty
    })
    jest.spyOn(ProcessUtils, 'finishProcessExecution').mockImplementation(async process => {
      await process
      return {
        pid: 1,
        output: [Buffer.alloc(0), Buffer.alloc(0)],
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        status,
        signal: null
      }
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each([
    undefined,
    '',
    'git://example/registry;protocol=https;branch=main;rev=main'
  ])('lists configurations with registry %s', async registry => {
    payload = {
      'oe-nodistro-master': {
        description: 'OpenEmbedded nodistro master',
        ignored: true
      },
      'poky-master': {
        description: 'Poky master',
        expires: null
      },
      'poky-wrynose': {
        description: 'Poky Wrynose',
        expires: '2030-05-31'
      }
    }

    await expect(listBitbakeSetupRegistryConfigurations(driver, registry)).resolves.toStrictEqual([
      { id: 'oe-nodistro-master', description: 'OpenEmbedded nodistro master' },
      { id: 'poky-master', description: 'Poky master' },
      { id: 'poky-wrynose', description: 'Poky Wrynose', expires: '2030-05-31' }
    ])

    const outputPath = jest.mocked(driver.runBitbakeSetupCommand).mock.calls[0][0].at(-1)!
    const tempRoot = path.dirname(outputPath)
    expect(driver.runBitbakeSetupCommand).toHaveBeenCalledWith([
      '--setting', 'default', 'top-dir-prefix', tempRoot,
      ...(registry !== undefined && registry !== '' ? ['--setting', 'default', 'registry', registry] : []),
      'list', '--write-json', path.join(tempRoot, 'configurations.json')
    ], 'BitBake: Inspect bitbake-setup registry', true)
    expect(fs.promises.rm).toHaveBeenCalledWith(tempRoot, { recursive: true, force: true })
    expect(fs.existsSync(tempRoot)).toBe(false)
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('returns an empty array for a successful empty registry', async () => {
    await expect(listBitbakeSetupRegistryConfigurations(driver)).resolves.toStrictEqual([])
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('logs temporary directory creation failures and returns undefined', async () => {
    jest.spyOn(fs.promises, 'mkdtemp').mockRejectedValueOnce(new Error('mkdtemp failed'))

    await expect(listBitbakeSetupRegistryConfigurations(driver)).resolves.toBeUndefined()

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('mkdtemp failed'))
    expect(driver.runBitbakeSetupCommand).not.toHaveBeenCalled()
    expect(fs.promises.rm).not.toHaveBeenCalled()
  })

  it.each(['process rejection', 'process execution', 'non-zero status', 'file reading', 'JSON parsing'])(
    'logs a failure during %s, cleans up and returns undefined', async stage => {
      let message: string
      switch (stage) {
        case 'process rejection':
          message = 'spawn failed'
          jest.mocked(driver.runBitbakeSetupCommand).mockRejectedValueOnce(new Error(message))
          break
        case 'process execution':
          message = 'execution failed'
          jest.mocked(ProcessUtils.finishProcessExecution).mockImplementationOnce(async process => {
            await process
            throw new Error(message)
          })
          break
        case 'non-zero status':
          status = 2
          message = 'bitbake-setup registry list failed with exit code 2'
          break
        case 'file reading':
          message = 'read failed'
          jest.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(new Error(message))
          break
        default:
          message = 'SyntaxError'
          jest.spyOn(fs.promises, 'readFile').mockResolvedValueOnce('invalid JSON')
      }

      await expect(listBitbakeSetupRegistryConfigurations(driver)).resolves.toBeUndefined()

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(message))
      const tempRoot = jest.mocked(fs.promises.rm).mock.calls[0][0]
      expect(fs.promises.rm).toHaveBeenCalledWith(tempRoot, { recursive: true, force: true })
      expect(fs.existsSync(tempRoot)).toBe(false)
    }
  )

  it.each([
    [null, 'must be an object'],
    [[], 'must be an object'],
    ['invalid', 'must be an object'],
    [{ config: null }, "'config' must be an object"],
    [{ config: [] }, "'config' must be an object"],
    [{ config: 42 }, "'config' must be an object"],
    [{ config: {} }, "'config'.description must be a string"],
    [{ config: { description: 42 } }, "'config'.description must be a string"],
    [{ config: { description: 'Config', expires: 42 } }, "'config'.expires must be a string"]
  ])('logs invalid registry data %j and returns undefined', async (invalidPayload, message) => {
    payload = invalidPayload

    await expect(listBitbakeSetupRegistryConfigurations(driver)).resolves.toBeUndefined()

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(message))
    const tempRoot = jest.mocked(fs.promises.rm).mock.calls[0][0]
    expect(fs.existsSync(tempRoot)).toBe(false)
  })

  it.each([0, 2])('logs cleanup failures and preserves operational errors with exit status %s', async exitStatus => {
    status = exitStatus
    jest.mocked(fs.promises.rm).mockRejectedValueOnce(new Error('cleanup failed'))

    try {
      await expect(listBitbakeSetupRegistryConfigurations(driver)).resolves.toBeUndefined()

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('cleanup failed'))
      expect(logger.error).toHaveBeenCalledTimes(status === 0 ? 1 : 2)
      if (status !== 0) {
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('failed with exit code 2'))
      }
    } finally {
      const tempRoot = jest.mocked(fs.promises.rm).mock.calls[0][0]
      jest.mocked(fs.promises.rm).mockRestore()
      await fs.promises.rm(tempRoot, { recursive: true, force: true })
    }
  })
})
