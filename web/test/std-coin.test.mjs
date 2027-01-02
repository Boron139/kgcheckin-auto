import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import worker, { __test } from '../src/index.js'
import { MockD1 } from './mock-d1.mjs'
import { normalizeStdCoin, publicStdCoinState, stdCoinDue, runStdCoinStep, computeNextRunAt, nextDayStartAt, stdCoinWindowAllowed, STD_COIN_CHEST_TASKID, STD_COIN_MEAL_TASKID, STD_COIN_RECHECK_MS, stdCoinRestWindow } from '../src/std-coin.js'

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
    assert.equal(/withdraw|openplat|openid|excharge|redeem/i.test(url.pathname + url.search), false, `禁止请求违禁接口: ${u}`)
  }
})

test('普通版纯刷金币：冷却与跨天归一化', () => {
  const now = Date.UTC(2027, 0, 1, 0, 10, 0) // 北京时间 2027-01-01 08:10（避开 08:00 提现窗口保护段）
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

test('事件驱动替代整点：精确到事件时刻唤醒，今日全满睡到次日原生签到时间，非整点对齐', async () => {
  // 宝箱冷却到 14:37:20（非整点）：nextCheckAt 必须精确等于该事件点
  const base = Date.UTC(2027, 0, 1, 6, 37, 20) // 北京 14:37:20
  const st = {
    signonTried: true, phase: 'running',
    chest: { count: 20, max: 50, nextAt: base + 37 * 60 * 1000 },
    meals: { ids: [1, 2, 3, 4], exhausted: true },
    taskRetryAt: { 45: base + 50 * 60 * 1000 },
  }
  const plat = { 45: { done: 10, max: 50 } }
  const sched = computeNextRunAt(st, 5, base, plat, { platLoaded: true })
  assert.equal(sched.allDoneToday, false)
  assert.equal(sched.nextCheckAt, base + 37 * 60 * 1000, '宝箱冷却 15:14:20 到期就精确 15:14:20 唤醒，不等整点')
  assert.equal(stdCoinDue({ stdCoin: { ...st, date: '2027-01-01', nextCheckAt: sched.nextCheckAt } }, sched.nextCheckAt - 1, 5), false)
  assert.equal(stdCoinDue({ stdCoin: { ...st, date: '2027-01-01', nextCheckAt: sched.nextCheckAt } }, sched.nextCheckAt, 5), true)

  // 今日全部做满 -> 睡到次日签到时间 00:05，中间不按整点醒来空跑
  const tEvening = Date.UTC(2027, 0, 1, 14, 5, 0) // 北京 22:05
  const fullPlat = { 1105: { done: 50, max: 50 }, 1107: { done: 10, max: 10 }, 45: { done: 50, max: 50 }, 1123: { done: 1, max: 1 }, 2103: { done: 1, max: 1 }, 1139: { done: 5, max: 5 }, 1175: { done: 1, max: 1 }, 9: { done: 2, max: 2 }, 1160: { done: 1, max: 1 } }
  const fullSt = { signonTried: true, chest: { count: 50, max: 50 }, meals: { ids: [1, 2, 3, 4] }, taskRetryAt: {} }
  const doneSched = computeNextRunAt(fullSt, 5, tEvening, fullPlat, { platLoaded: true })
  assert.equal(doneSched.allDoneToday, true)
  assert.equal(doneSched.nextCheckAt, Date.UTC(2027, 0, 1, 16, 5, 0), '22:05 做满直接睡到次日 00:05（原生签到时间），中间 0 空跑')
  assert.equal(stdCoinDue({ stdCoin: { ...fullSt, date: '2027-01-01', phase: 'done', nextCheckAt: doneSched.nextCheckAt } }, doneSched.nextCheckAt - 60000, 5), false)
  assert.equal(stdCoinDue({ stdCoin: { ...fullSt, date: '2027-01-01', phase: 'done', nextCheckAt: doneSched.nextCheckAt } }, doneSched.nextCheckAt, 5), true)

  // 23:05 做满同样顺延到次日 00:05（跳过 23:10–24:00 静默）
  const t2305 = Date.UTC(2027, 0, 1, 15, 5, 0)
  const s2305 = computeNextRunAt({ ...fullSt }, 5, t2305, fullPlat, { platLoaded: true })
  assert.equal(s2305.nextCheckAt, nextDayStartAt(5, t2305))
  assert.equal(s2305.nextCheckAt, Date.UTC(2027, 0, 1, 16, 5, 0))

  // 未拉到平台列表（platLoaded=false）时绝不误判全满睡到明天
  const noPlatSched = computeNextRunAt({ ...fullSt }, 5, tEvening, {}, { platLoaded: false })
  assert.equal(noPlatSched.allDoneToday, false)
  assert.ok(noPlatSched.nextCheckAt < t2305)
})

test('回归 Bug1：线上不传 sleepImpl 时使用真实 Date.now() 时钟与真实 setTimeout 等待（不再虚拟拨快）', async () => {
  const urls = []
  const submitTs = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url))
    if (u.pathname.endsWith('/task/submit')) {
      submitTs.push({ at: Date.now(), clienttime: u.searchParams.get('clienttime') })
    }
    urls.push(String(url))
    return mockFetchFactory([], { signed: true, plat: { 45: { done: 0, max: 2 } } })(url, init)
  }
  const startReal = Date.now()
  try {
    // 只让任务 45 未满 2 次，其它全满，控制耗时约 2 秒
    const realStart = Date.now()
    await runStdCoinStep({
      prev: { signonTried: true, chest: { count: 50, max: 50, exhausted: true }, meals: { ids: [1, 2, 3, 4], exhausted: true }, taskCounts: {} },
      token: 't', userid: '10001', today: '2027-01-01', now: realStart, startMin: 0, maxCalls: 12,
      fetchImpl: globalThis.fetch, sleepImpl: null, // 不传 sleepImpl = 线上真实路径
    })
    const elapsed = Date.now() - realStart
    assert.ok(submitTs.length >= 1)
    for (const s of submitTs) {
      // 请求时间戳绝不超过真实时间 5 秒以上（旧虚拟时钟会把 ts 推到未来）
      const tsMs = Number(s.clienttime) * 1000
      assert.ok(Math.abs(tsMs - s.at) < 5000, `签名时间戳应贴近真实时钟，偏差 ${tsMs - s.at}ms`)
    }
    void startReal
    void elapsed
  } finally {
    globalThis.fetch = origFetch
  }
})

