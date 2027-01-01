import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildApp } from '../apps/server/app.js'

function makePkce() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url')
  return { verifier, challenge }
}

function extractCsrf(html: string): string {
  const m = html.match(/name="csrf"\s+value="([^"]+)"/)
  assert.ok(m, 'consent page must include hidden csrf input')
  return m[1]
}

async function createTestApp(password = 'correct-horse-battery') {
  const root = mkdtempSync(join(tmpdir(), 'xuande-mcp-oauth-'))
  const built = await buildApp(root, password)
  const cleanup = async () => {
    await built.app.close()
    rmSync(root, { recursive: true, force: true })
  }
  return { ...built, cleanup, password }
}

test('MCP OAuth discovery, WWW-Authenticate, DCR, PKCE flow, refresh rotation, coexistence and revocation', async () => {
  const { app, settings, cleanup, password } = await createTestApp()
  try {
    const host = '127.0.0.1:3000'
    const origin = `http://${host}`

    // 1. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate header
    const unauth = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    })
    assert.equal(unauth.statusCode, 401)
    assert.equal(
      unauth.headers['www-authenticate'],
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp"`,
    )
    assert.ok(
      String(unauth.headers['access-control-expose-headers'] ?? '').includes('WWW-Authenticate'),
    )

    // 2. Protected Resource Metadata (both root and /mcp suffix)
    for (const metaPath of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      const res = await app.inject({ method: 'GET', url: metaPath, headers: { host } })
      assert.equal(res.statusCode, 200)
      assert.equal(res.headers['access-control-allow-origin'], '*')
      const meta = res.json()
      assert.equal(meta.resource, `${origin}/mcp`)
      assert.deepEqual(meta.authorization_servers, [origin])
      assert.deepEqual(meta.bearer_methods_supported, ['header'])
      assert.deepEqual(meta.scopes_supported, ['mcp'])
    }

    // 3. Authorization Server Metadata (RFC 8414 & OIDC Discovery alias)
    for (const asPath of [
      '/.well-known/oauth-authorization-server',
      '/.well-known/openid-configuration',
    ]) {
      const asMetaRes = await app.inject({
        method: 'GET',
        url: asPath,
        headers: { host },
      })
      assert.equal(asMetaRes.statusCode, 200)
      const asMeta = asMetaRes.json()
      assert.equal(asMeta.issuer, origin)
      assert.equal(asMeta.authorization_endpoint, `${origin}/oauth/authorize`)
      assert.equal(asMeta.token_endpoint, `${origin}/oauth/token`)
      assert.equal(asMeta.registration_endpoint, `${origin}/oauth/register`)
      assert.equal(asMeta.revocation_endpoint, `${origin}/oauth/revoke`)
      assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256'])
      assert.equal(asMeta.authorization_response_iss_parameter_supported, true)
    }

    // 4. Dynamic Client Registration validation
    const badDcr = await app.inject({
      method: 'POST',
      url: '/oauth/register',
      headers: { host },
      payload: { redirect_uris: ['javascript:alert(1)'] },
    })
    assert.equal(badDcr.statusCode, 400)
    assert.equal(badDcr.json().error, 'invalid_redirect_uri')

    const dcrRes = await app.inject({
      method: 'POST',
      url: '/oauth/register',
      headers: { host },
      payload: {
        client_name: 'Claude <Test>',
        redirect_uris: ['http://127.0.0.1:43210/callback'],
        token_endpoint_auth_method: 'none',
      },
    })
    assert.equal(dcrRes.statusCode, 201)
    const client = dcrRes.json()
    assert.ok(client.client_id.startsWith('xd_client_'))
    assert.equal(client.client_secret, undefined)

    // 5. Reject unregistered redirect_uri and plain PKCE method
    const pkce = makePkce()
    const badRedirect = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent('http://evil.example/cb')}&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
      headers: { host },
    })
    assert.equal(badRedirect.statusCode, 400)

    const badPkceMethod = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:43210/callback')}&code_challenge=${pkce.challenge}&code_challenge_method=plain&state=s1`,
      headers: { host },
    })
    assert.equal(badPkceMethod.statusCode, 302)
    assert.equal(new URL(String(badPkceMethod.headers.location)).searchParams.get('error'), 'invalid_request')

    // 6. Consent page escapes client_name and prompts password when not logged in
    const authGet = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:43210/callback')}&code_challenge=${pkce.challenge}&code_challenge_method=S256&state=xyz123&scope=mcp&resource=${encodeURIComponent(`${origin}/mcp`)}`,
      headers: { host },
    })
    assert.equal(authGet.statusCode, 200)
    assert.ok(authGet.body.includes('Claude &lt;Test&gt;'))
    assert.ok(!authGet.body.includes('Claude <Test>'))
    assert.ok(authGet.body.includes('type="password"'))
    assert.ok(!String(authGet.headers['content-security-policy'] ?? '').includes('form-action'))
    const csrf = extractCsrf(authGet.body)

    // Invalid CSRF rejected
    const badCsrf = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ csrf: 'invalid-csrf', action: 'approve', password }).toString(),
    })
    assert.equal(badCsrf.statusCode, 403)

    // Wrong password returns 401 and keeps CSRF valid
    const wrongPw = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ csrf, action: 'approve', password: 'wrong-password' }).toString(),
    })
    assert.equal(wrongPw.statusCode, 401)

    // Correct password approves and redirects with authorization code + state
    const approve = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ csrf, action: 'approve', password }).toString(),
    })
    assert.equal(approve.statusCode, 302)
    const redirectUrl = new URL(String(approve.headers.location))
    assert.equal(redirectUrl.origin, 'http://127.0.0.1:43210')
    assert.equal(redirectUrl.pathname, '/callback')
    assert.equal(redirectUrl.searchParams.get('state'), 'xyz123')
    assert.equal(redirectUrl.searchParams.get('iss'), origin)
    const code = redirectUrl.searchParams.get('code') ?? ''
    assert.ok(code.startsWith('xd_code_'))

    // 7. Token exchange rejects wrong PKCE verifier and consumes code
    const pkce2 = makePkce()
    const authGetDeny = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:43210/callback')}&code_challenge=${pkce2.challenge}&code_challenge_method=S256&state=deny1`,
      headers: { host },
    })
    const denyCsrf = extractCsrf(authGetDeny.body)
    const denyRes = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ csrf: denyCsrf, action: 'deny' }).toString(),
    })
    assert.equal(denyRes.statusCode, 302)
    const denyLoc = new URL(String(denyRes.headers.location))
    assert.equal(denyLoc.searchParams.get('error'), 'access_denied')
    assert.equal(denyLoc.searchParams.get('state'), 'deny1')

    const badVerifierRes = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        client_id: client.client_id,
        code_verifier: makePkce().verifier,
      }).toString(),
    })
    assert.equal(badVerifierRes.statusCode, 400)
    assert.equal(badVerifierRes.json().error, 'invalid_grant')

    // Reusing the consumed code must fail even with the real verifier
    const reuseConsumed = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        client_id: client.client_id,
        code_verifier: pkce.verifier,
      }).toString(),
    })
    assert.equal(reuseConsumed.statusCode, 400)
    assert.equal(reuseConsumed.json().error, 'invalid_grant')

    // 8. Logged-in author cookie skips password input and succeeds end-to-end
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { host },
      payload: { password },
    })
    assert.equal(loginRes.statusCode, 200)
    const cookieHeader = String(loginRes.headers['set-cookie']).split(';')[0]

    const pkce3 = makePkce()
    const authedGet = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:43210/callback')}&code_challenge=${pkce3.challenge}&code_challenge_method=S256&state=ok3`,
      headers: { host, cookie: cookieHeader },
    })
    assert.equal(authedGet.statusCode, 200)
    assert.ok(authedGet.body.includes('已验证当前作者登录会话'))
    assert.ok(!/<input[^>]*type="password"/i.test(authedGet.body))
    const authedCsrf = extractCsrf(authedGet.body)
    const authedApprove = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { host, cookie: cookieHeader, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ csrf: authedCsrf, action: 'approve' }).toString(),
    })
    assert.equal(authedApprove.statusCode, 302)
    const code3 = new URL(String(authedApprove.headers.location)).searchParams.get('code') ?? ''

    const tokenRes = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code3,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        client_id: client.client_id,
        code_verifier: pkce3.verifier,
      }).toString(),
    })
    assert.equal(tokenRes.statusCode, 200)
    assert.equal(tokenRes.headers['cache-control'], 'no-store')
    const tokens = tokenRes.json()
    assert.ok(tokens.access_token.startsWith('xd_oat_'))
    assert.ok(tokens.refresh_token.startsWith('xd_ort_'))
    assert.equal(tokens.token_type, 'Bearer')
    assert.equal(tokens.scope, 'mcp')

    // 9. OAuth access token works against /mcp alongside static Bearer MCP Key
    const initOauth = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host, authorization: `Bearer ${tokens.access_token}` },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', clientInfo: { name: 'oauth-client', version: '1.0' } },
      },
    })
    assert.equal(initOauth.statusCode, 200)
    assert.equal(initOauth.headers['mcp-protocol-version'], '2025-11-25')
    assert.equal(initOauth.json().result.protocolVersion, '2025-11-25')
    const oauthSessionId = String(initOauth.headers['mcp-session-id'])
    assert.ok(oauthSessionId)

    const listBooks = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        host,
        authorization: `Bearer ${tokens.access_token}`,
        'mcp-session-id': oauthSessionId,
      },
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_books', arguments: {} } },
    })
    assert.equal(listBooks.statusCode, 200)
    assert.ok(!listBooks.json().result?.isError)

    // Static MCP Key still works and cannot hijack the OAuth session
    const staticKey = settings.createMcpKey('Static Key').key
    const staticInit = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host, authorization: `Bearer ${staticKey}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    })
    assert.equal(staticInit.statusCode, 200)

    const hijack = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        host,
        authorization: `Bearer ${staticKey}`,
        'mcp-session-id': oauthSessionId,
      },
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    })
    assert.equal(hijack.statusCode, 403)

    // 10. Refresh token rotation keeps MCP session valid and invalidates old refresh token
    const refreshRes = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: client.client_id,
      }).toString(),
    })
    assert.equal(refreshRes.statusCode, 200)
    const rotated = refreshRes.json()
    assert.ok(rotated.access_token.startsWith('xd_oat_'))
    assert.notEqual(rotated.refresh_token, tokens.refresh_token)

    const reuseRefresh = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: client.client_id,
      }).toString(),
    })
    assert.equal(reuseRefresh.statusCode, 400)
    assert.equal(reuseRefresh.json().error, 'invalid_grant')

    const continueSession = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        host,
        authorization: `Bearer ${rotated.access_token}`,
        'mcp-session-id': oauthSessionId,
      },
      payload: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    })
    assert.equal(continueSession.statusCode, 200)

    // 11. Settings API lists OAuth grants and revocation immediately invalidates tokens & sessions
    const statusRes = await app.inject({
      method: 'GET',
      url: '/api/mcp/status',
      headers: { host, cookie: cookieHeader },
    })
    assert.equal(statusRes.statusCode, 200)
    const status = statusRes.json()
    assert.equal(status.oauth.enabled, true)
    assert.equal(status.oauth.grants.length, 1)
    const grantId = status.oauth.grants[0].id

    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/api/mcp/oauth/grants/${grantId}`,
      headers: { host, cookie: cookieHeader },
    })
    assert.equal(revokeRes.statusCode, 200)

    const afterRevoke = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host, authorization: `Bearer ${rotated.access_token}` },
      payload: { jsonrpc: '2.0', id: 4, method: 'ping' },
    })
    assert.equal(afterRevoke.statusCode, 401)
    const afterRevokeStatus = await app.inject({
      method: 'GET',
      url: '/api/mcp/status',
      headers: { host, cookie: cookieHeader },
    })
    assert.equal(afterRevokeStatus.json().oauth.grants.length, 0)
    assert.equal(
      afterRevokeStatus.json().sessions.filter((s: { sessionId: string }) => s.sessionId === oauthSessionId).length,
      0,
    )
  } finally {
    await cleanup()
  }
})

