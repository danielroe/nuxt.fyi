import { getVercelOidcToken } from '@vercel/oidc'
import { defineHandler, HTTPError } from 'nitro'
import { envSecret, isBearerAuthorised } from '../../src/auth.ts'

function databaseIdentity(url: string | undefined): { host: string, database: string } | null {
  if (!url) return null
  try {
    const parsed = new URL(url)
    return { host: parsed.hostname, database: parsed.pathname.replace(/^\//, '') }
  }
  catch {
    return null
  }
}

export default defineHandler(async (event) => {
  if (!isBearerAuthorised(event.req.headers.get('authorization'), envSecret('SCANNER_TOKEN'))) {
    throw new HTTPError({ status: 401, message: 'unauthorised' })
  }
  const oidcAvailable = await getVercelOidcToken().then(token => !!token, () => false)
  return {
    vercelEnv: process.env.VERCEL_ENV ?? null,
    deploymentId: process.env.VERCEL_DEPLOYMENT_ID ?? null,
    region: process.env.VERCEL_REGION ?? null,
    database: databaseIdentity(process.env.DATABASE_URL),
    oidcAvailable,
    scannerUrlSet: !!process.env.SCANNER_URL,
  }
})