test('回归 Bug2：宝箱在平台无冷却时自动连续领取（单批最多 10 次后给有限续跑点，不立刻判 done）', async () => {
  const now = 1798704000000
  const submits = []
  const sharedMock = mockFetchFactory([], {
    signed: true,
    meals: [{ id: 1, state: 1 }, { id: 2, state: 1 }, { id: 3, state: 1 }, { id: 4, state: 1 }],
    plat: { 1105: { done: 0, max: 50 }, 1107: { done: 10, max: 10 }, 45: { done: 50, max: 50 }, 1123: { done: 1, max: 1 }, 2103: { done: 1, max: 1 }, 1139: { done: 5, max: 5 }, 1175: { done: 1, max: 1 }, 9: { done: 2, max: 2 }, 1160: { done: 1, max: 1 } },
  })
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) submits.push(JSON.parse(init.body).taskid)
    return sharedMock(url, init)
  }
  const r = await runStdCoinStep({ prev: { signonTried: true }, token: 't', userid: '1', today: '2027-01-01', now, startMin: 0, maxCalls: 40, fetchImpl: spy, sleepImpl: async () => {} })
  const chestSubmits = submits.filter((x) => x === 1105).length
  assert.equal(chestSubmits, 10, `单批应自动连领 10 个宝箱，实际 ${chestSubmits}`)
  assert.equal(r.state.chest.count, 10)
  assert.equal(r.state.phase, 'running')
  assert.ok(r.state.nextCheckAt > now && r.state.nextCheckAt <= now + 10 * 60 * 1000, '宝箱未领完时必须安排短时间后续跑，不能漏领')
})

test('回归 Bug2：宝箱冷却中 nextAt 未到时不空发白跑 /task/info，精确等 nextAt 唤醒', async () => {
  const now = 1798704000000
  const urls = []
  const chestNext = now + 22 * 60000 // 22 分钟后冷却结束（非整点）
  const spy = async (url, init = {}) => {
    urls.push(String(url))
    if (String(url).includes('/task/info') && String(url).includes('taskid=1105')) {
      throw new Error('冷却未到期不应请求宝箱 /task/info')
    }
    return mockFetchFactory([], { signed: true, meals: [{ id: 1, state: 1 }, { id: 2, state: 1 }, { id: 3, state: 1 }, { id: 4, state: 1 }], plat: { 1105: { done: 10, max: 50 }, 45: { done: 50, max: 50 }, 1107: { done: 10, max: 10 } } })(url, init)
  }
  const r = await runStdCoinStep({ prev: { signonTried: true, chest: { count: 10, max: 50, due: true, nextAt: chestNext } }, token: 't', userid: '1', today: '2027-01-01', now, startMin: 0, maxCalls: 30, fetchImpl: spy, sleepImpl: async () => {} })
  assert.ok(!urls.some((u) => u.includes('/task/info') && u.includes('1105')), 'nextAt 未到不白发宝箱 info')
  assert.equal(r.state.nextCheckAt, chestNext, 'nextCheckAt 必须精确等于宝箱冷却结束时间（非整点）')
})

