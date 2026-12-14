// dsh-go-github-token — store one GitHub token in the on-device credential store,
// then let every model in every conversation call the GitHub REST API.
//
// Host half: registers the `github_api` tool on the host tool registry, so any
// agent/session/model sees it, and stores the token as the GITHUB_TOKEN
// credential (hot-rotated, never in configuration or the session log).
// Native half: a composer button reads the token from the draft or clipboard,
// validates it, saves it; a panel shows status and clears it.
export const name = 'dsh-go-github-token'

const API_ROOT = 'https://api.github.com'
const TOKEN_REF = 'GITHUB_TOKEN'
const TOKEN_PATTERN = /^(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{22,})$/
const METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD']
const MAX_JSON_CHARS = 24000
const MAX_TEXT_CHARS = 12000
const STATUS_TTL_MS = 30_000

const statusCache = { at: 0, model: undefined }

export function apply(ctx) {
  // Host tools: available to every agent and conversation once loaded.
  ctx.inject(['tools'], (ctx) => registerTool(ctx))
  // Native surfaces: only on hosts with the dsh-go bridge.
  ctx.inject(['dshGo'], (ctx) => registerNative(ctx))
}

// ── token resolution ───────────────────────────────────────────────────────

/**
 * Read the stored token. A mounted credential service is authoritative, so the
 * launch environment is only consulted when the host has no credential store.
 * @returns {Promise<{ token: string, source: string } | undefined>}
 */
async function resolveToken(ctx) {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined && typeof credentials.resolve === 'function') {
    let hit
    try {
      hit = await credentials.resolve(TOKEN_REF)
    } catch {
      hit = undefined
    }
    if (typeof hit?.value === 'string' && hit.value !== '') return { token: hit.value, source: hit.source ?? 'store' }
    return undefined
  }
  const ambient = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  if (typeof ambient === 'string' && ambient !== '') return { token: ambient, source: 'env' }
  return undefined
}

// ── GitHub HTTP ────────────────────────────────────────────────────────────

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function buildUrl(path, query) {
  const raw = String(path)
  let url
  if (/^https:\/\/api\.github\.com(\/|$)/i.test(raw)) url = new URL(raw)
  else if (/^https?:\/\//i.test(raw)) throw new Error('github_api: only https://api.github.com URLs are supported')
  else url = new URL(raw.startsWith('/') ? raw : `/${raw}`, `${API_ROOT}/`)
  if (query !== undefined) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue
      url.searchParams.set(key, isPlainObject(value) || Array.isArray(value) ? JSON.stringify(value) : String(value))
    }
  }
  return url.toString()
}

function normalizeArgs(raw) {
  const args = isPlainObject(raw) ? raw : {}
  const path = typeof args.path === 'string' ? args.path.trim() : ''
  if (path === '') throw new Error('github_api: path is required, for example /repos/owner/repo/issues')
  const method = typeof args.method === 'string' && args.method !== '' ? args.method.toUpperCase() : 'GET'
  if (!METHODS.includes(method)) throw new Error(`github_api: unsupported method "${method}"`)
  const query = isPlainObject(args.query) ? args.query : undefined
  const body = isPlainObject(args.body) ? args.body : undefined
  if (body !== undefined && (method === 'GET' || method === 'HEAD')) {
    throw new Error('github_api: body requires POST, PATCH or PUT')
  }
  return { path, method, query, body }
}

function requestSignal(signal) {
  const timeout = AbortSignal.timeout(30_000)
  if (signal === undefined || signal === null) return timeout
  return AbortSignal.any([signal, timeout])
}

async function callGitHub(token, options, signal) {
  const url = buildUrl(options.path, options.query)
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'dsh-local-github-token',
  }
  if (typeof token === 'string' && token !== '') headers.authorization = `Bearer ${token}`
  let body
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(options.body)
  }
  const response = await fetch(url, { method: options.method, headers, body, signal })
  const text = await response.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = undefined
  }
  return { status: response.status, ok: response.ok, headers: response.headers, text, data }
}

