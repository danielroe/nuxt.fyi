import { handleDetect } from '@nuxt-fyi/daemon/pipeline'
import { defineConsumer } from '../../src/consumer.ts'

export default defineConsumer('detect', handleDetect)