test('回归 Bug3：管理员 /api/accounts 下发字段与前端 renderStdCoin 一致，访客无 stdCoin', async () => {
  const env = makeEnv()
  const tokenEnc = await __test.sealToken(env, 'std-token-abc')
  await __test.mutateAccounts(env, (s) => ({
    ...s,
    accounts: [{ userid: 'u100', nickname: '本人号', addedAt: new Date().toISOString(), tokenEnc, stdCoinEnabled: true, checkin: __test.emptyCheckin(__test.cnDate()), stdCoin: { date: __test.cnDate(), chest: { count: 17, max: 50 }, meals: { ids: [1, 2, 3] }, roundLog: [{ at: Date.now(), label: '宝箱', delta: 88 }], earnedToday: 500 } }],
    source: 'add',
  }))
  const adminRes = await worker.fetch(makeReq('/api/accounts', { headers: { 'X-Auth': env.ADMIN_TOKEN } }), env)
  assert.equal(adminRes.status, 200)
  const adminData = await adminRes.json()
  const sc = adminData.accounts[0].stdCoin
  assert.equal(sc.chestCount, 17)
  assert.equal(sc.mealCount, 3)
  assert.equal(sc.rounds.length, 1)

  const sid = 'visitor-s'
  await env.STATE.put(`gsess:${sid}`, JSON.stringify({ userids: ['u100'], nicks: {}, profiles: {}, last: 'u100', exp: Date.now() + 1e6, createdAt: Date.now() }))
  const vRes = await worker.fetch(makeReq('/api/accounts', { headers: { Cookie: `kg_sess=${sid}` } }), env)
  const vData = await vRes.json()
  assert.equal('stdCoin' in vData.accounts[0], false)
  assert.equal(vData.accounts[0].stdCoinEnabled, false)
})

test('回归 Bug5：手动与自动并发互斥——同账号锁冲突返回 409，不互相覆盖进度，锁最终释放', async () => {
  const env = makeEnv()
  const tokenEnc = await __test.sealToken(env, 'std-token-abc')
  await __test.mutateAccounts(env, (s) => ({
    ...s,
    accounts: [{ userid: 'u100', nickname: '本人号', addedAt: new Date().toISOString(), tokenEnc, stdCoinEnabled: true, checkin: { ...__test.emptyCheckin(__test.cnDate()), time: '00:05' }, stdCoin: { date: __test.cnDate(), chest: { count: 1, max: 50 } } }],
    source: 'add',
  }))
  const urls = []
  const origFetch = globalThis.fetch
  globalThis.fetch = mockFetchFactory(urls)
  try {
    const [r1, r2] = await Promise.all([
      worker.fetch(makeReq('/api/std-coin/run', { method: 'POST', body: { userid: 'u100' }, headers: { 'X-Auth': env.ADMIN_TOKEN } }), env),
      worker.fetch(makeReq('/api/std-coin/run', { method: 'POST', body: { userid: 'u100' }, headers: { 'X-Auth': env.ADMIN_TOKEN } }), env),
    ])
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 409, '并发第二个手动请求应被账号锁拦截返回 409')
    // 锁已释放：稍候第三次请求可以正常执行
    const r3 = await worker.fetch(makeReq('/api/std-coin/run', { method: 'POST', body: { userid: 'u100' }, headers: { 'X-Auth': env.ADMIN_TOKEN } }), env)
    assert.equal(r3.status, 200)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('回归 Bug8：startMinutes 为 23:30 等大于 23:00 的原生签到时间时保留真实值（不被重置为 0）', async () => {
  const now = Date.UTC(2027, 0, 1, 15, 20, 0) // 23:20 北京
  const res = await runStdCoinStep({ prev: null, token: 't', userid: '1', today: '2027-01-01', now, startMin: 1410, fetchImpl: mockFetchFactory([]), sleepImpl: async () => {} })
  assert.equal(res.state.startMin, 1410, '23:30 签到时间应保留 1410 分钟')
  assert.equal(normalizeStdCoin({}, '2027-01-01', 1410).startMin, 1410)
})

test('防虚假跳过 1：手动 runNow 绕过本地软退避与宝箱/餐补软冷却，立即向平台核实领取', async () => {
  const now = 1798704000000
  const submits = []
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) submits.push(JSON.parse(init.body).taskid)
    return mockFetchFactory([], { signed: true, plat: { 45: { done: 2, max: 50 }, 1105: { done: 5, max: 50 } }, meals: [{ id: 11, state: 0 }] })(url, init)
  }
  await runStdCoinStep({
    prev: { date: '2027-01-01', signonTried: true, taskRetryAt: { 45: now + 10 * 60000 }, chest: { count: 5, max: 50, due: true, nextAt: now + 10 * 60000 }, meals: { ids: [], nextAt: now + 10 * 60000 } },
    token: 't', userid: '1', today: '2027-01-01', now, startMin: 0, maxCalls: 30, source: 'manual', fetchImpl: spy, sleepImpl: async () => {},
  })
  assert.ok(submits.includes(45), '手动执行必须无视 taskRetryAt 立即提交 45')
  assert.ok(submits.includes(1105), '手动执行必须无视本地宝箱软冷却立即核实领取')
  assert.ok(submits.includes(1108), '手动执行必须无视本地餐补软冷却立即核实领取')
})