function rateLimitOf(headers) {
  const rate = {}
  for (const [key, header] of [
    ['limit', 'x-ratelimit-limit'],
    ['remaining', 'x-ratelimit-remaining'],
    ['used', 'x-ratelimit-used'],
    ['reset', 'x-ratelimit-reset'],
    ['resource', 'x-ratelimit-resource'],
  ]) {
    const value = headers.get(header)
    if (value !== null && value !== '') rate[key] = value
  }
  return Object.keys(rate).length > 0 ? rate : undefined
}

function hintFor(status, message) {
  switch (status) {
    case 401:
      return 'The token is invalid or expired. Ask the user to save a new token in the GitHub panel.'
    case 403:
      return `Forbidden: the token may lack the required scope${message === undefined ? '' : ` (GitHub says: ${message})`}; check rateLimit for exhaustion.`
    case 404:
      return 'Not found: the path is wrong, or this token cannot see the resource.'
    case 409:
      return 'Conflict: the resource changed since it was read; re-read it and retry.'
    case 422:
      return 'Validation failed: read data.errors for the offending fields.'
    case 429:
      return 'Rate limited: wait until rateLimit.reset and retry.'
    default:
      return undefined
  }
}

function summarize(result) {
  const out = { status: result.status, ok: result.ok }
  const rate = rateLimitOf(result.headers)
  if (rate !== undefined) out.rateLimit = rate
  const link = result.headers.get('link')
  if (link !== null && link !== '') out.link = link
  if (result.data !== undefined) {
    let json
    try {
      json = JSON.stringify(result.data)
    } catch {
      json = undefined
    }
    if (json !== undefined && json.length > MAX_JSON_CHARS) {
      out.truncated = true
      out.text = json.slice(0, MAX_TEXT_CHARS)
    } else {
      out.data = result.data
    }
  } else {
    const text = result.text ?? ''
    out.text = text.slice(0, MAX_TEXT_CHARS)
    if (text.length > MAX_TEXT_CHARS) out.truncated = true
  }
  if (out.truncated === true) {
    out.hint = 'Response truncated. Narrow the request: use path parameters, page/per_page, or a more specific endpoint.'
  }
  if (!result.ok) {
    const message = typeof result.data?.message === 'string' ? result.data.message : undefined
    out.hint = hintFor(result.status, message) ?? `GitHub returned HTTP ${result.status}.`
  }
  return out
}

function renderResult(value) {
  try {
    const lines = [`HTTP ${value?.status ?? '?'}${value?.ok === true ? '' : ' (request failed)'}`]
    if (typeof value?.hint === 'string' && value.hint !== '') lines.push(`hint: ${value.hint}`)
    if (value?.rateLimit !== undefined) {
      const { remaining, limit } = value.rateLimit
      if (remaining !== undefined) lines.push(`rate limit: ${remaining}${limit === undefined ? '' : `/${limit}`} remaining`)
    }
    if (typeof value?.link === 'string' && value.link !== '') lines.push(`link: ${value.link}`)
    let body
    if (value?.data !== undefined) body = JSON.stringify(value.data, null, 2)
    else body = String(value?.text ?? '')
    if (body.length > 18000) body = `${body.slice(0, 18000)}\n… (truncated)`
    lines.push(body)
    return lines.join('\n')
  } catch {
    return JSON.stringify(value ?? null)
  }
}

async function runGithubCall(ctx, rawArgs, exec) {
  const options = normalizeArgs(rawArgs)
  const hit = await resolveToken(ctx)
  if (hit === undefined) {
    throw new Error('No GitHub token is configured. Ask the user to copy a personal access token and tap the GitHub token button above the composer, then retry.')
  }
  const result = await callGitHub(hit.token, options, requestSignal(exec?.signal))
  return summarize(result)
}

