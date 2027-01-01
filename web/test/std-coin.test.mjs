import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import worker, { __test } from '../src/index.js'
import { MockD1 } from './mock-d1.mjs'
import { normalizeStdCoin, publicStdCoinState, stdCoinDue, runStdCoinStep, nextHourlyCheckAt, stdCoinWindowAllowed, STD_COIN_CHEST_TASKID, STD_COIN_MEAL_TASKID, STD_COIN_RECHECK_MS, stdCoinRestWindow } from '../src/std-coin.js'

class MemKV {
  constructor(init = {}) { this.map = new Map(Object.entries(init)) }
  async get(k) { return this.map.has(k) ? this.map.get(k) : null }
  async put(k, v) { this.map.set(k, String(v)) }
  async delete(k) { this.map.delete(k) }
}

const DEFAULT_PLAT = {
  1105: { done: 0, max: 50 },
  1107: { done: 0, max: 10 },
  1108: { done: 0, max: 4 },
  45: { done: 20, max: 50 },
  1123: { done: 0, max: 1 },
  2103: { done: 0, max: 1 },
  1139: { done: 1, max: 5 },
  1135: { done: 0, max: 30 }, // 需 App 行为任务，绝不出现在白名单提交里
}

function mockFetchFactory(urls, opts = {}) {
  const plat = JSON.parse(JSON.stringify(opts.plat || DEFAULT_PLAT))
  const signed = opts.signed !== undefined ? opts.signed : false
  return async (url, init = {}) => {
    urls.push(String(url))
    const u = new URL(String(url))
    const path = u.pathname
    if (path.endsWith('/user/info')) {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { account: { balance_coins: 12345 } } }), { status: 200 })
    }
    if (path.endsWith('/task/sign_state')) {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { list: [{ code: '20270101', today: 1, state: signed ? 1 : 0, award_coins: 120 }] } }), { status: 200 })
    }
    if (path.endsWith('/system/infos')) {
      const tasks = Object.entries(plat).map(([k, v]) => ({
        profile: { taskid: Number(k), name: '任务' + k },
        state: { taskid: Number(k), done_count: v.done, max_done_count: v.max, state: v.done >= v.max ? 1 : 0, is_show: v.show !== false },
      }))
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { tasks } }), { status: 200 })
    }
    if (path.endsWith('/task/signon')) {
      if (opts.signonBusy) return new Response(JSON.stringify({ status: 0, errcode: 10002, error: '系统繁忙，请稍后重试' }), { status: 200 })
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { awards: { coins: 120 } } }), { status: 200 })
    }
    if (path.endsWith('/task/info')) {
      const tid = u.searchParams.get('taskid')
      if (tid === String(STD_COIN_CHEST_TASKID)) {
        const c = plat[1105] || { done: 0, max: 50 }
        return new Response(JSON.stringify({ status: 1, errcode: 0, data: { state: { done_count: c.done, max_done_count: c.max, next_award_time: 0 } } }), { status: 200 })
      }
      if (tid === String(STD_COIN_MEAL_TASKID)) {
        return new Response(JSON.stringify({ status: 1, errcode: 0, data: { state: { meals: (opts.meals || [{ id: 11, name: '早餐', state: 0 }]) } } }), { status: 200 })
      }
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { state: {} } }), { status: 200 })
    }
    if (path.endsWith('/lottery/info')) {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { state: { lottery: { chances: 1 }, count: { done_count: 0, max_done_count: 10 } } } }), { status: 200 })
    }
    if (path.endsWith('/lottery/exchange')) {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: {} }), { status: 200 })
    }
    if (path.endsWith('/task/submit')) {
      const body = JSON.parse(String(init.body || '{}'))
      const tid = Number(body.taskid)
      if (opts.submitHandler) {
        const custom = opts.submitHandler(tid, body)
        if (custom) return new Response(JSON.stringify(custom), { status: 200 })
      }
      const coins = tid === 1105 ? 88 : (tid === 1108 ? 120 : 50)
      const p = plat[tid] || { done: 0, max: 50 }
      p.done = Number(p.done || 0) + 1
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { awards: { coins }, state: { done_count: p.done, max_done_count: p.max, next_award_time: 0 } } }), { status: 200 })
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

