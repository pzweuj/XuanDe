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

function extractCookiePair(res: { headers: Record<string, unknown> }, name: string): string {
  const raw = res.headers['set-cookie']
  const list = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? [raw] : []
  const prefix = `${name}=`
  for (const entry of list) {
    const pair = entry.split(';')[0].trim()
    if (pair.startsWith(prefix)) return pair
  }
  return ''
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
      assert.deepEqual(meta.scopes_supported, ['mcp', 'offline_access'])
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

    // 6. Consent page escapes client_name, sets CSRF cookie, and prompts password when not logged in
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
    const csrfCookie = extractCookiePair(authGet, 'xuande_oauth_csrf')
    assert.ok(csrfCookie)

    // Invalid CSRF rejected
    const badCsrf = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { host, cookie: csrfCookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ csrf: 'invalid-csrf', action: 'approve', password }).toString(),
    })
    assert.equal(badCsrf.statusCode, 403)

    // Wrong password returns 401 and keeps CSRF valid
    const wrongPw = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { host, cookie: csrfCookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ csrf, action: 'approve', password: 'wrong-password' }).toString(),
    })
    assert.equal(wrongPw.statusCode, 401)

    // Correct password approves and redirects with authorization code + state
    const approve = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { host, cookie: csrfCookie, 'content-type': 'application/x-www-form-urlencoded' },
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
    const denyCsrfCookie = extractCookiePair(authGetDeny, 'xuande_oauth_csrf')
    const denyRes = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { host, cookie: denyCsrfCookie, 'content-type': 'application/x-www-form-urlencoded' },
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
    const authedCsrfCookie = extractCookiePair(authedGet, 'xuande_oauth_csrf')
    const authedApprove = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: {
        host,
        cookie: [cookieHeader, authedCsrfCookie].join('; '),
        'content-type': 'application/x-www-form-urlencoded',
      },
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

    // 10. Public refresh rotation supports grace window & omitting client_id while keeping MCP session valid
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

    // Within grace window, retrying old refresh_token even WITHOUT client_id succeeds
    const graceRefresh = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
      }).toString(),
    })
    assert.equal(graceRefresh.statusCode, 200)
    const graceRotated = graceRefresh.json()
    assert.ok(graceRotated.access_token.startsWith('xd_oat_'))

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

    // 12. RFC 9700 replay detection: reusing a rotated public refresh token AFTER grace window revokes the grant
    const pkceReplay = makePkce()
    const replayAuthGet = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:43210/callback')}&code_challenge=${pkceReplay.challenge}&code_challenge_method=S256&state=rp`,
      headers: { host, cookie: cookieHeader },
    })
    const replayCsrf = extractCsrf(replayAuthGet.body)
    const replayCsrfCookie = extractCookiePair(replayAuthGet, 'xuande_oauth_csrf')
    const replayApprove = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: {
        host,
        cookie: [cookieHeader, replayCsrfCookie].join('; '),
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ csrf: replayCsrf, action: 'approve' }).toString(),
    })
    const replayCode = new URL(String(replayApprove.headers.location)).searchParams.get('code') ?? ''
    const replayTokens = (
      await app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          grant_type: 'authorization_code',
          code: replayCode,
          redirect_uri: 'http://127.0.0.1:43210/callback',
          client_id: client.client_id,
          code_verifier: pkceReplay.verifier,
        }).toString(),
      })
    ).json()

    const firstRot = (
      await app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: replayTokens.refresh_token,
          client_id: client.client_id,
        }).toString(),
      })
    ).json()

    // Backdate rotatedAt beyond grace window
    settings.db
      .prepare('UPDATE oauth_tokens SET rotatedAt=? WHERE digest=?')
      .run(
        Date.now() - 120_000,
        createHash('sha256').update(replayTokens.refresh_token).digest('hex'),
      )

    const replayAttempt = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: replayTokens.refresh_token,
        client_id: client.client_id,
      }).toString(),
    })
    assert.equal(replayAttempt.statusCode, 400)
    assert.equal(replayAttempt.json().error, 'invalid_grant')

    const revokedCheck = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host, authorization: `Bearer ${firstRot.access_token}` },
      payload: { jsonrpc: '2.0', id: 5, method: 'ping' },
    })
    assert.equal(revokedCheck.statusCode, 401)
    assert.ok(String(revokedCheck.headers['www-authenticate']).includes('error="invalid_token"'))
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
    const csrfCookie = extractCookiePair(authGet, 'xuande_oauth_csrf')
    const authPost = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { cookie: csrfCookie, 'content-type': 'application/x-www-form-urlencoded' },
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
    const csrfCookie = extractCookiePair(authGet, 'xuande_oauth_csrf')
    const approve = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: {
        cookie: [cookieHeader, csrfCookie].join('; '),
        'content-type': 'application/x-www-form-urlencoded',
      },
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

