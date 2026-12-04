import { sweepOutbox } from '@nuxt-fyi/daemon/pipeline'
import { createVercelPublisher } from '@nuxt-fyi/daemon/queue'
import { defineJob } from '../../../src/cron.ts'

const publish = createVercelPublisher()

export default defineJob(
  'outbox',
  () => sweepOutbox(publish),
  result => `published ${result.published}, failed ${result.failed}, pruned ${result.pruned}`,
)