test('防虚假跳过 2：软退避期内只要平台只读 done_count 增长（用户在 App 新做次数）立即放行领取', async () => {
  const now = 1798704000000
  const submits = []
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) submits.push(JSON.parse(init.body).taskid)
    return mockFetchFactory([], { signed: true, plat: { 45: { done: 12, max: 50 } }, meals: [] })(url, init)
  }
  await runStdCoinStep({
    prev: { date: '2027-01-01', signonTried: true, chest: { count: 50, max: 50, exhausted: true }, meals: { ids: [1, 2, 3, 4] }, taskPlatDone: { 45: 10 }, taskRetryAt: { 45: now + 10 * 60000 } },
    token: 't', userid: '1', today: '2027-01-01', now, startMin: 0, maxCalls: 30, source: 'auto', fetchImpl: spy, sleepImpl: async () => {},
  })
  assert.ok(submits.includes(45), '平台 done 从 10 增长到 12 说明有新可领次数，即使软退避未到也必须立即提交')

  // 对照组：平台 done 未增长（仍 10），软退避未到期 -> 不盲目 submit
  const s2 = []
  const spy2 = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) s2.push(JSON.parse(init.body).taskid)
    return mockFetchFactory([], { signed: true, plat: { 45: { done: 10, max: 50 } }, meals: [] })(url, init)
  }
  await runStdCoinStep({
    prev: { date: '2027-01-01', signonTried: true, chest: { count: 50, max: 50, exhausted: true }, meals: { ids: [1, 2, 3, 4] }, taskPlatDone: { 45: 10 }, taskRetryAt: { 45: now + 10 * 60000 } },
    token: 't', userid: '1', today: '2027-01-01', now, startMin: 0, maxCalls: 30, source: 'auto', fetchImpl: spy2, sleepImpl: async () => {},
  })
  assert.equal(s2.includes(45), false, '平台进度没涨且软退避未到期才不重复写提交')
})

test('防虚假跳过 3：单任务超时/异常只退避该任务，不设全局 earnPauseUntil 冻结宝箱和其它任务', async () => {
  const now = 1798704000000
  const submits = []
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) {
      const tid = Number(JSON.parse(init.body).taskid)
      submits.push(tid)
      if (tid === 45) return new Response(JSON.stringify({ status: 0, errcode: -1, error: '网络超时' }), { status: 200 })
      return new Response(JSON.stringify({ status: 1, errcode: 0, data: { awards: { coins: 66 }, state: { done_count: 1, max_done_count: 50 } } }), { status: 200 })
    }
    return mockFetchFactory([], { signed: true, plat: { 45: { done: 0, max: 50 }, 1123: { done: 0, max: 1 }, 1105: { done: 0, max: 50 } } })(url, init)
  }
  const r = await runStdCoinStep({ prev: { signonTried: true }, token: 't', userid: '1', today: '2027-01-01', now, startMin: 0, maxCalls: 30, fetchImpl: spy, sleepImpl: async () => {} })
  assert.equal(r.state.earnPauseUntil, 0, '单任务超时不应触发全局停摆')
  assert.ok(r.state.taskRetryAt['45'] > now, '失败的任务自身应写入 15 分钟复检')
  assert.ok(submits.includes(1123), '45 超时后，其它任务 1123 仍必须正常提交领取')
  assert.ok(submits.includes(1105), '45 超时后，宝箱仍必须正常领取')
  assert.ok(r.state.earnedToday > 0, '其它任务收益必须真实入账')
})