test('普通版纯刷金币：端到端核验模式——先查只读签到与全量任务状态，仅对白名单且平台未满任务提交', async () => {
  const urls = []
  const res = await runStdCoinStep({
    prev: null, token: 'fake-std-token', userid: '10001', today: '2027-01-01',
    now: 1798704000000, // 北京时间 08:00
    maxCalls: 24, fetchImpl: mockFetchFactory(urls), sleepImpl: async () => {},
  })
  assert.equal(res.state.balance, 12345)
  assert.equal(res.state.signonTried, true)
  assert.ok(res.state.earnedToday >= 120 + 120, `签到+餐补+白名单应有真实入账: ${res.state.earnedToday}`)
  assert.ok(urls.some((u) => u.includes('/task/sign_state')), '必须调用只读签到状态接口')
  assert.ok(urls.some((u) => u.includes('/system/infos')), '必须调用只读全量任务列表接口')
  for (const u of urls) {
    const url = new URL(u)
    assert.ok(url.pathname.startsWith('/mstc/musicsymbol/v1/'), `应只请求普通版网关: ${url.pathname}`)
    assert.equal(/withdraw|openplat|openid|excharge|2238/i.test(url.pathname + url.search), false, `禁止请求违禁接口: ${u}`)
  }
})

test('普通版纯刷金币：冷却与跨天归一化', () => {
  const now = Date.UTC(2027, 0, 1, 0, 0, 0) // 北京时间 2027-01-01 08:00
  const s = normalizeStdCoin({ date: '2026-12-31', earnedToday: 500, chest: { count: 9 } }, '2027-01-01')
  assert.equal(s.earnedToday, 0)
  assert.equal(s.chest.count, 0)
  assert.equal(stdCoinDue({ stdCoin: { date: '2027-01-01', lastRunAt: now - 2 * 60000, phase: 'running' } }, now), false)
  assert.equal(stdCoinDue({ stdCoin: { date: '2027-01-01', lastRunAt: now - 4 * 60000, phase: 'running' } }, now), true)
  assert.equal(stdCoinDue({ stdCoin: { date: '2027-01-01', phase: 'done', lastRunAt: now - 30 * 60000, nextCheckAt: now + 60000 } }, now), false)
  assert.equal(stdCoinDue({ stdCoin: { date: '2027-01-01', phase: 'done', lastRunAt: now - 30 * 60000, nextCheckAt: now } }, now), true)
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

test('普通版刷金币仅限管理员：访客开启/关闭/手动执行/查状态均 403 且零上游请求', async () => {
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
    // 个人使用：访客即使操作本人已验证账号，开启/关闭/手动执行/查状态也一律 403
    const cfg = await worker.fetch(makeReq('/api/std-coin/config', {
      method: 'POST',
      body: { userid: 'u100', enabled: true, runNow: true },
      headers: cookie,
    }), env)
    assert.equal(cfg.status, 403)
    assert.equal((await cfg.json()).ok, false)

    const run = await worker.fetch(makeReq('/api/std-coin/run', {
      method: 'POST', body: { userid: 'u100' }, headers: cookie,
    }), env)
    assert.equal(run.status, 403)

    const st = await worker.fetch(makeReq('/api/std-coin/status?userid=u100', { headers: cookie }), env)
    assert.equal(st.status, 403)

    const off = await worker.fetch(makeReq('/api/std-coin/config', {
      method: 'POST',
      body: { enabled: false },
      headers: cookie,
    }), env)
    assert.equal(off.status, 403)

    // 数据库里的开关未被访客改动
    const adminSt = await (await worker.fetch(makeReq('/api/std-coin/status?userid=u100', { headers: { 'X-Auth': env.ADMIN_TOKEN } }), env)).json()
    assert.equal(adminSt.stdCoinEnabled, false)
    assert.equal(urls.length, 0, `访客被拒刷币请求不得触发任何酷狗上游请求：${JSON.stringify(urls)}`)

    // 访客账号列表不再下发普通版刷金币详情，开关固定为 false
    const listRes = await worker.fetch(makeReq('/api/accounts', { headers: cookie }), env)
    if (listRes.status === 200) {
      const listData = await listRes.json()
      for (const a of (listData.accounts || [])) {
        assert.equal('stdCoin' in a, false, '访客列表不应包含 stdCoin 详情')
        assert.equal(a.stdCoinEnabled, false)
      }
    }
  } finally {
    globalThis.fetch = origFetch
  }
})

function makeQuotaAwareMock(urls, overrides = {}) {
  return async (url, init = {}) => {
    urls.push(String(url))
    const u = new URL(String(url))
    const path = u.pathname
    if (path.endsWith('/user/info')) {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { account: { balance_coins: 20000 } } }), { status: 200 })
    }
    if (path.endsWith('/task/signon')) {
      return new Response(JSON.stringify(overrides.signon || { status: 1, errcode: 0, data: { awards: { coins: 100 } } }), { status: 200 })
    }
    if (path.endsWith('/task/info')) {
      const tid = Number(u.searchParams.get('taskid'))
      const custom = overrides.info && overrides.info[tid]
      if (custom) return new Response(JSON.stringify(custom), { status: 200 })
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { state: { done_count: 50, max_done_count: 50 } } }), { status: 200 })
    }
    if (path.endsWith('/lottery/exchange')) {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: {} }), { status: 200 })
    }
    if (path.endsWith('/task/submit')) {
      const body = JSON.parse(String(init.body || '{}'))
      const tid = Number(body.taskid)
      const custom = overrides.submit && overrides.submit[tid]
      if (custom) return new Response(JSON.stringify(custom), { status: 200 })
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { awards: { coins: 30 }, state: { done_count: 1, max_done_count: 50 } } }), { status: 200 })
    }
    return new Response(JSON.stringify({ status: 1, errcode: 0, data: {} }), { status: 200 })
  }
}