test('Confidential OAuth client Basic auth, /oauth/revoke, and XUANDE_PUBLIC_URL override', async () => {
  const prevPublicUrl = process.env.XUANDE_PUBLIC_URL
  process.env.XUANDE_PUBLIC_URL = 'https://novel.example.com'
  const { app, cleanup, password } = await createTestApp()
  try {
    const metaRes = await app.inject({
      method: 'GET',
      url: '/.well-known/oauth-protected-resource',
    })
    assert.equal(metaRes.statusCode, 200)
    assert.equal(metaRes.json().resource, 'https://novel.example.com/mcp')
    assert.deepEqual(metaRes.json().authorization_servers, ['https://novel.example.com'])

    const unauth = await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'ping' } })
    assert.equal(unauth.statusCode, 401)
    assert.ok(String(unauth.headers['www-authenticate']).includes('https://novel.example.com/.well-known/oauth-protected-resource'))

    const dcr = await app.inject({
      method: 'POST',
      url: '/oauth/register',
      payload: {
        client_name: 'Confidential App',
        redirect_uris: ['https://client.example.com/cb'],
        token_endpoint_auth_method: 'client_secret_basic',
      },
    })
    assert.equal(dcr.statusCode, 201)
    const client = dcr.json()
    assert.ok(client.client_secret.startsWith('xd_csec_'))

    const pkce = makePkce()
    const authGet = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent('https://client.example.com/cb')}&code_challenge=${pkce.challenge}&code_challenge_method=S256&resource=${encodeURIComponent('https://novel.example.com/mcp')}`,
    })
    const csrf = extractCsrf(authGet.body)
    const authPost = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ csrf, action: 'approve', password }).toString(),
    })
    assert.equal(authPost.statusCode, 302)
    const code = new URL(String(authPost.headers.location)).searchParams.get('code') ?? ''

    // Wrong Basic secret fails with 401
    const badAuth = Buffer.from(`${client.client_id}:wrong-secret`).toString('base64')
    const badToken = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: {
        authorization: `Basic ${badAuth}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'https://client.example.com/cb',
        code_verifier: pkce.verifier,
      }).toString(),
    })
    assert.equal(badToken.statusCode, 401)
    assert.equal(badToken.json().error, 'invalid_client')

    // Valid Basic auth succeeds
    const goodAuth = Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')
    const tokenRes = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: {
        authorization: `Basic ${goodAuth}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'https://client.example.com/cb',
        code_verifier: pkce.verifier,
      }).toString(),
    })
    assert.equal(tokenRes.statusCode, 200)
    const tokens = tokenRes.json()

    // RFC 7009 revoke invalidates access and refresh tokens
    const revokeRes = await app.inject({
      method: 'POST',
      url: '/oauth/revoke',
      headers: {
        authorization: `Basic ${goodAuth}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ token: tokens.access_token }).toString(),
    })
    assert.equal(revokeRes.statusCode, 200)

    const mcpRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${tokens.access_token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    })
    assert.equal(mcpRes.statusCode, 401)

    const refreshAfterRevoke = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: {
        authorization: `Basic ${goodAuth}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
      }).toString(),
    })
    assert.equal(refreshAfterRevoke.statusCode, 400)
    assert.equal(refreshAfterRevoke.json().error, 'invalid_grant')
  } finally {
    if (prevPublicUrl === undefined) delete process.env.XUANDE_PUBLIC_URL
    else process.env.XUANDE_PUBLIC_URL = prevPublicUrl
    await cleanup()
  }
})

test('Admin-created OAuth client (App ID / Key) supports both Basic and POST secrets and cascades on delete', async () => {
  const { app, cleanup, password } = await createTestApp()
  try {
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password },
    })
    assert.equal(loginRes.statusCode, 200)
    const cookieHeader = String(loginRes.headers['set-cookie']).split(';')[0]

    // Unauthenticated client creation is blocked
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/mcp/oauth/clients',
      payload: { name: 'Blocked', redirectUris: ['https://app.example.com/cb'] },
    })
    assert.equal(unauth.statusCode, 401)

    // Create confidential client (defaults to client_secret_any)
    const createdRes = await app.inject({
      method: 'POST',
      url: '/api/mcp/oauth/clients',
      headers: { cookie: cookieHeader },
      payload: {
        name: 'Custom App',
        redirectUris: ['https://app.example.com/callback'],
      },
    })
    assert.equal(createdRes.statusCode, 200)
    const client = createdRes.json()
    assert.ok(client.id.startsWith('xd_client_'))
    assert.ok(client.clientSecret.startsWith('xd_csec_'))
    assert.equal(client.authMethod, 'client_secret_any')

    // List does not expose clientSecret
    const statusBefore = await app.inject({
      method: 'GET',
      url: '/api/mcp/status',
      headers: { cookie: cookieHeader },
    })
    assert.equal(statusBefore.statusCode, 200)
    assert.equal(statusBefore.json().oauth.clients.length, 1)
    assert.equal(statusBefore.json().oauth.clients[0].clientSecret, undefined)

    // Authorize + exchange using client_secret_post
    const pkce = makePkce()
    const authGet = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.id)}&redirect_uri=${encodeURIComponent('https://app.example.com/callback')}&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
      headers: { cookie: cookieHeader },
    })
    const csrf = extractCsrf(authGet.body)
    const approve = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { cookie: cookieHeader, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ csrf, action: 'approve' }).toString(),
    })
    const code = new URL(String(approve.headers.location)).searchParams.get('code') ?? ''

    const tokenPost = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'https://app.example.com/callback',
        client_id: client.id,
        client_secret: client.clientSecret,
        code_verifier: pkce.verifier,
      }).toString(),
    })
    assert.equal(tokenPost.statusCode, 200)
    const tokens = tokenPost.json()

    // Refresh using HTTP Basic also works for the same client_secret_any client
    const basic = Buffer.from(`${client.id}:${client.clientSecret}`).toString('base64')
    const refreshBasic = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
      }).toString(),
    })
    assert.equal(refreshBasic.statusCode, 200)
    const rotated = refreshBasic.json()

    // Dual authentication methods in one request are rejected
    const dualAuth = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: rotated.refresh_token,
        client_secret: client.clientSecret,
      }).toString(),
    })
    assert.equal(dualAuth.statusCode, 400)

    // Use token to create an active MCP session
    const mcpInit = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${rotated.access_token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    })
    assert.equal(mcpInit.statusCode, 200)
    const sid = String(mcpInit.headers['mcp-session-id'])

    // Delete client cascades to grants, tokens, and live sessions
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/mcp/oauth/clients/${encodeURIComponent(client.id)}`,
      headers: { cookie: cookieHeader },
    })
    assert.equal(delRes.statusCode, 200)

    const afterMcp = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${rotated.access_token}` },
      payload: { jsonrpc: '2.0', id: 2, method: 'ping' },
    })
    assert.equal(afterMcp.statusCode, 401)

    const statusAfter = await app.inject({
      method: 'GET',
      url: '/api/mcp/status',
      headers: { cookie: cookieHeader },
    })
    assert.equal(statusAfter.json().oauth.clients.length, 0)
    assert.equal(statusAfter.json().oauth.grants.length, 0)
    assert.equal(
      statusAfter.json().sessions.filter((s: { sessionId: string }) => s.sessionId === sid).length,
      0,
    )
  } finally {
    await cleanup()
  }
})
