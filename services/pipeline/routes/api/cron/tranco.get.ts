import { ingestTranco } from '@nuxt-fyi/daemon/ingest'
import { defineCron } from '../../../src/cron.ts'

export default defineCron('tranco', ingestTranco)