test('周期复检：失败/未发币任务 15 分钟退避到期且平台仍有额度时立即续领，未到期不空耗提交', async () => {
  const now = 1798704000000
  // 未到期：45 退避到 now + 10min，平台 20/50 未满也不提前打提交
  const urls1 = []
  await runStdCoinStep({
    prev: { date: '2027-01-01', signonTried: true, taskRetryAt: { 45: now + 10 * 60000 } },
    token: 't', userid: '10001', today: '2027-01-01', now, maxCalls: 24,
    fetchImpl: mockFetchFactory(urls1), sleepImpl: async () => {},
  })
  assert.equal(urls1.filter((u) => u.includes('/task/submit') && u.includes('taskid')).some((u) => u.includes('"taskid":45') || decodeURIComponent(u).includes('45')), false)
  const submitted1 = await (async () => {
    const bodies = []
    const f = mockFetchFactory([])
    return bodies
  })()
  void submitted1

  // 用一个精确记录 taskid 的 fetch 检查提交列表
  const s2 = []
  const spy2 = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) s2.push(JSON.parse(init.body).taskid)
    return mockFetchFactory([])(url, init)
  }
  await runStdCoinStep({
    prev: { date: '2027-01-01', signonTried: true, taskRetryAt: { 45: now + 10 * 60000 } },
    token: 't', userid: '10001', today: '2027-01-01', now, maxCalls: 24,
    fetchImpl: spy2, sleepImpl: async () => {},
  })
  assert.equal(s2.includes(45), false, '退避未到期的任务不提前提交')

  // 到期：taskRetryAt 已过 now，平台 20/50 未满 → 立即提交续领
  const s3 = []
  const spy3 = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) s3.push(JSON.parse(init.body).taskid)
    return mockFetchFactory([])(url, init)
  }
  await runStdCoinStep({
    prev: { date: '2027-01-01', signonTried: true, taskRetryAt: { 45: now - 1000 } },
    token: 't', userid: '10001', today: '2027-01-01', now, maxCalls: 24,
    fetchImpl: spy3, sleepImpl: async () => {},
  })
  assert.ok(s3.includes(45), '退避到期后应立即复检续领 45')
})

