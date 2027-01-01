import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import worker, { __test } from '../src/index.js'
import { MockD1 } from './mock-d1.mjs'
import { normalizeStdCoin, publicStdCoinState, stdCoinDue, runStdCoinStep, STD_COIN_CHEST_TASKID, STD_COIN_MEAL_TASKID } from '../src/std-coin.js'

class MemKV {
  constructor(init = {}) { this.map = new Map(Object.entries(init)) }
  async get(k) { return this.map.has(k) ? this.map.get(k) : null }
  async put(k, v) { this.map.set(k, String(v)) }
  async delete(k) { this.map.delete(k) }
}

function mockFetchFactory(urls, mode = 'ok') {
  return async (url, init = {}) => {
    urls.push(String(url))
    const u = new URL(String(url))
    const path = u.pathname
    if (mode === 'empty') {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: {} }), { status: 200 })
    }
    if (path.endsWith('/user/info')) {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { account: { balance_coins: 12345 } } }), { status: 200 })
    }
    if (path.endsWith('/task/signon')) {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { awards: { coins: 200 } } }), { status: 200 })
    }
    if (path.endsWith('/task/info')) {
      const tid = u.searchParams.get('taskid')
      if (tid === String(STD_COIN_CHEST_TASKID)) {
        return new Response(JSON.stringify({ status: 1, errcode: 0, data: { state: { done_count: 0, max_done_count: 50, next_award_time: 0 } } }), { status: 200 })
      }
      if (tid === String(STD_COIN_MEAL_TASKID)) {
        return new Response(JSON.stringify({ status: 1, errcode: 0, data: { state: { meals: [{ id: 11, name: '早餐', state: 0 }] } } }), { status: 200 })
      }
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { state: {} } }), { status: 200 })
    }
    if (path.endsWith('/lottery/exchange')) {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: {} }), { status: 200 })
    }
    if (path.endsWith('/task/submit')) {
      const body = JSON.parse(String(init.body || '{}'))
      const tid = Number(body.taskid)
      const coins = tid === 1105 ? 88 : (tid === 1108 ? 120 : 50)
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { awards: { coins }, state: { done_count: 1, max_done_count: 50, next_award_time: 0 } } }), { status: 200 })
    }
    return new Response(JSON.stringify({ status: 1, errcode: 0, data: {} }), { status: 200 })
  }
}

function makeEnv(extraAccounts = []) {
  __test.resetD1SchemaCache()
  return {
    STATE: new MemKV(),
    DB: new MockD1(),
    ADMIN_TOKEN: 'admin-token-test-123456',
    SYNC_TOKEN: 'sync-token-test-123456',
    ACCT_KEY: Buffer.alloc(32, 9).toString('base64'),
    SIGNIN_CLAIMS: '1',
    SIGNIN_LIMIT: '16',
    __seedAccounts: extraAccounts,
  }
}

