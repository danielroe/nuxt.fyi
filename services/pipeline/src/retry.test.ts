import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RetryLater } from '@nuxt-fyi/daemon/pipeline'
import { retryDirective } from './retry.ts'

test('RetryLater sets the redelivery delay', () => {
  assert.deepEqual(retryDirective(new RetryLater(842), { deliveryCount: 1 }), { afterSeconds: 842 })
  assert.deepEqual(retryDirective(new RetryLater(842), { deliveryCount: 9 }), { afterSeconds: 842 })
})

test('RetryLater delays are whole seconds of at least one', () => {
  assert.deepEqual(retryDirective(new RetryLater(0.2), { deliveryCount: 1 }), { afterSeconds: 1 })
  assert.deepEqual(retryDirective(new RetryLater(0), { deliveryCount: 1 }), { afterSeconds: 1 })
  assert.deepEqual(retryDirective(new RetryLater(12.4), { deliveryCount: 1 }), { afterSeconds: 13 })
})

test('other errors back off exponentially from 5s', () => {
  const delays = [1, 2, 3, 4, 5, 6].map(deliveryCount => retryDirective(new Error('boom'), { deliveryCount }).afterSeconds)
  assert.deepEqual(delays, [5, 10, 20, 40, 80, 160])
})

test('backoff is capped at 300s', () => {
  assert.equal(retryDirective(new Error('boom'), { deliveryCount: 7 }).afterSeconds, 300)
  assert.equal(retryDirective('not an error', { deliveryCount: 200 }).afterSeconds, 300)
})
