import assert from 'node:assert/strict'
import test from 'node:test'
import { createCloudAuth } from '../src/cloud-auth.js'

test('desktop login keeps tokens in the host and revokes the refreshed session on logout', async () => {
  const requests = []
  let clock = 0
  const auth = createCloudAuth({
    now: () => clock,
    fetcher: async (url, options) => {
      const body = JSON.parse(options.body)
      requests.push([url.pathname, body])
      if (url.pathname.endsWith('/logout')) return new Response(null, { status: 204 })
      const version = requests.length
      return Response.json({ userId: 'u', accessToken: 'access-' + version, refreshToken: 'refresh-' + version })
    },
  })
  assert.deepEqual(await auth.status(), { email: null })
  assert.deepEqual(await auth.login({ email: ' EXAMPLE@test.com ', password: 'sample' }), { email: 'example@test.com' })
  clock = 15 * 60_000
  assert.deepEqual(await auth.status(), { email: 'example@test.com' })
  assert.deepEqual(await auth.logout(), { email: null, revoked: true })
  assert.deepEqual(requests, [
    ['/v1/auth/desktop/login', { email: 'example@test.com', password: 'sample' }],
    ['/v1/auth/desktop/refresh', { refreshToken: 'refresh-1' }],
    ['/v1/auth/desktop/logout', { refreshToken: 'refresh-2' }],
  ])
})

test('an invalid refresh clears the session and offline sign-out clears it locally', async () => {
  let clock = 0
  const auth = createCloudAuth({
    now: () => clock,
    fetcher: async url => {
      if (url.pathname.endsWith('/refresh')) return new Response(null, { status: 401 })
      if (url.pathname.endsWith('/logout')) throw new Error('offline')
      return Response.json({ userId: 'u', accessToken: 'access', refreshToken: 'refresh' })
    },
  })
  await auth.login({ email: 'example@test.com', password: 'sample' })
  clock = 15 * 60_000
  assert.deepEqual(await auth.status(), { email: null })
  await auth.login({ email: 'example@test.com', password: 'sample' })
  assert.deepEqual(await auth.logout(), { email: null, revoked: false })
  assert.deepEqual(await auth.status(), { email: null })
})

test('desktop login distinguishes an undeployed route from invalid email credentials', async () => {
  let responseStatus = 404
  const auth = createCloudAuth({
    fetcher: async url => {
      assert.equal(url.pathname, '/v1/auth/desktop/login')
      return new Response(null, { status: responseStatus })
    },
  })
  const credentials = { email: 'example@test.com', password: 'sample' }
  await assert.rejects(auth.login(credentials), { status: 404, message: /尚未开通 DSH 登录/ })
  responseStatus = 401
  await assert.rejects(auth.login(credentials), { status: 401, message: /邮箱或密码错误/ })
  assert.deepEqual(await auth.status(), { email: null })
})