function makeReq(path, { method = 'GET', body, headers = {} } = {}) {
  const h = new Headers(headers)
  if (body !== undefined) h.set('Content-Type', 'application/json')
  return new Request('https://example.test' + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
}

test('普通版纯刷金币：签到/宝箱/餐补/日常任务全部走普通版网关，绝不碰任何提现或 openid 接口', async () => {
  const urls = []
  const res = await runStdCoinStep({
    prev: null,
    token: 'fake-std-token',
    userid: '10001',
    today: '2027-01-01',
    now: 1767225600000,
    maxCalls: 16,
    fetchImpl: mockFetchFactory(urls),
    sleepImpl: async () => {},
  })
  assert.equal(res.state.balance, 12345)
  assert.equal(res.state.signonTried, true)
  assert.ok(res.state.earnedToday >= 200 + 88 + 120)
  assert.ok(res.state.chest.count >= 1)
  assert.ok(res.state.meals.ids.includes(11))
  assert.ok(urls.length > 5)
  for (const u of urls) {
    const url = new URL(u)
    assert.ok(url.pathname.startsWith('/mstc/musicsymbol/v1/'), `应只请求普通版网关: ${url.pathname}`)
    assert.equal(/withdraw|openplat|openid|excharge|2238/i.test(url.pathname + url.search), false, `禁止请求提现/兑换接口: ${u}`)
  }
})

test('普通版纯刷金币：冷却与跨天归一化', () => {
  const now = 1767225600000
  const s = normalizeStdCoin({ date: '2026-12-31', earnedToday: 500, chest: { count: 9 } }, '2027-01-01')
  assert.equal(s.earnedToday, 0)
  assert.equal(s.chest.count, 0)
  assert.equal(stdCoinDue({ stdCoin: { lastRunAt: now - 9 * 60000 } }, now), false)
  assert.equal(stdCoinDue({ stdCoin: { lastRunAt: now - 11 * 60000 } }, now), true)
  assert.equal(stdCoinDue({ stdCoin: { lastRunAt: now - 6 * 60000, chest: { due: true, nextAt: now - 1000, exhausted: false } } }, now), true)
  assert.equal(stdCoinDue({ stdCoin: { lastRunAt: now - 30 * 60000, earnPauseUntil: now + 60000 } }, now), false)
  const pub = publicStdCoinState({ chest: { count: 3 }, meals: { ids: [1, 2] } }, true)
  assert.equal(pub.chestCount, 3)
  assert.equal(pub.mealCount, 2)
  assert.equal('taskCounts' in pub, false)
})

test('接口权限与开关：未授权拒绝、管理员开关落库、未开启手动跑返回 400', async () => {
  const env = makeEnv()
  const tokenEnc = await __test.sealToken(env, 'std-token-abc')
  await __test.mutateAccounts(env, (s) => ({
    ...s,
    accounts: [{ userid: 'u100', nickname: '普通号', addedAt: new Date().toISOString(), tokenEnc, checkin: __test.emptyCheckin(__test.cnDate()) }],
    source: 'add',
  }))

  const unauth = await worker.fetch(makeReq('/api/std-coin/config', { method: 'POST', body: { userid: 'u100', enabled: true } }), env)
  assert.ok(unauth.status >= 400)

  const runClosed = await worker.fetch(makeReq('/api/std-coin/run', { method: 'POST', body: { userid: 'u100' }, headers: { 'X-Auth': env.ADMIN_TOKEN } }), env)
  assert.equal(runClosed.status, 400)

  const urls = []
  const origFetch = globalThis.fetch
  globalThis.fetch = mockFetchFactory(urls)
  try {
    const cfg = await worker.fetch(makeReq('/api/std-coin/config', {
      method: 'POST',
      body: { userid: 'u100', enabled: true, runNow: true },
      headers: { 'X-Auth': env.ADMIN_TOKEN },
    }), env)
    assert.equal(cfg.status, 200)
    const data = await cfg.json()
    assert.equal(data.stdCoinEnabled, true)
    assert.ok(data.stdCoin.earnedToday > 0)
    assert.ok(data.stdCoin.chestCount >= 1)

    const st = await (await worker.fetch(makeReq('/api/std-coin/status?userid=u100', { headers: { 'X-Auth': env.ADMIN_TOKEN } }), env)).json()
    assert.equal(st.stdCoinEnabled, true)
    assert.ok(st.stdCoin.earnedToday > 0)
  } finally {
    globalThis.fetch = origFetch
  }
  for (const u of urls) {
    assert.equal(/withdraw|openplat|openid/i.test(u), false)
  }
})

test('访客可自行开启本人账号的普通版刷金币，但不能操作他人账号，且开启时不自动执行', async () => {
  const env = makeEnv()
  const tokenEnc = await __test.sealToken(env, 'std-token-abc')
  await __test.mutateAccounts(env, (s) => ({
    ...s,
    accounts: [
      { userid: 'u100', nickname: '本人号', addedAt: new Date().toISOString(), tokenEnc, checkin: __test.emptyCheckin(__test.cnDate()) },
      { userid: 'u200', nickname: '他人号', addedAt: new Date().toISOString(), tokenEnc, checkin: __test.emptyCheckin(__test.cnDate()) },
    ],
    source: 'add',
  }))
  // 访客会话：只验证过 u100，last 也是 u100
  const sid = 'visitor-session-1'
  await env.STATE.put(`gsess:${sid}`, JSON.stringify({
    id: sid, userids: ['u100'], nicks: { u100: '本人号' }, last: 'u100',
    exp: Date.now() + 30 * 86400000, createdAt: Date.now(),
  }))
  const cookie = { Cookie: `kg_sess=${sid}` }

  // 未登录：401
  const anon = await worker.fetch(makeReq('/api/std-coin/config', { method: 'POST', body: { userid: 'u100', enabled: true } }), env)
  assert.equal(anon.status, 401)

  const urls = []
  const origFetch = globalThis.fetch
  globalThis.fetch = mockFetchFactory(urls)
  try {
    // 访客开启本人账号，即使带 runNow 也不应在配置接口里立即执行（走带冷却的 /run）
    const cfg = await worker.fetch(makeReq('/api/std-coin/config', {
      method: 'POST',
      body: { userid: 'u100', enabled: true, runNow: true },
      headers: cookie,
    }), env)
    assert.equal(cfg.status, 200)
    const data = await cfg.json()
    assert.equal(data.stdCoinEnabled, true)
    assert.equal(data.requestedEnabled, true)
    assert.equal(data.forced, false)
    assert.equal(data.tick, null, '访客开启不应触发立即执行')
    assert.equal(urls.length, 0, '访客开启配置不应请求酷狗上游')

    // 访客可读取本人账号状态
    const st = await worker.fetch(makeReq('/api/std-coin/status?userid=u100', { headers: cookie }), env)
    assert.equal(st.status, 200)
    assert.equal((await st.json()).stdCoinEnabled, true)

    // 访客尝试操作未验证的他人账号：403
    const deny = await worker.fetch(makeReq('/api/std-coin/config', {
      method: 'POST',
      body: { userid: 'u200', enabled: false },
      headers: cookie,
    }), env)
    assert.equal(deny.status, 403)

    // 不传 userid 时默认操作 last（u100），可正常关闭
    const off = await worker.fetch(makeReq('/api/std-coin/config', {
      method: 'POST',
      body: { enabled: false },
      headers: cookie,
    }), env)
    assert.equal(off.status, 200)
    assert.equal((await off.json()).stdCoinEnabled, false)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('源码审计：src 与前端不存在现金提现接口、流水线模块或微信提现绑定', () => {
  const dir = new URL('../src/', import.meta.url)
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.js')) continue
    const code = readFileSync(new URL(f, dir), 'utf8')
    assert.equal(/\/withdraw\/|withdraw\/apply|login_by_openplat|wx-openid|from '\.\/pipeline\.js'|from '\.\/wxopenid\.js'|from '\.\/std-vip\.js'/.test(code), false, `文件 ${f} 不应包含提现或旧流水线引用`)
  }
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  assert.equal(/\/withdraw\/|withdraw\/apply|login_by_openplat|wx-openid|现金提现|微信提现/.test(html), false)
})