test('Gemini Web confidential client non-rotating refresh, offline_access scope, and RFC 6750 WWW-Authenticate', async () => {
  const { app, cleanup, password } = await createTestApp()
  try {
    const loginRes = await app.inject({ method: 'POST', url: '/api/login', payload: { password } })
    const cookieHeader = String(loginRes.headers['set-cookie']).split(';')[0]

    // Missing token omits error="invalid_token"; invalid token includes error="invalid_token"
    const missingTok = await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'ping' } })
    assert.equal(missingTok.statusCode, 401)
    assert.ok(!String(missingTok.headers['www-authenticate']).includes('error="invalid_token"'))

    const badTok = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer xd_oat_expired_or_invalid_token_value' },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    })
    assert.equal(badTok.statusCode, 401)
    assert.ok(String(badTok.headers['www-authenticate']).includes('error="invalid_token"'))

    const client = (
      await app.inject({
        method: 'POST',
        url: '/api/mcp/oauth/clients',
        headers: { cookie: cookieHeader },
        payload: { name: 'Gemini Web', redirectUris: ['https://gemini.google.com/oauth/cb'] },
      })
    ).json()

    const pkce = makePkce()
    const authGet = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.id)}&redirect_uri=${encodeURIComponent('https://gemini.google.com/oauth/cb')}&scope=${encodeURIComponent('mcp offline_access')}&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
      headers: { cookie: cookieHeader },
    })
    assert.equal(authGet.statusCode, 200)
    const csrf = extractCsrf(authGet.body)
    const csrfCookie = extractCookiePair(authGet, 'xuande_oauth_csrf')
    const approve = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: {
        cookie: [cookieHeader, csrfCookie].join('; '),
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ csrf, action: 'approve' }).toString(),
    })
    const code = new URL(String(approve.headers.location)).searchParams.get('code') ?? ''

    const tokens = (
      await app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'https://gemini.google.com/oauth/cb',
          client_id: client.id,
          client_secret: client.clientSecret,
          code_verifier: pkce.verifier,
        }).toString(),
      })
    ).json()
    assert.equal(tokens.scope, 'mcp offline_access')

    // Multiple sequential + concurrent refreshes with the same refresh_token all succeed and keep the same refresh_token
    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: client.id,
          client_secret: client.clientSecret,
          scope: 'mcp offline_access',
        }).toString(),
      }),
      app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: client.id,
          client_secret: client.clientSecret,
        }).toString(),
      }),
    ])
    assert.equal(r1.statusCode, 200)
    assert.equal(r2.statusCode, 200)
    assert.equal(r1.json().refresh_token, tokens.refresh_token)
    assert.equal(r2.json().refresh_token, tokens.refresh_token)

    const r3 = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: client.id,
        client_secret: client.clientSecret,
      }).toString(),
    })
    assert.equal(r3.statusCode, 200)
    assert.equal(r3.json().refresh_token, tokens.refresh_token)

    // Revoking grant immediately invalidates both access_token and refresh_token
    const status = (
      await app.inject({ method: 'GET', url: '/api/mcp/status', headers: { cookie: cookieHeader } })
    ).json()
    const grantId = status.oauth.grants[0].id
    await app.inject({
      method: 'DELETE',
      url: `/api/mcp/oauth/grants/${grantId}`,
      headers: { cookie: cookieHeader },
    })
    const postRevokeMcp = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${r3.json().access_token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    })
    assert.equal(postRevokeMcp.statusCode, 401)
    const postRevokeRefresh = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: client.id,
        client_secret: client.clientSecret,
      }).toString(),
    })
    assert.equal(postRevokeRefresh.statusCode, 400)
  } finally {
    await cleanup()
  }
})