function registerTool(ctx) {
  ctx.tools.register({
    name: 'github_api',
    description:
      'Call the GitHub REST API with the GitHub token the user stored on this device. '
      + 'Use it for repositories, files, commits, branches, issues, pull requests, reviews, comments, releases, '
      + 'workflows, gists, users, organizations and search. '
      + 'Pass a REST path such as /repos/owner/repo/issues, plus query parameters or a JSON body when the endpoint needs them. '
      + 'Returns the HTTP status, the parsed response body and the rate-limit headers; oversized bodies are truncated, '
      + 'so narrow the request instead of asking for everything. '
      + 'When the token is missing or rejected, tell the user to update it in the app GitHub panel; do not invent credentials.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description: 'REST path beginning with /, such as /repos/octocat/Hello-World or /search/repositories?q=harness. A full https://api.github.com URL is also accepted.',
        },
        method: {
          type: 'string',
          enum: METHODS,
          default: 'GET',
          description: 'HTTP method. GET and HEAD read; POST, PATCH, PUT and DELETE change data on GitHub.',
        },
        query: {
          type: 'object',
          description: 'Query parameters merged into the URL, for example { per_page: 10, page: 2, state: "open" }.',
        },
        body: {
          type: 'object',
          description: 'JSON request body for POST, PATCH or PUT, for example { title: "Fix login", head: "me:fix", base: "main" }.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'ok'],
        properties: {
          status: { type: 'integer' },
          ok: { type: 'boolean' },
          data: {},
          text: { type: 'string' },
          hint: { type: 'string' },
          link: { type: 'string' },
          truncated: { type: 'boolean' },
          rateLimit: {
            type: 'object',
            properties: {
              limit: { type: 'string' },
              remaining: { type: 'string' },
              used: { type: 'string' },
              reset: { type: 'string' },
              resource: { type: 'string' },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    async execute(args, exec) {
      return runGithubCall(ctx, args, exec)
    },
  })
}

// ── native (dsh-go) surfaces ───────────────────────────────────────────────

function isZh(locale) {
  return !String(locale ?? '').toLowerCase().startsWith('en')
}

function pickTokenSource(scope) {
  const draft = typeof scope?.draft === 'string' ? scope.draft.trim() : ''
  const clipboard = typeof scope?.clipboard === 'string' ? scope.clipboard.trim() : ''
  if (TOKEN_PATTERN.test(draft)) return { token: draft, from: 'draft' }
  if (TOKEN_PATTERN.test(clipboard)) return { token: clipboard, from: 'clipboard' }
  return { token: '', from: '' }
}

function statusModel(zh, configured, check, login, source) {
  const statusText = check === 'ok'
    ? (zh ? '已连接' : 'Connected')
    : check === 'auth'
      ? (zh ? '令牌已失效' : 'Token rejected')
      : check === 'offline'
        ? (zh ? '已保存，连不上 GitHub' : 'Saved, GitHub unreachable')
        : check === 'saved'
          ? (zh ? '已保存' : 'Saved')
          : (zh ? '未设置' : 'Not set')
  const statusTone = check === 'ok' ? 'good' : check === 'auth' ? 'bad' : check === 'offline' ? 'warn' : 'info'
  return {
    configured,
    login,
    source,
    check,
    statusText,
    statusTone,
    accountText: login === '' ? '—' : login,
    sourceText: source === '' ? '—'
      : source === 'env'
        ? (zh ? '环境变量' : 'Environment')
        : (zh ? '本机凭据库' : 'Credential store'),
  }
}

async function storeOnlyStatus(ctx, zh) {
  const credentials = ctx.get('credentials')
  let configured = false
  if (credentials !== undefined && typeof credentials.describe === 'function') {
    try {
      const info = await credentials.describe(TOKEN_REF)
      configured = info?.configured === true
    } catch {
      configured = false
    }
  }
  return statusModel(zh, configured, configured ? 'saved' : 'none', '', '')
}

async function readStatus(ctx, fresh, zh) {
  const now = Date.now()
  if (!fresh && statusCache.model !== undefined && now - statusCache.at < STATUS_TTL_MS) return statusCache.model
  const credentials = ctx.get('credentials')
  let configured = false
  if (credentials !== undefined && typeof credentials.describe === 'function') {
    try {
      const info = await credentials.describe(TOKEN_REF)
      configured = info?.configured === true
    } catch {
      configured = false
    }
  }
  if (!configured) {
    const empty = statusModel(zh, false, 'none', '', '')
    statusCache.at = now
    statusCache.model = empty
    return empty
  }
  let check = 'saved'
  let login = ''
  let source = ''
  const hit = await resolveToken(ctx)
  if (hit === undefined) check = 'offline'
  else {
    source = hit.source
    try {
      const res = await callGitHub(hit.token, { path: '/user' }, AbortSignal.timeout(8000))
      if (res.ok && isPlainObject(res.data) && typeof res.data.login === 'string') {
        login = res.data.login
        check = 'ok'
      } else if (res.status === 401 || res.status === 403) {
        check = 'auth'
      } else {
        check = 'offline'
      }
    } catch {
      check = 'offline'
    }
  }
  const model = statusModel(zh, true, check, login, source)
  statusCache.at = now
  statusCache.model = model
  return model
}

function invalidateStatus() {
  statusCache.at = 0
  statusCache.model = undefined
}

function registerNative(ctx) {
  ctx.dshGo.on('save-token', (scope, event) => {
    const zh = isZh(event?.locale)
    const found = pickTokenSource(scope)
    const token = found.token
    if (token === '') {
      return { toast: zh ? '输入框和剪贴板里都没有 GitHub 令牌' : 'No GitHub token in the draft or clipboard' }
    }
    return {
      pending: { label: zh ? '正在校验令牌' : 'Checking token', timeoutMs: 45_000 },
      result: async (signal) => {
        let result
        try {
          result = await callGitHub(token, { path: '/user' }, requestSignal(signal))
        } catch (error) {
          if (signal?.aborted === true) return undefined
          return { toast: zh ? '连不上 GitHub，稍后再试' : 'Cannot reach GitHub right now' }
        }
        if (result.status === 401) return { toast: zh ? '令牌无效或已过期，请重新复制' : 'Token is invalid or expired; copy it again' }
        if (!result.ok) {
          return { toast: zh ? `GitHub 返回 ${result.status}，令牌未保存` : `GitHub returned ${result.status}; token not saved` }
        }
        const credentials = ctx.get('credentials')
        if (credentials === undefined || typeof credentials.set !== 'function') {
          return { toast: zh ? '这台主机没有凭据存储' : 'No credential store on this host' }
        }
        try {
          await credentials.set(TOKEN_REF, token)
        } catch (error) {
          return { toast: zh ? `保存失败：${error?.message ?? error}` : `Cannot save: ${error?.message ?? error}` }
        }
        invalidateStatus()
        const login = isPlainObject(result.data) && typeof result.data.login === 'string' ? result.data.login : ''
        const who = login === '' ? 'GitHub' : login
        // No effect can clear the composer, and insert only adds text, so warn instead of pretending.
        return {
          toast: zh
            ? (found.from === 'draft' ? `已保存 · ${who}，请删掉输入框里的令牌` : `已保存 · ${who}`)
            : (found.from === 'draft' ? `Saved · ${who}: delete the token from the composer` : `Saved · ${who}`),
        }
      },
    }
  })

  ctx.dshGo.panel('github', {
    view: (scope, caps) => {
      const zh = isZh(caps?.locale)
      return {
        type: 'stack',
        title: zh ? 'GitHub 令牌' : 'GitHub token',
        children: [
          {
            type: 'callout',
            tone: 'info',
            text: zh
              ? '把个人访问令牌（PAT）复制到剪贴板，再点输入框上方的「GitHub 令牌」保存；令牌只存本机凭据库，不进入对话。'
              : 'Copy a personal access token (PAT) to the clipboard, then tap "GitHub" above the composer. The token stays in this device credential store and never enters the conversation.',
          },
          {
            type: 'metric',
            label: zh ? '状态' : 'Status',
            value: { $: 'data.statusText' },
            tone: { $: 'data.statusTone' },
          },
          {
            type: 'keyValue',
            items: [
              { label: zh ? '账号' : 'Account', value: { $: 'data.accountText' } },
              { label: zh ? '保存位置' : 'Stored in', value: { $: 'data.sourceText' } },
            ],
          },
          {
            type: 'actions',
            items: [
              { label: zh ? '检测连接' : 'Test connection', action: 'test', style: 'primary' },
            ],
          },
          {
            type: 'text',
            tone: 'muted',
            text: zh ? '清除后，所有对话里的模型都将无法调用 GitHub。' : 'After clearing, models in every conversation lose GitHub access.',
          },
          {
            type: 'confirm',
            id: 'clear',
            confirmLabel: zh ? '清除令牌' : 'Clear token',
            cancelLabel: zh ? '取消' : 'Cancel',
          },
        ],
      }
    },
    data: async (scope, emit, caps) => {
      const zh = isZh(caps?.locale)
      emit(await storeOnlyStatus(ctx, zh))
      emit(await readStatus(ctx, false, zh))
      return () => {}
    },
    actions: {
      test: (scope, event) => {
        const zh = isZh(event?.locale)
        return {
          pending: { label: zh ? '正在检测连接' : 'Testing', timeoutMs: 20_000 },
          result: async () => {
            const model = await readStatus(ctx, true, zh)
            if (!model.configured) {
              return [
                { toast: zh ? '还没有令牌：先复制 PAT，再点输入框上方的「GitHub 令牌」' : 'No token yet: copy a PAT, then tap "GitHub" above the composer' },
                { type: 'patch', id: 'github', data: model },
              ]
            }
            if (model.check === 'auth') {
              return [
                { toast: zh ? '令牌已失效，请重新保存' : 'Token rejected; save a new one' },
                { type: 'patch', id: 'github', data: model },
              ]
            }
            if (model.login === '') {
              return [
                { toast: zh ? '令牌已保存，但暂时连不上 GitHub' : 'Token saved, but GitHub is unreachable' },
                { type: 'patch', id: 'github', data: model },
              ]
            }
            return [
              { toast: zh ? `已连接 · ${model.login}` : `Connected · ${model.login}` },
              { type: 'patch', id: 'github', data: model },
            ]
          },
        }
      },
      clear: async (scope, event) => {
        const zh = isZh(event?.locale)
        if (event?.value?.confirmed !== true) return { toast: zh ? '已取消' : 'Cancelled' }
        const current = await storeOnlyStatus(ctx, zh)
        if (!current.configured) return { toast: zh ? '还没有保存令牌，无需清除' : 'No token saved' }
        const credentials = ctx.get('credentials')
        if (credentials === undefined || typeof credentials.unset !== 'function') {
          return { toast: zh ? '这台主机没有凭据存储' : 'No credential store on this host' }
        }
        try {
          await credentials.unset(TOKEN_REF)
        } catch (error) {
          return { toast: zh ? `清除失败：${error?.message ?? error}` : `Cannot clear: ${error?.message ?? error}` }
        }
        invalidateStatus()
        return [
          { toast: zh ? '已清除 GitHub 令牌' : 'GitHub token cleared' },
          { type: 'patch', id: 'github', data: statusModel(zh, false, 'none', '', '') },
        ]
      },
    },
  })
}

// Exported for local checks only; the Loader ignores extra exports.
export const internal = {
  buildUrl,
  statusModel,
  normalizeArgs,
  summarize,
  renderResult,
  pickTokenSource,
  requestSignal,
}
