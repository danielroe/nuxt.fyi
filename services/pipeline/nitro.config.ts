import { defineConfig } from 'nitro'
import type { Topic } from '@nuxt-fyi/daemon/pipeline'

const consumers: Record<Topic, { maxConcurrency: number, maxDeliveries: number }> = {
  detect: { maxConcurrency: 8, maxDeliveries: 10 },
  capture: { maxConcurrency: 2, maxDeliveries: 10 },
  notify: { maxConcurrency: 1, maxDeliveries: 200 },
  reply: { maxConcurrency: 2, maxDeliveries: 10 },
}

export default defineConfig({
  serverDir: '.',
  builder: 'rolldown',
  preset: 'vercel',
  vercel: {
    functionRules: Object.fromEntries(
      Object.entries(consumers).map(([topic, limits]) => [
        `/queues/${topic}`,
        { experimentalTriggers: [{ type: 'queue/v2beta', topic, ...limits }] },
      ]),
    ),
  },
})