test('防虚假跳过 4：isShow=false（不在首页展示）的白名单任务只要平台 done<max 仍正常提交', async () => {
  const now = 1798704000000
  const submits = []
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) submits.push(JSON.parse(init.body).taskid)
    return mockFetchFactory([], { signed: true, plat: { 45: { done: 0, max: 50, show: false } } })(url, init)
  }
  await runStdCoinStep({ prev: { signonTried: true, chest: { count: 50, max: 50, exhausted: true }, meals: { ids: [1, 2, 3, 4] } }, token: 't', userid: '1', today: '2027-01-01', now, startMin: 0, maxCalls: 30, fetchImpl: spy, sleepImpl: async () => {} })
  assert.ok(submits.includes(45), '隐藏展示但平台有剩余次数的任务不得被跳过')
})

test('防虚假跳过 5：绝不凭 submit 错误码猜满判死——错误码返回后只写 15 分钟退避并纳入下次唤醒点', async () => {
  const now = 1798704000000
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) {
      return new Response(JSON.stringify({ status: 0, errcode: 50003, error: '已达上限' }), { status: 200 })
    }
    return mockFetchFactory([], { signed: true, meals: [{ id: 1, state: 1 }, { id: 2, state: 1 }, { id: 3, state: 1 }, { id: 4, state: 1 }], plat: { 1105: { done: 50, max: 50 }, 1107: { done: 10, max: 10 }, 45: { done: 3, max: 50 }, 1123: { done: 1, max: 1 }, 2103: { done: 1, max: 1 }, 1139: { done: 5, max: 5 }, 1175: { done: 1, max: 1 }, 9: { done: 2, max: 2 }, 1160: { done: 1, max: 1 } } })(url, init)
  }
  const r = await runStdCoinStep({ prev: { signonTried: true }, token: 't', userid: '1', today: '2027-01-01', now, startMin: 0, maxCalls: 30, fetchImpl: spy, sleepImpl: async () => {} })
  assert.equal(r.state.phase, 'running', '平台只读 done=3/50 未满，即便 submit 报 50003 也绝不能判 done 睡到明天')
  assert.equal(r.state.nextCheckAt, r.state.taskRetryAt['45'], 'nextCheckAt 必须接上该任务的 15 分钟复检唤醒点，不漏排')
})

test('防虚假跳过 6：平台只返回 3 餐已领（第 4 餐宵夜未下发）时不误判餐补齐，不睡到明天漏掉宵夜', async () => {
  const now = Date.UTC(2027, 0, 1, 3, 0, 0) // 上午 11:00 北京
  const platAllFull = { 1105: { done: 50, max: 50 }, 1107: { done: 10, max: 10 }, 45: { done: 50, max: 50 }, 1123: { done: 1, max: 1 }, 2103: { done: 1, max: 1 }, 1139: { done: 5, max: 5 }, 1175: { done: 1, max: 1 }, 9: { done: 2, max: 2 }, 1160: { done: 1, max: 1 } }
  const r = await runStdCoinStep({
    prev: { signonTried: true }, token: 't', userid: '1', today: '2027-01-01', now, startMin: 5, maxCalls: 30,
    fetchImpl: mockFetchFactory([], { signed: true, plat: platAllFull, meals: [{ id: 1, state: 1 }, { id: 2, state: 1 }, { id: 3, state: 1 }] }),
    sleepImpl: async () => {},
  })
  assert.equal(r.state.meals.exhausted, false, '只返回 3 餐不能标记 4 餐全部毕业')
  assert.equal(r.state.phase, 'running', '宵夜未领绝不能 phase=done 睡到明天')
  assert.ok(r.state.nextCheckAt < nextDayStartAt(5, now), '必须在今天稍后继续醒来查餐补')
})

