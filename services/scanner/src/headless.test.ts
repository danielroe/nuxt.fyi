import assert from 'node:assert/strict'
import { test } from 'node:test'
import { errors, type Page } from 'playwright'
import { createContextManager, navigateToPage, runWithPageBudget, type ClosableContext } from './headless.ts'

test('navigateToPage navigates once with domcontentloaded and tolerates networkidle timeout', async () => {
  const calls: string[] = []
  const page = {
    goto: async (_url: string, opts?: { waitUntil?: string }) => {
      calls.push(`goto:${opts?.waitUntil}`)
      return null
    },
    waitForLoadState: async (state?: string) => {
      calls.push(`wait:${state}`)
      throw new errors.TimeoutError('Timeout 3000ms exceeded')
    },
    url: () => 'https://example.com/',
  } as unknown as Pick<Page, 'goto' | 'waitForLoadState' | 'url'>

  await navigateToPage(page, 'https://example.com/')
  assert.deepEqual(calls, ['goto:domcontentloaded', 'wait:networkidle'])
})

test('navigateToPage propagates non-timeout errors from waitForLoadState', async () => {
  const page = {
    goto: async () => null,
    waitForLoadState: async () => {
      throw new Error('Target page, context or browser has been closed')
    },
    url: () => 'https://example.com/',
  } as unknown as Pick<Page, 'goto' | 'waitForLoadState' | 'url'>

  await assert.rejects(navigateToPage(page, 'https://example.com/'), /browser has been closed/)
})

test('navigateToPage propagates hard navigation failures instead of swallowing them', async () => {
  let gotoCalls = 0
  const page = {
    goto: async () => {
      gotoCalls++
      throw new Error('page.goto: net::ERR_NAME_NOT_RESOLVED')
    },
    waitForLoadState: async () => {},
    url: () => 'chrome-error://chromewebdata/',
  } as unknown as Pick<Page, 'goto' | 'waitForLoadState' | 'url'>

  await assert.rejects(navigateToPage(page, 'https://bad.invalid/'), /ERR_NAME_NOT_RESOLVED/)
  assert.equal(gotoCalls, 1)
})

test('navigateToPage rejects chrome-error pages even when reached during networkidle wait', async () => {
  let currentUrl = 'https://bad.invalid/'
  const page = {
    goto: async () => null,
    waitForLoadState: async () => { currentUrl = 'chrome-error://chromewebdata/' },
    url: () => currentUrl,
  } as unknown as Pick<Page, 'goto' | 'waitForLoadState' | 'url'>

  await assert.rejects(navigateToPage(page, 'https://bad.invalid/'), /chrome-error:\/\//)
})

test('navigateToPage tolerates domcontentloaded TimeoutError once navigated off about:blank', async () => {
  const timeoutErr = Object.assign(new Error('Timeout 12000ms exceeded'), { name: 'TimeoutError' })
  let waited = false
  const painted = {
    goto: async () => { throw timeoutErr },
    waitForLoadState: async () => { waited = true },
    url: () => 'https://slow.example/',
  } as unknown as Pick<Page, 'goto' | 'waitForLoadState' | 'url'>

  await navigateToPage(painted, 'https://slow.example/')
  assert.equal(waited, false)

  const blank = {
    goto: async () => { throw timeoutErr },
    waitForLoadState: async () => {},
    url: () => 'about:blank',
  } as unknown as Pick<Page, 'goto' | 'waitForLoadState' | 'url'>

  await assert.rejects(navigateToPage(blank, 'https://blank.example/'), /about:blank/)
})

test('createContextManager deduplicates concurrent launches and rebuilds and awaits close before removing dir', async () => {
  const events: string[] = []
  let seq = 0

  interface FakeCtx extends ClosableContext {
    id: number
    emitClose: () => void
  }

  const contexts: FakeCtx[] = []
  const manager = createContextManager<FakeCtx>({
    createDir: () => {
      const id = ++seq
      events.push(`mkdir:${id}`)
      return `/tmp/profile-${id}`
    },
    removeDir: (dir) => {
      events.push(`rmdir:${dir}`)
    },
    launch: async (dir) => {
      const id = Number(dir.split('-').pop())
      events.push(`launch:${id}`)
      await new Promise(resolve => setTimeout(resolve, 10))
      const listeners: Array<() => void> = []
      const ctx: FakeCtx = {
        id,
        on: (_event, listener) => { listeners.push(listener) },
        close: async () => {
          events.push(`close-start:${id}`)
          await new Promise(resolve => setTimeout(resolve, 10))
          events.push(`close-end:${id}`)
        },
        emitClose: () => {
          for (const listener of listeners) listener()
        },
      }
      contexts.push(ctx)
      return ctx
    },
  })

  const [a, b] = await Promise.all([manager.get(), manager.get()])
  assert.equal(a, b)
  assert.equal(contexts.length, 1)

  a.emitClose()
  const [c, d] = await Promise.all([manager.get(), manager.get()])
  assert.equal(c, d)
  assert.notEqual(c, a)
  assert.equal(contexts.length, 2)
  assert.ok(events.includes('rmdir:/tmp/profile-1'))

  c.emitClose()
  await manager.close()
  const [e, f] = await Promise.all([manager.get(), manager.get()])
  assert.equal(e, f)
  assert.equal(contexts.length, 3)

  await manager.close()
  assert.ok(events.indexOf('close-end:2') < events.indexOf('rmdir:/tmp/profile-2'))
  assert.ok(events.indexOf('close-end:3') < events.indexOf('rmdir:/tmp/profile-3'))
})

test('createContextManager removes profile dir when launch fails', async () => {
  const removed: string[] = []
  const manager = createContextManager<ClosableContext>({
    createDir: () => '/tmp/profile-fail',
    removeDir: dir => { removed.push(dir) },
    launch: async () => { throw new Error('boom') },
  })

  await assert.rejects(manager.get(), /boom/)
  assert.deepEqual(removed, ['/tmp/profile-fail'])
})

test('runWithPageBudget closes the active page when the budget expires', async () => {
  let closed = false
  let releaseHang: (() => void) | undefined

  await assert.rejects(
    runWithPageBudget(20, async (registerPage) => {
      registerPage({
        close: async () => {
          closed = true
          releaseHang?.()
        },
      })
      await new Promise<void>((resolve) => { releaseHang = resolve })
      return 'late'
    }),
    /screenshot budget of 20ms exceeded/,
  )

  assert.equal(closed, true)
})

test('runWithPageBudget closes a page registered after the budget has already expired', async () => {
  let closed = false

  await assert.rejects(
    runWithPageBudget(10, async (registerPage) => {
      await new Promise(resolve => setTimeout(resolve, 30))
      registerPage({
        close: async () => { closed = true },
      })
      return 'late'
    }),
    /screenshot budget of 10ms exceeded/,
  )

  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(closed, true)
})
