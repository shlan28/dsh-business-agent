// 桌面登录会话仅在 Host 中保留，供认证和后续云端传输使用。
import { HttpError } from './store.js'

const DEFAULT_CLOUD_URL = 'https://bizagent-api.achoverse.com'
const DESKTOP_LOGIN = '/v1/auth/desktop/login'
const REFRESH_AFTER = 14 * 60_000

export function createCloudAuth({ url = DEFAULT_CLOUD_URL, fetcher = fetch, now = Date.now } = {}) {
  const endpoint = new URL(url)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && loopback)) {
    throw new Error('云端服务地址需要使用 HTTPS')
  }
  let session = null
  let pending = Promise.resolve()
  const status = () => ({ email: session?.email ?? null })

  function serialize(work) {
    const result = pending.then(work)
    pending = result.catch(() => {})
    return result
  }

  async function request(path, { body, token } = {}) {
    let response
    try {
      response = await fetcher(new URL(path, endpoint), {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      throw new HttpError(503, '暂时无法连接云端')
    }
    if (!response.ok) {
      if (path === DESKTOP_LOGIN && response.status === 404) {
        throw new HttpError(404, '当前云端尚未开通 DSH 登录，请连接支持桌面登录的测试后端。')
      }
      if (path === DESKTOP_LOGIN && response.status === 401) {
        throw new HttpError(401, '邮箱或密码错误，请确认已在 Acho App 注册并设置邮箱密码。')
      }
      const messages = {
        400: '请检查登录信息',
        401: '邮箱或密码错误，或登录已过期',
        409: '资料或同步状态已变化，请重新预览',
        413: '数据超过单次上传容量',
        422: '数据格式或容量不兼容，未写入云端',
        429: '尝试次数过多，请稍后重试',
      }
      throw new HttpError(response.status, messages[response.status] || '云端请求失败')
    }
    if (response.status === 204) return null
    return response.json().catch(() => {
      throw new HttpError(502, '云端响应格式错误')
    })
  }

  function setSession(email, result) {
    if (!result?.accessToken || !result?.refreshToken || !result?.userId) {
      throw new HttpError(502, '云端登录响应不完整')
    }
    session = { ...result, email, refreshAt: now() + REFRESH_AFTER }
  }

  async function currentSession() {
    if (!session || now() < session.refreshAt) return session
    try {
      const result = await request('/v1/auth/desktop/refresh', {
        body: { refreshToken: session.refreshToken },
      })
      if (result?.userId !== session.userId) throw new HttpError(401, '登录已过期')
      setSession(session.email, result)
    } catch (error) {
      if (error.status !== 401) throw error
      session = null
    }
    return session
  }

  return {
    status: () => serialize(async () => {
      await currentSession()
      return status()
    }),
    requestFor: async (userId, path, body) => {
      const current = await serialize(currentSession)
      if (!current || current.userId !== userId) throw new HttpError(401, '请登录原账号以继续同步')
      return request(path, { body, token: current.accessToken })
    },
    userId: () => session?.userId,
    login: ({ email, password } = {}) => serialize(async () => {
      if (session) throw new HttpError(409, '请先退出当前账号')
      if (typeof email !== 'string' || email.trim().length > 254 || !email.includes('@')
        || typeof password !== 'string' || !password || password.length > 512) {
        throw new HttpError(400, '请检查登录信息')
      }
      const address = email.trim().toLowerCase()
      const result = await request(DESKTOP_LOGIN, { body: { email: address, password } })
      setSession(address, result)
      return status()
    }),
    logout: () => serialize(async () => {
      const previous = session
      session = null
      if (!previous) return { ...status(), revoked: true }
      try {
        await request('/v1/auth/desktop/logout', { body: { refreshToken: previous.refreshToken } })
        return { ...status(), revoked: true }
      } catch {
        return { ...status(), revoked: false }
      }
    }),
  }
}