test('防虚假跳过 7：线上真实时钟路径跨 23:10 立即刹车，跨点后 0 写请求且收尾不查余额，顺延次日签到时间', async () => {
  const tStart = Date.UTC(2027, 0, 1, 15, 8, 50) // 北京 23:08:50
  let mockNow = tStart
  const origDateNow = Date.now
  const origSetTimeout = globalThis.setTimeout
  Date.now = () => mockNow
  // 每次线上真实 setTimeout 立即执行并把真实时钟推进 20 秒，模拟真实网络与间隔耗时跨过 23:10
  globalThis.setTimeout = (fn) => { mockNow += 20 * 1000; fn(); return 0 }

  const submitTimes = []
  const urlTimes = []
  const baseMock = mockFetchFactory([], { signed: false, plat: { 1105: { done: 0, max: 50 }, 45: { done: 0, max: 50 } } })
  const spy = async (url, init = {}) => {
    urlTimes.push({ url: String(url), t: Date.now() })
    if (String(url).includes('/task/submit')) submitTimes.push(Date.now())
    return baseMock(url, init)
  }
  try {
    const r = await runStdCoinStep({
      prev: null, token: 't', userid: '1', today: '2027-01-01', now: tStart, startMin: 5, maxCalls: 30,
      fetchImpl: spy, sleepImpl: null, // 线上真实路径（Date.now + setTimeout）
    })
    const restBoundary = Date.UTC(2027, 0, 1, 15, 10, 0)
    assert.ok(submitTimes.length > 0, '23:08:50 起始应已正常做过一部分任务')
    assert.ok(submitTimes.every((t) => t < restBoundary), '23:10:00 之后绝不能再发出任何 submit 写请求')
    assert.equal(urlTimes.filter((x) => x.t >= restBoundary).length, 0, '跨过 23:10 后连收尾 /user/info 都不再请求')
    assert.equal(r.state.phase, 'running')
    assert.equal(r.state.nextCheckAt, nextDayStartAt(5, restBoundary), '跨点收尾后必须精确睡到次日原生签到时间')
  } finally {
    Date.now = origDateNow
    globalThis.setTimeout = origSetTimeout
  }
})

test('二次复盘防饿死：45 单批不抢光预算导致高价值 1123/2103 被跳过——优先跑小次数高价值任务，45 最后吃剩余预算', async () => {
  const now = 1798704000000
  const submits = []
  const sharedMock = mockFetchFactory([], {
    signed: true,
    meals: [{ id: 1, state: 1 }, { id: 2, state: 1 }, { id: 3, state: 1 }, { id: 4, state: 1 }],
    plat: {
      1105: { done: 0, max: 50 }, 1107: { done: 10, max: 10 },
      45: { done: 0, max: 50 }, 1123: { done: 0, max: 1 }, 2103: { done: 0, max: 1 },
    },
  })
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) submits.push(JSON.parse(init.body).taskid)
    return sharedMock(url, init)
  }
  await runStdCoinStep({
    prev: { signonTried: true }, token: 't', userid: '1', today: '2027-01-01', now, startMin: 0,
    maxCalls: 18, fetchImpl: spy, sleepImpl: async () => {}, // 故意给小预算制造资源竞争
  })
  assert.ok(submits.includes(1123), '即便预算紧张，高价值任务 1123 也必须优先于 45 提交')
  assert.ok(submits.includes(2103), '2103 也必须优先于 45 提交')
  const first45Idx = submits.indexOf(45)
  if (first45Idx !== -1) {
    assert.ok(submits.indexOf(1123) < first45Idx, '1123 必须排在 45 之前执行')
  }
})

test('二次复盘防误跳：平台任务 max_done_count=0（上限字段缺失）时允许尝试 1 次，且绝不据此判全满睡到明天', async () => {
  const now = Date.UTC(2027, 0, 1, 2, 0, 0) // 北京 10:00
  const submits = []
  const plat = { 1105: { done: 50, max: 50 }, 1107: { done: 10, max: 10 }, 45: { done: 0, max: 0 }, 1123: { done: 1, max: 1 }, 2103: { done: 1, max: 1 }, 1139: { done: 5, max: 5 }, 1175: { done: 1, max: 1 }, 9: { done: 2, max: 2 }, 1160: { done: 1, max: 1 } }
  const shared = mockFetchFactory([], { signed: true, plat, meals: [{ id: 1, state: 1 }, { id: 2, state: 1 }, { id: 3, state: 1 }, { id: 4, state: 1 }] })
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) submits.push(JSON.parse(init.body).taskid)
    return shared(url, init)
  }
  const r = await runStdCoinStep({ prev: { signonTried: true }, token: 't', userid: '1', today: '2027-01-01', now, startMin: 5, maxCalls: 30, fetchImpl: spy, sleepImpl: async () => {} })
  assert.ok(submits.includes(45), 'max 字段为 0 但有平台任务时也应允许试 1 次，不直接跳过漏币')
  assert.equal(r.state.phase, 'running', 'max<=0 不是全满证据，不能据此睡到明天')
  assert.ok(r.state.nextCheckAt < nextDayStartAt(5, now), '必须安排今天内再次复检')
})

