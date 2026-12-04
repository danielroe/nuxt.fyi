import { handleReply } from '@nuxt-fyi/daemon/pipeline'
import { defineConsumer } from '../../src/consumer.ts'

export default defineConsumer('reply', handleReply)