test('防虚假空跑：平台只读列表显示已做满(done>=max)的任务，一律不发 submit 写请求', async () => {
  const now = 1798704000000
  const submits = []
  const platFull = { 1105: { done: 50, max: 50 }, 1107: { done: 10, max: 10 }, 45: { done: 50, max: 50 }, 1123: { done: 1, max: 1 }, 2103: { done: 1, max: 1 }, 1139: { done: 5, max: 5 }, 1175: { done: 1, max: 1 }, 9: { done: 2, max: 2 }, 1160: { done: 1, max: 1 } }
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) submits.push(JSON.parse(init.body).taskid)
    return mockFetchFactory([], { plat: platFull, signed: true, meals: [{ id: 11, state: 1 }, { id: 12, state: 1 }, { id: 13, state: 1 }] })(url, init)
  }
  const res = await runStdCoinStep({ prev: null, token: 't', userid: '10001', today: '2027-01-01', now, maxCalls: 24, fetchImpl: spy, sleepImpl: async () => {} })
  assert.deepEqual(submits, [], '平台已全部做满时不应发出任何 /task/submit 写请求')
  assert.equal(res.state.earnedToday, 0)
  assert.equal(res.state.chest.count, 50)
})

test('防虚假记账：平台返回 HTTP 成功但 awards.coins = 0 时不计入 earnedToday', async () => {
  const now = 1798704000000
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { awards: { coins: 0 } } }), { status: 200 })
    }
    if (String(url).includes('/task/signon')) {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { awards: { coins: 0 } } }), { status: 200 })
    }
    if (String(url).includes('/lottery/exchange')) {
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: {} }), { status: 200 })
    }
    return mockFetchFactory([], { plat: { 45: { done: 0, max: 50 } }, signed: true })(url, init)
  }
  const res = await runStdCoinStep({ prev: null, token: 't', userid: '10001', today: '2027-01-01', now, maxCalls: 24, fetchImpl: spy, sleepImpl: async () => {} })
  assert.equal(res.state.earnedToday, 0, '空成功(coins=0)绝不能算收益')
})

test('平台真实上限优先：本地历史计数超 10 但平台 20/50 未满时仍继续推进 45', async () => {
  const now = 1798704000000
  const submits = []
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) submits.push(JSON.parse(init.body).taskid)
    return mockFetchFactory([], { plat: { 45: { done: 20, max: 50 } }, signed: true })(url, init)
  }
  const res = await runStdCoinStep({ prev: { date: '2027-01-01', taskCounts: { 45: 10 } }, token: 't', userid: '10001', today: '2027-01-01', now, maxCalls: 24, fetchImpl: spy, sleepImpl: async () => {} })
  assert.ok(submits.filter((x) => x === 45).length >= 1)
  assert.ok(res.state.taskCounts[45] > 11)
})

test('签到繁忙只退避签到自身，不冻结日常白名单任务', async () => {
  const now = 1798704000000
  const res = await runStdCoinStep({ prev: null, token: 't', userid: '10001', today: '2027-01-01', now, maxCalls: 24, fetchImpl: mockFetchFactory([], { signonBusy: true, signed: false, plat: { 45: { done: 0, max: 50 } } }), sleepImpl: async () => {} })
  assert.equal(res.state.signonTried, false)
  assert.ok(res.state.signonNextAt > now)
  assert.ok(res.state.earnedToday > 0, '日常任务仍正常拿到收益')
})

test('50053/50048 不再误判永久做满：失败后按 15 分钟退避到点再试', async () => {
  const now = 1798704000000
  let calls45 = 0
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) {
      const tid = JSON.parse(init.body).taskid
      if (tid === 45) {
        calls45++
        if (calls45 === 1) return new Response(JSON.stringify({ status: 0, errcode: 50053, error: '任务签名校验过期' }), { status: 200 })
        return new Response(JSON.stringify({ status: 1, errcode: 0, data: { awards: { coins: 100 }, state: { done_count: 1, max_done_count: 1 } } }), { status: 200 })
      }
    }
    return mockFetchFactory([], { signed: true, meals: [], plat: { 1105: { done: 50, max: 50 }, 1107: { done: 10, max: 10 }, 45: { done: 0, max: 1 } } })(url, init)
  }
  const r1 = await runStdCoinStep({ prev: null, token: 't', userid: '10001', today: '2027-01-01', now, maxCalls: 24, fetchImpl: spy, sleepImpl: async () => {} })
  assert.equal(r1.state.earnedToday, 0)
  assert.ok(Math.abs(r1.state.taskRetryAt['45'] - (now + 15 * 60 * 1000)) < 10000)

  // 15 分钟后到期复检：平台仍 0/50，再次提交成功拿币
  const r2 = await runStdCoinStep({ prev: r1.state, token: 't', userid: '10001', today: '2027-01-01', now: now + 16 * 60 * 1000, maxCalls: 24, fetchImpl: spy, sleepImpl: async () => {} })
  assert.equal(calls45, 2)
  assert.equal(r2.state.earnedToday, 100)
})

