import { ingestNuxtVersions } from '@nuxt-fyi/daemon/ingest'
import { defineCron } from '../../../src/cron.ts'

export default defineCron('nuxt-versions', ingestNuxtVersions)