test('OAuth authorize CSRF hardening, redirect URI policy, DCR disable, and manual client eviction protection', async () => {
  const prevDcr = process.env.XUANDE_OAUTH_DCR
  const { app, settings, cleanup, password } = await createTestApp()
  try {
    const host = '127.0.0.1:3000'
    const loginRes = await app.inject({ method: 'POST', url: '/api/login', headers: { host }, payload: { password } })
    const cookieHeader = String(loginRes.headers['set-cookie']).split(';')[0]

    // Non-loopback http:// redirect URIs rejected on both DCR and manual creation
    const badDcrHttp = await app.inject({
      method: 'POST',
      url: '/oauth/register',
      headers: { host },
      payload: { redirect_uris: ['http://example.com/cb'] },
    })
    assert.equal(badDcrHttp.statusCode, 400)

    const badManualHttp = await app.inject({
      method: 'POST',
      url: '/api/mcp/oauth/clients',
      headers: { host, cookie: cookieHeader },
      payload: { name: 'Bad HTTP', redirectUris: ['http://example.com/cb'] },
    })
    assert.equal(badManualHttp.statusCode, 400)

    // Manual client creation with https:// succeeds
    const manualClient = (
      await app.inject({
        method: 'POST',
        url: '/api/mcp/oauth/clients',
        headers: { host, cookie: cookieHeader },
        payload: { name: 'Protected Manual', redirectUris: ['https://gemini.google.com/cb'] },
      })
    ).json()

    // CSRF cookie binding, Sec-Fetch-Site, and Origin checks on POST /oauth/authorize
    const pkce = makePkce()
    const authGet = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(manualClient.id)}&redirect_uri=${encodeURIComponent('https://gemini.google.com/cb')}&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
      headers: { host, cookie: cookieHeader },
    })
    const csrf = extractCsrf(authGet.body)
    const csrfCookie = extractCookiePair(authGet, 'xuande_oauth_csrf')

    const noCsrfCookie = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: { host, cookie: cookieHeader, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ csrf, action: 'approve' }).toString(),
    })
    assert.equal(noCsrfCookie.statusCode, 403)

    const sameSitePost = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: {
        host,
        cookie: [cookieHeader, csrfCookie].join('; '),
        'sec-fetch-site': 'same-site',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ csrf, action: 'approve' }).toString(),
    })
    assert.equal(sameSitePost.statusCode, 403)

    const evilOriginPost = await app.inject({
      method: 'POST',
      url: '/oauth/authorize',
      headers: {
        host,
        cookie: [cookieHeader, csrfCookie].join('; '),
        origin: 'https://evil.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ csrf, action: 'approve' }).toString(),
    })
    assert.equal(evilOriginPost.statusCode, 403)

    // Eviction protection: filling oauth_clients to 500 with DCR clients never evicts manual clients
    const insertDcr = settings.db.prepare(
      "INSERT INTO oauth_clients(id,name,secretDigest,authMethod,redirectUris,grantTypes,responseTypes,scope,created,source) VALUES(?,?,NULL,'none','[\"http://127.0.0.1/cb\"]','[\"authorization_code\"]','[\"code\"]','mcp',?,'dcr')",
    )
    for (let i = 0; i < 499; i++) {
      insertDcr.run(`xd_dcr_fake_${i}`, `Fake ${i}`, 1000 + i)
    }
    const extraDcr = await app.inject({
      method: 'POST',
      url: '/oauth/register',
      headers: { host },
      payload: { client_name: 'Extra DCR', redirect_uris: ['http://127.0.0.1:8888/cb'] },
    })
    assert.equal(extraDcr.statusCode, 201)
    const stillExists = settings.db
      .prepare('SELECT id,source FROM oauth_clients WHERE id=?')
      .get(manualClient.id) as { id: string; source: string } | undefined
    assert.equal(stillExists?.id, manualClient.id)
    assert.equal(stillExists?.source, 'manual')

    // Disabling DCR hides registration_endpoint and returns 403
    process.env.XUANDE_OAUTH_DCR = 'false'
    const metaDisabled = (
      await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server', headers: { host } })
    ).json()
    assert.equal(metaDisabled.registration_endpoint, undefined)
    const dcrDisabled = await app.inject({
      method: 'POST',
      url: '/oauth/register',
      headers: { host },
      payload: { redirect_uris: ['http://127.0.0.1:8888/cb'] },
    })
    assert.equal(dcrDisabled.statusCode, 403)
  } finally {
    if (prevDcr === undefined) delete process.env.XUANDE_OAUTH_DCR
    else process.env.XUANDE_OAUTH_DCR = prevDcr
    await cleanup()
  }
})