test('同步平台已领餐食与宝箱真实次数，避免显示 1/4 实际已领 3/4', async () => {
  const now = 1798704000000
  const res = await runStdCoinStep({
    prev: { meals: { ids: [11], nextAt: now - 1000 } }, token: 't', userid: '10001', today: '2027-01-01', now,
    maxCalls: 24,
    fetchImpl: mockFetchFactory([], { signed: true, plat: { 1105: { done: 50, max: 50 } }, meals: [{ id: 11, name: '早餐', state: 1 }, { id: 12, name: '午餐', state: 1 }, { id: 13, name: '晚餐', state: 1 }, { id: 14, name: '宵夜', state: 2 }] }),
    sleepImpl: async () => {},
  })
  assert.equal(res.state.chest.count, 50)
  assert.equal(res.state.chest.exhausted, true)
  assert.ok(res.state.meals.ids.length >= 3)
})

test('23:10–24:00 静默保护：23:00–23:09 允许检测，23:10 起零请求，次日按签到时间恢复', async () => {
  // 北京时间 23:05 = UTC 15:05：仍在允许窗口内，可继续检测
  const now2305 = Date.UTC(2027, 0, 1, 15, 5, 0)
  assert.equal(stdCoinRestWindow(now2305), false)
  assert.equal(stdCoinWindowAllowed(now2305), true)
  const urls2305 = []
  const r2305 = await runStdCoinStep({ prev: null, token: 't', userid: '10001', today: '2027-01-01', now: now2305, maxCalls: 24, fetchImpl: mockFetchFactory(urls2305), sleepImpl: async () => {} })
  assert.ok(urls2305.length > 0, '23:00–23:09 允许正常发起只读核验/检测请求')

  // 北京时间 23:10 = UTC 15:10：正式进入静默，0 上游请求
  const now2310 = Date.UTC(2027, 0, 1, 15, 10, 0)
  assert.equal(stdCoinRestWindow(now2310), true)
  assert.equal(stdCoinWindowAllowed(now2310), false)
  assert.equal(stdCoinDue({ stdCoin: { lastRunAt: now2305 - 30 * 60000 } }, now2310), false)
  const urls2310 = []
  const res = await runStdCoinStep({ prev: null, token: 't', userid: '10001', today: '2027-01-01', now: now2310, maxCalls: 24, fetchImpl: mockFetchFactory(urls2310), sleepImpl: async () => {} })
  assert.equal(urls2310.length, 0, '23:10 后禁止发出任何上游请求')
  assert.equal(res.gained, 0)
  assert.ok(res.message.includes('23:10'))

  // 北京时间 23:30 也处于静默
  assert.equal(stdCoinRestWindow(Date.UTC(2027, 0, 1, 15, 30, 0)), true)

  // 次日 00:05 北京 = UTC 前一日 16:05：仍在签到开始时间(5点)之前，不执行
  const nowNext = Date.UTC(2027, 0, 1, 16, 5, 0)
  assert.equal(stdCoinRestWindow(nowNext), false)
  assert.equal(stdCoinDue({ stdCoin: { lastRunAt: now2310 } }, nowNext), true) // 默认签到时间00:00，0点后已到签到时间
  assert.equal(stdCoinDue({ stdCoin: { lastRunAt: now2310 } }, nowNext, 300), false) // 若签到时间设为5:00，则00:05仍不执行
  // 次日 05:00 北京 = UTC 前一日 21:00：到签到开始时间恢复执行
  const now5am = Date.UTC(2027, 0, 1, 21, 0, 0)
  assert.equal(stdCoinDue({ stdCoin: { lastRunAt: nowNext, phase: 'done', nextCheckAt: now5am } }, now5am), true)
})

