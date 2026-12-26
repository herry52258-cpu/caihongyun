import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { CONNECT_FAIL_TEXT } from './panel-api.ts'
import {
  importPanelSubscription,
  subscriptionImportUrls,
} from './panel-subscription.ts'

const TOKEN_PATH = '/s/example-token-zz881'

describe('panel subscription import', () => {
  it('tries the server-returned subscription host before rewriting', () => {
    const urls = subscriptionImportUrls(
      `https://w1.qzvxkmtpralwne.cfd${TOKEN_PATH}`,
      ['w2.qzvxkmtpralwne.cfd', 'w1.qzvxkmtpralwne.cfd', 'np1.lianjieni.com'],
    )
    assert.equal(urls[0], `https://w1.qzvxkmtpralwne.cfd${TOKEN_PATH}?flag=verge`)
    assert.equal(urls[1], `https://w2.qzvxkmtpralwne.cfd${TOKEN_PATH}?flag=verge`)
    assert.equal(
      urls.filter((url) => url.includes('w1.qzvxkmtpralwne.cfd')).length,
      1,
    )
    assert.equal(
      urls.includes(`https://np1.lianjieni.com${TOKEN_PATH}?flag=verge`),
      true,
    )
  })

  it('falls back to the new panel hosts when the returned host is stale', () => {
    const urls = subscriptionImportUrls(
      `https://lianjieni.com${TOKEN_PATH}?token=abc`,
      ['w1.qzvxkmtpralwne.cfd', 'w2.qzvxkmtpralwne.cfd'],
    )
    assert.deepEqual(urls, [
      `https://lianjieni.com${TOKEN_PATH}?token=abc&flag=verge`,
      `https://w1.qzvxkmtpralwne.cfd${TOKEN_PATH}?token=abc&flag=verge`,
      `https://w2.qzvxkmtpralwne.cfd${TOKEN_PATH}?token=abc&flag=verge`,
    ])
  })

  it('imports the returned host first and only then walks the fallback list', async () => {
    const tried: string[] = []
    await importPanelSubscription(`https://w1.qzvxkmtpralwne.cfd${TOKEN_PATH}`, {
      hosts: ['w2.qzvxkmtpralwne.cfd', 'np1.lianjieni.com'],
      importProfile: async (url) => {
        tried.push(url)
        if (!url.startsWith('https://w1.qzvxkmtpralwne.cfd/')) {
          throw new Error('should-not-run')
        }
      },
    })
    assert.deepEqual(tried, [`https://w1.qzvxkmtpralwne.cfd${TOKEN_PATH}?flag=verge`])
  })

  it('rewrites onto the new hosts after the returned host fails', async () => {
    const tried: string[] = []
    await importPanelSubscription(`https://api.531069.xyz${TOKEN_PATH}`, {
      hosts: ['w1.qzvxkmtpralwne.cfd', 'w2.qzvxkmtpralwne.cfd'],
      importProfile: async (url) => {
        tried.push(new URL(url).hostname)
        if (!url.includes('w2.qzvxkmtpralwne.cfd')) {
          throw new Error(`down ${TOKEN_PATH}`)
        }
      },
    })
    assert.deepEqual(tried, [
      'api.531069.xyz',
      'w1.qzvxkmtpralwne.cfd',
      'w2.qzvxkmtpralwne.cfd',
    ])
  })

  it('hides the subscription path when every entry fails', async () => {
    await assert.rejects(
      () =>
        importPanelSubscription(`https://lianjieni.com${TOKEN_PATH}`, {
          hosts: ['w1.qzvxkmtpralwne.cfd'],
          importProfile: async () => {
            throw new Error(`failed ${TOKEN_PATH}`)
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(error.message, CONNECT_FAIL_TEXT)
        assert.equal(error.message.includes(TOKEN_PATH), false)
        assert.equal(error.message.includes('lianjieni.com'), false)
        return true
      },
    )
  })
})