test('MCP Origin validation, stale same-client session 404 recovery, and authFailures rate limit', async () => {
  const { app, cleanup, password } = await createTestApp()
  try {
    const host = '127.0.0.1:3000'
    const loginRes = await app.inject({ method: 'POST', url: '/api/login', headers: { host }, payload: { password } })
    const cookieHeader = String(loginRes.headers['set-cookie']).split(';')[0]

    // Evil Origin rejected on both /mcp and /oauth/register
    const evilMcp = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host, origin: 'https://evil.example' },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    })
    assert.equal(evilMcp.statusCode, 403)

    const evilDcr = await app.inject({
      method: 'POST',
      url: '/oauth/register',
      headers: { host, origin: 'https://evil.example' },
      payload: { redirect_uris: ['http://127.0.0.1:9999/cb'] },
    })
    assert.equal(evilDcr.statusCode, 403)

    // Matching Origin echoes exact origin and Vary: Origin (no wildcard *)
    const goodOriginOpt = await app.inject({
      method: 'OPTIONS',
      url: '/mcp',
      headers: { host, origin: `http://${host}` },
    })
    assert.equal(goodOriginOpt.statusCode, 204)
    assert.equal(goodOriginOpt.headers['access-control-allow-origin'], `http://${host}`)
    assert.equal(goodOriginOpt.headers.vary, 'Origin')

    // Same OAuth client creates two distinct grants; stale session returns 404 (and initialize allocates a new one)
    const client = (
      await app.inject({
        method: 'POST',
        url: '/api/mcp/oauth/clients',
        headers: { host, cookie: cookieHeader },
        payload: { name: 'Multi Grant Client', redirectUris: ['https://gemini.google.com/cb'] },
      })
    ).json()

    const issueGrantToken = async () => {
      const pkce = makePkce()
      const authGet = await app.inject({
        method: 'GET',
        url: `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.id)}&redirect_uri=${encodeURIComponent('https://gemini.google.com/cb')}&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
        headers: { host, cookie: cookieHeader },
      })
      const csrf = extractCsrf(authGet.body)
      const csrfCookie = extractCookiePair(authGet, 'xuande_oauth_csrf')
      const approve = await app.inject({
        method: 'POST',
        url: '/oauth/authorize',
        headers: {
          host,
          cookie: [cookieHeader, csrfCookie].join('; '),
          'content-type': 'application/x-www-form-urlencoded',
        },
        payload: new URLSearchParams({ csrf, action: 'approve' }).toString(),
      })
      const code = new URL(String(approve.headers.location)).searchParams.get('code') ?? ''
      const res = await app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'https://gemini.google.com/cb',
          client_id: client.id,
          client_secret: client.clientSecret,
          code_verifier: pkce.verifier,
        }).toString(),
      })
      return res.json().access_token as string
    }

    const tok1 = await issueGrantToken()
    const tok2 = await issueGrantToken()

    const init1 = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host, authorization: `Bearer ${tok1}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    })
    assert.equal(init1.statusCode, 200)
    const sid1 = String(init1.headers['mcp-session-id'])

    const stalePost = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host, authorization: `Bearer ${tok2}`, 'mcp-session-id': sid1 },
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    })
    assert.equal(stalePost.statusCode, 404)
    assert.equal(stalePost.json().error.code, -32004)

    const staleGet = await app.inject({
      method: 'GET',
      url: '/mcp',
      headers: { host, authorization: `Bearer ${tok2}`, 'mcp-session-id': sid1 },
    })
    assert.equal(staleGet.statusCode, 404)

    const staleDel = await app.inject({
      method: 'DELETE',
      url: '/mcp',
      headers: { host, authorization: `Bearer ${tok2}`, 'mcp-session-id': sid1 },
    })
    assert.equal(staleDel.statusCode, 404)

    // Re-initialize with stale Mcp-Session-Id cleanly succeeds with a new session ID
    const reinit = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host, authorization: `Bearer ${tok2}`, 'mcp-session-id': sid1 },
      payload: { jsonrpc: '2.0', id: 3, method: 'initialize', params: {} },
    })
    assert.equal(reinit.statusCode, 200)
    assert.ok(reinit.headers['mcp-session-id'])
    assert.notEqual(String(reinit.headers['mcp-session-id']), sid1)

    // Unauthenticated discovery probes (empty token) never trigger 429
    for (let i = 0; i < 25; i++) {
      const probe = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { host },
        payload: { jsonrpc: '2.0', id: i, method: 'ping' },
      })
      assert.equal(probe.statusCode, 401)
    }

    // 20 invalid token attempts trigger 429 with Retry-After on the 21st
    for (let i = 0; i < 20; i++) {
      const bad = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { host, authorization: 'Bearer xd_mcp_wrong_token_0123456789' },
        payload: { jsonrpc: '2.0', id: i, method: 'ping' },
      })
      assert.equal(bad.statusCode, 401)
    }
    const locked = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host, authorization: 'Bearer xd_mcp_wrong_token_0123456789' },
      payload: { jsonrpc: '2.0', id: 99, method: 'ping' },
    })
    assert.equal(locked.statusCode, 429)
    assert.ok(Number(locked.headers['retry-after']) >= 1)
  } finally {
    await cleanup()
  }
})