test('整点调度规则复刻：5点签到前不跑；6点没做完继续做完；6:42做完等7:00整点检测', async () => {
  const H = 5
  // 4:59 北京 = UTC 前一日 20:59，不执行任何任务
  const t459 = Date.UTC(2027, 0, 1, 20, 59, 0)
  assert.equal(stdCoinDue({ stdCoin: { lastRunAt: 0 } }, t459, 300), false)
  const urls459 = []
  const r459 = await runStdCoinStep({ prev: null, token: 't', userid: '1', today: '2027-01-02', now: t459, startMin: 300, fetchImpl: mockFetchFactory(urls459), sleepImpl: async () => {} })
  assert.equal(urls459.length, 0, '5点前不得发出任何上游请求')
  assert.ok(r459.message.includes('05:00'))

  // 5:00 到签到开始时间，允许执行
  const t500 = Date.UTC(2027, 0, 1, 21, 0, 0)
  assert.equal(stdCoinDue({ stdCoin: { lastRunAt: t459 } }, t500, 300), true)

  // 模拟 6:00 时上批尚未执行完（phase='running'）：继续推进未完成批次，而非只做整点新检测
  const t600 = Date.UTC(2027, 0, 1, 22, 0, 0)
  assert.equal(stdCoinDue({ stdCoin: { date: '2027-01-02', phase: 'running', lastRunAt: t600 - 4 * 60000 } }, t600, 300), true)

  // 模拟 6:42 本批全部执行完成 -> phase='done'，nextCheckAt 精确落在 7:00:00
  const t642 = Date.UTC(2027, 0, 1, 22, 42, 0)
  const r642 = await runStdCoinStep({
    prev: { date: '2027-01-02', phase: 'running', signonTried: true },
    token: 't', userid: '1', today: '2027-01-02', now: t642, startMin: 300, maxCalls: 30,
    fetchImpl: mockFetchFactory([], { signed: true, meals: [], plat: { 1105: { done: 50, max: 50 }, 1107: { done: 10, max: 10 } } }),
    sleepImpl: async () => {},
  })
  assert.equal(r642.state.phase, 'done')
  const t700 = Date.UTC(2027, 0, 1, 23, 0, 0) // 7:00 北京
  assert.equal(r642.state.nextCheckAt, t700, '6:42 完成后必须等 7:00 整点')
  assert.equal(stdCoinDue({ stdCoin: r642.state }, t700 - 60000, 300), false, '6:59 不能提前检测')
  assert.equal(stdCoinDue({ stdCoin: r642.state }, t700, 300), true, '7:00 整点触发检测')
})

test('跨 23 点规则：22:30 完成仍在 23:00 整点检测；23:05 完成则顺延到次日签到时间（跳过 23:10–24:00）', async () => {
  const t2230 = Date.UTC(2027, 0, 1, 14, 30, 0) // 22:30 北京
  const r = await runStdCoinStep({
    prev: { signonTried: true },
    token: 't', userid: '1', today: '2027-01-02', now: t2230, startMin: 300, maxCalls: 30,
    fetchImpl: mockFetchFactory([], { signed: true, meals: [], plat: { 1105: { done: 50, max: 50 }, 1107: { done: 10, max: 10 } } }),
    sleepImpl: async () => {},
  })
  assert.equal(r.state.phase, 'done')
  const next2300 = Date.UTC(2027, 0, 1, 15, 0, 0) // 当天 23:00 北京
  assert.equal(r.state.nextCheckAt, next2300, '22:30 做完后下一个整点 23:00 不在静默期，应在 23:00 检测')
  assert.equal(stdCoinDue({ stdCoin: r.state }, next2300, 300), true, '23:00 整点允许触发检测')

  // 23:05 完成本批，下一整点已是次日 00:00，顺延至次日签到开始时刻 05:00
  const t2305 = Date.UTC(2027, 0, 1, 15, 5, 0)
  const next5am = Date.UTC(2027, 0, 1, 21, 0, 0) // 次日 05:00 北京
  assert.equal(nextHourlyCheckAt(t2305, 300), next5am, '23:05 完成后应跳过静默期顺延到次日 05:00')
  assert.equal(nextHourlyCheckAt(t2305, 5), Date.UTC(2027, 0, 1, 16, 5, 0), '默认签到 00:05 时顺延到次日 00:05')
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