test('二次复盘：宝箱计数本地只增不减（平台 submit 返回滞后 done_count 时不回退），抽奖成功后同步平台进度快照', async () => {
  const now = 1798704000000
  // 宝箱平台列表 done=5，submit 返回滞后 done_count=5（其实已领到第 6 个），本地必须计为 >=6 不回退
  const spy = async (url, init = {}) => {
    if (String(url).includes('/task/submit')) {
      const tid = Number(JSON.parse(init.body).taskid)
      if (tid === 1105) {
        return new Response(JSON.stringify({ status: 1, errcode: 0, data: { awards: { coins: 88 }, state: { done_count: 5, max_done_count: 50, next_award_time: 0 } } }), { status: 200 })
      }
      if (tid === 1107) {
        return new Response(JSON.stringify({ status: 1, errcode: 0, data: { awards: { coins: 30 }, state: { done_count: 1, max_done_count: 10 } } }), { status: 200 })
      }
    }
    return mockFetchFactory([], { signed: true, plat: { 1105: { done: 5, max: 50 }, 1107: { done: 0, max: 10 } }, meals: [{ id: 1, state: 1 }, { id: 2, state: 1 }, { id: 3, state: 1 }, { id: 4, state: 1 }] })(url, init)
  }
  const r = await runStdCoinStep({ prev: { signonTried: true }, token: 't', userid: '1', today: '2027-01-01', now, startMin: 0, maxCalls: 40, fetchImpl: spy, sleepImpl: async () => {} })
  assert.ok(r.state.chest.count >= 10, `平台 done 滞后返回 5 时本地计数必须递增到 >=10，实际 ${r.state.chest.count}`)
  assert.equal(r.state.taskPlatDone[1107], 1, '抽奖成功后 taskPlatDone 快照应同步为最新完成次数，避免下轮误判进度新增绕过退避')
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

test('三次复盘修复：Cron 普通版刷币不抢也不释放全局 cron:lock（预占 cron:lock 时仍能独立推进）', async () => {
  const env = makeEnv()
  const tokenEnc = await __test.sealToken(env, 'std-cron-lock-token')
  const today = __test.cnDate()
  await __test.mutateAccounts(env, (s) => ({
    ...s,
    accounts: [{
      userid: 'std_cron_iso_1', nickname: '锁隔离测试号', addedAt: new Date().toISOString(),
      tokenEnc, stdCoinEnabled: true, startMin: 0,
      checkin: { ...__test.emptyCheckin(today), done: true },
      stdCoin: { date: today, phase: 'running', nextCheckAt: Date.now() - 5000, lastRunAt: 0, signonTried: false },
    }],
    source: 'add',
  }))
  // 模拟另一个分片的 VIP/概念版正持有有效全局 cron:lock
  const heldVal = `otherworker|${Date.now() + 120000}`
  await env.DB.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('cron:lock', ?)").bind(heldVal).run()

  const urls = []
  const origFetch = globalThis.fetch
  globalThis.fetch = mockFetchFactory(urls)
  const waits = []
  try {
    worker.scheduled({ scheduledTime: Date.now(), cron: '* * * * *' }, env, { waitUntil: (p) => waits.push(p) })
    await Promise.all(waits)
  } finally {
    globalThis.fetch = origFetch
  }

  const after = await __test.readState(env)
  const acc = after.accounts.find((a) => a.userid === 'std_cron_iso_1')
  assert.ok(acc && Number(acc.stdCoin.lastRunAt) > 0, 'cron:lock 被其它任务占用时，普通版刷币仍应独立推进并落库')
  assert.ok(Number(acc.stdCoin.earnedToday) > 0, '独立推进应产生真实平台金币入账')

  const lockRow = await env.DB.prepare("SELECT value FROM meta WHERE key = 'cron:lock'").first()
  assert.equal(lockRow && lockRow.value, heldVal, '普通版刷币不得占用、覆盖或释放其它任务持有的 cron:lock')
})

test('三次复盘展示与 HTML 结构防回归：chestMax 下发、日志 label 不重复金额、acctSheet 在 annModal 前闭合', async () => {
  const pub = publicStdCoinState({ chest: { count: 3, max: 50 }, meals: { ids: [1, 2] } }, true)
  assert.equal(pub.chestMax, 50)

  const r = await runStdCoinStep({
    prev: null, token: 't', userid: '1', today: '2027-01-01',
    now: 1798704000000, maxCalls: 30, fetchImpl: mockFetchFactory([], { plat: { 45: { done: 20, max: 50 } } }), sleepImpl: async () => {},
  })
  for (const e of r.state.roundLog) {
    assert.equal(/[（(]\s*\+\d+\s*[）)]/.test(e.label), false, `roundLog label 不应再内嵌金额导致前端 +delta 重复显示: ${e.label}`)
  }

  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  const iStart = html.indexOf('id="acctSheet"')
  const iAnn = html.indexOf('id="annModal"')
  assert.ok(iStart > 0 && iAnn > iStart)
  const seg = html.slice(html.lastIndexOf('<div', iStart), iAnn)
  let depth = 0
  for (const m of seg.matchAll(/<(\/?)div\b[^>]*>/g)) {
    depth += m[1] ? -1 : 1
  }
  assert.equal(depth, 0, '从 #acctSheet 到 #annModal 之间 div 开闭必须归零，避免公告弹窗被吞进账号弹窗导致关闭账号弹窗后公告无法显示')

  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')
  const s0 = src.indexOf('// 普通版刷金币（仅管理员开启）：事件驱动精确唤醒')
  const s1 = src.indexOf('// 非工作分钟且没有金币推进', s0)
  const block = src.slice(s0, s1)
  assert.ok(s0 > 0 && s1 > s0)
  assert.equal(block.includes('acquireCronLock') || block.includes('releaseCronLock'), false, '普通版刷币调度块不得调用全局 cron:lock 锁')
  assert.equal(src.includes('patchStdCoinWithRetry(env, acc.userid'), true, '刷币结果写库必须走带重试的兜底函数')
})

test('继续复盘修复：token 缺失退避过窗口收敛（23:00 后加15分钟不落入静默期）、不受 VIP failure 连坐、关开关不显示下次', async () => {
  const { fitToWindow } = await import('../src/std-coin.js')
  // 北京时间 2027-01-01 23:02（UTC 15:02）
  const t2302 = Date.UTC(2027, 0, 1, 15, 2, 0)
  const retry2302 = fitToWindow(t2302 + 15 * 60 * 1000, 5, t2302)
  assert.equal(retry2302, nextDayStartAt(5, t2302), '23:02 的 15 分钟后是 23:17 静默期，必须顺延到次日 00:05 签到开始时间')
  assert.equal(stdCoinWindowAllowed(retry2302, 5), true, '收敛后的唤醒时间必须位于允许执行窗口内')

  // 北京时间 22:50 的 15 分钟后是 23:05（仍在允许窗口内），不应被提前或推迟到明天
  const t2250 = Date.UTC(2027, 0, 1, 14, 50, 0)
  const retry2250 = fitToWindow(t2250 + 15 * 60 * 1000, 5, t2250)
  assert.equal(retry2250, t2250 + 15 * 60 * 1000, '23:05 仍在允许执行窗口内，应保持精确唤醒时间')

  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')
  assert.ok(src.includes('st.nextCheckAt = fitToWindow('), 'token 缺失写回的 nextCheckAt 必须经过 fitToWindow')
  const b0 = src.indexOf('// 普通版刷金币（仅管理员开启）：事件驱动精确唤醒')
  const b1 = src.indexOf('// 非工作分钟且没有金币推进', b0)
  const block = src.slice(b0, b1)
  assert.equal(/if\s*\(\s*state\s*&&\s*!failure\s*\)/.test(block), false, '普通版调度块不得再以 !failure 作为前置执行条件连坐跳过')

  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  const uIdx = html.indexOf("$('stdCoinUpdated').textContent =")
  assert.ok(html.slice(uIdx, uIdx + 260).includes('on'), '右上角下次执行时间显示必须判断开关 on 状态')
})
