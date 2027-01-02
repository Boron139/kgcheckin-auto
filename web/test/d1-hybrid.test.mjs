// 混合状态层（D1 + KV）回归测试：
//   - 初始化/清库后绝不从 KV 迁移旧 accounts / oplog（账号只认 D1）
//   - mutateAccounts 只写变化的账号行；增删账号同步到 D1；锁释放
//   - 并发 mutateAccounts 由 D1 条件锁串行化，不丢更新
//   - scheduled 在 D1 模式下完全不再写 KV；非工作分钟不写 D1
//   - oplog 追加/裁剪/最新在前
import test from 'node:test'
import assert from 'node:assert/strict'
import worker, { __test } from '../src/index.js'
import { MockD1 } from './mock-d1.mjs'

class MemKV {
  constructor(init = {}) {
    this.map = new Map(Object.entries(init))
    this.puts = 0
    this.gets = 0
    this.deletes = 0
  }
  async get(k) { this.gets++; return this.map.has(k) ? this.map.get(k) : null }
  async put(k, v) { this.puts++; this.map.set(k, String(v)) }
  async delete(k) { this.deletes++; this.map.delete(k) }
}

const today = __test.cnDate()

function account(userid, extra = {}) {
  return {
    userid,
    nickname: 'nick-' + userid,
    addedAt: '2026-01-01T00:00:00.000Z',
    checkin: __test.emptyCheckin(today),
    ...extra,
  }
}

async function makeD1Env({ accounts = [], updatedAt = null, source = null, extraKv = {} } = {}) {
  __test.resetD1SchemaCache()
  const env = {
    STATE: new MemKV({ ...extraKv }),
    DB: new MockD1(),
    ADMIN_TOKEN: 'local-test-admin-token-0001',
    SYNC_TOKEN: 'local-test-sync-token-0001',
    ACCT_KEY: Buffer.alloc(32, 7).toString('base64'),
    SIGNIN_CLAIMS: '1',
    SIGNIN_LIMIT: '16',
  }
  if (accounts.length || updatedAt || source) {
    await __test.mutateAccounts(env, (s) => ({
      ...s,
      accounts: accounts.map((a) => ({ ...a })),
      ...(updatedAt ? { updatedAt } : {}),
      ...(source ? { source } : {}),
    }))
  }
  return env
}

function makeReq(path, { method = 'GET', body, cookie, headers = {} } = {}) {
  const h = new Headers(headers)
  if (cookie) h.set('Cookie', `kg_sess=${cookie}`)
  if (body !== undefined) h.set('Content-Type', 'application/json')
  return new Request('https://example.test' + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

test('D1：绝不从 KV 迁移旧 accounts / oplog / cron:beat，清空后即空库不回灌', async () => {
  const accounts = [account('u1'), account('u2')]
  const beat = JSON.stringify({ at: Date.now(), work: { at: new Date().toISOString(), ok: true } })
  const oldLog = JSON.stringify([{ at: '2026-12-26T03:00:00.000Z', level: 'ok', kind: 'cfg', text: '旧日志' }])
  const env = {
    STATE: new MemKV({
      accounts: JSON.stringify({ accounts, updatedAt: '2026-12-26T02:00:14.002Z', source: 'checkin' }),
      oplog: oldLog,
      'cron:beat': beat,
    }),
    DB: new MockD1(),
    ADMIN_TOKEN: 'local-test-admin-token-0001',
    ACCT_KEY: Buffer.alloc(32, 7).toString('base64'),
  }
  __test.resetD1SchemaCache()

  const state = await __test.readState(env)
  assert.equal(state.accounts.length, 0, 'KV 里残留的旧账号绝不能被迁入 D1')
  assert.equal(env.DB.rows('SELECT COUNT(*) AS n FROM accounts')[0].n, 0)
  assert.equal(env.DB.rows('SELECT COUNT(*) AS n FROM oplog')[0].n, 0)
  assert.notEqual(env.DB.meta('cron:beat'), beat)
  assert.equal(env.DB.meta('migrate:kv'), null, '不再使用 migrate:kv 迁移标记')

  // 管理员正常新增账号后，新 isolate 冷启动只走 schema:ready 快速路径，不回读 KV
  await __test.mutateAccounts(env, (s) => ({ ...s, accounts: [account('real1')] }))
  const ddlBefore = env.DB.ddl
  const writesBefore = env.DB.rowWrites
  __test.resetD1SchemaCache()
  const fresh = await __test.readState(env)
  assert.deepEqual(fresh.accounts.map((a) => a.userid), ['real1'])
  assert.equal(env.DB.ddl, ddlBefore, 'schema 已就绪时不应再执行 CREATE TABLE')
  assert.equal(env.DB.rowWrites, writesBefore, '新 isolate 冷启动不应产生任何行写入')
})

test('D1：mutateAccounts 只写变化的账号行，锁用完释放', async () => {
  const env = await makeD1Env({ accounts: [account('u1'), account('u2'), account('u3')] })
  assert.equal((await __test.readState(env)).accounts.length, 3) // 触发迁移

  const beforeRows = env.DB.rows('SELECT userid, data FROM accounts ORDER BY userid')
  const beforeWrites = env.DB.rowWrites
  await __test.mutateAccounts(env, (s) => ({
    ...s,
    accounts: s.accounts.map((a) => (a.userid === 'u2' ? { ...a, checkinAt: '06:15' } : a)),
  }))
  const delta = env.DB.rowWrites - beforeWrites
  // 抢锁 1 行 + 只更新 u2 这一行 1 行 + 释放锁 1 行 = 3，绝不能把 3 个账号整表重写
  assert.ok(delta <= 3, '只应写变化的行，实际写了 ' + delta + ' 行')
  assert.equal(env.DB.meta('accounts:lock'), '0')

  const state = await __test.readState(env)
  assert.equal(state.accounts.find((a) => a.userid === 'u2').checkinAt, '06:15')
  const afterRows = env.DB.rows('SELECT userid, data FROM accounts ORDER BY userid')
  assert.equal(afterRows.find((r) => r.userid === 'u1').data, beforeRows.find((r) => r.userid === 'u1').data)
  assert.equal(afterRows.find((r) => r.userid === 'u3').data, beforeRows.find((r) => r.userid === 'u3').data)

  // 新增 / 删除也走行级写入
  await __test.mutateAccounts(env, (s) => ({
    ...s,
    accounts: [...s.accounts.filter((a) => a.userid !== 'u3'), account('u4')],
  }))
  const after2 = await __test.readState(env)
  assert.deepEqual(after2.accounts.map((a) => a.userid), ['u1', 'u2', 'u4'])
})

test('D1：并发 mutateAccounts 由条件锁串行化，不丢更新', async () => {
  const env = await makeD1Env({ accounts: [account('u1'), account('u2')] })
  await __test.readState(env)
  await Promise.all([
    __test.mutateAccounts(env, (s) => ({
      ...s,
      accounts: s.accounts.map((a) => (a.userid === 'u1' ? { ...a, checkinAt: '01:00' } : a)),
    })),
    __test.mutateAccounts(env, (s) => ({
      ...s,
      accounts: s.accounts.map((a) => (a.userid === 'u2' ? { ...a, checkinAt: '02:00' } : a)),
    })),
  ])
  const after = await __test.readState(env)
  assert.equal(after.accounts.find((a) => a.userid === 'u1').checkinAt, '01:00')
  assert.equal(after.accounts.find((a) => a.userid === 'u2').checkinAt, '02:00')
  assert.equal(env.DB.meta('accounts:lock'), '0')
})

test('D1 scheduled：非工作分钟不写 D1 也不写 KV；工作分钟只写 D1，KV 零写入', async () => {
  const env = await makeD1Env({ accounts: [account('u1')] })
  await __test.readState(env)
  const kvWritesBefore = env.STATE.puts + env.STATE.deletes
  const d1WritesBefore = env.DB.rowWrites

  // 单账号走慢速门控，UTC 分钟 1 不是 5 的倍数 → 直接跳过
  const now = new Date()
  const atSkip = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), 1, 0)
  let pending = null
  worker.scheduled({ scheduledTime: atSkip, cron: '* * * * *' }, env, { waitUntil: (p) => { pending = p } })
  await pending
  assert.equal(env.DB.rowWrites, d1WritesBefore, '跳过时不应写 D1 任何行')
  assert.equal(env.STATE.puts + env.STATE.deletes, kvWritesBefore)
  assert.equal(env.DB.meta('cron:lock'), '0')

  // 工作分钟：无凭证账号 → 只会标记重扫并落库
  const atWork = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), 5, 0)
  pending = null
  worker.scheduled({ scheduledTime: atWork, cron: '* * * * *' }, env, { waitUntil: (p) => { pending = p } })
  await pending
  assert.equal(env.STATE.puts, 0, 'D1 模式下 scheduled 不应再写 KV（会话/限流除外）')
  assert.equal(env.STATE.deletes, 0)
  const state = await __test.readState(env)
  assert.equal(state.accounts[0].checkin.done, true)
  assert.match(String(state.accounts[0].error), /重新扫码|登录|凭证/)
  // 本轮写入：账号行 1 + updatedAt/source 2 + 锁 2 + 日志(插入+裁剪) 1~2 + 心跳 1，远小于旧 KV 的整表+多锁
  const delta = env.DB.rowWrites - d1WritesBefore
  assert.ok(delta <= 15, '一轮应只写少量行，实际 ' + delta)
  const lockVal = env.DB.meta('cron:lock')
  assert.ok(lockVal && lockVal !== '0', 'VIP 锁应处于已占用状态（等租约过期）')
})

test('D1 oplog：追加超过 LOG_MAX 自动裁剪，最新在前', async () => {
  const env = await makeD1Env({ accounts: [account('u1')] })
  await __test.readState(env)
  for (let i = 0; i < 125; i++) {
    await __test.appendLog(env, { kind: 'test', level: 'info', text: 'log-' + i, meta: { i } })
  }
  const logs = await __test.readLog(env)
  assert.equal(logs.length, 120)
  assert.equal(logs[0].text, 'log-124')
  assert.deepEqual(logs[0].meta, { i: 124 })
  assert.equal(logs[119].text, 'log-5')
  assert.equal(env.DB.rows('SELECT COUNT(*) AS n FROM oplog')[0].n, 120)
})

test('D1：/api/session 与 /api/logs 走 D1 状态正常返回', async () => {
  const env = await makeD1Env({ accounts: [account('u1'), account('u2')] })
  const guestRes = await worker.fetch(makeReq('/api/session'), env)
  assert.equal(guestRes.status, 200)
  const gs = await guestRes.json()
  assert.equal(gs.role, null)
  assert.equal(gs.needAuth, true)
  assert.equal(gs.capacity, undefined)

  let res = await worker.fetch(makeReq('/api/session', { headers: { 'X-Auth': 'local-test-admin-token-0001' } }), env)
  assert.equal(res.status, 200)
  const s = await res.json()
  assert.equal(s.role, 'admin')
  assert.equal(s.capacity.totalUsed, 2)

  res = await worker.fetch(makeReq('/api/logs', { headers: { 'X-Auth': 'local-test-admin-token-0001' } }), env)
  assert.equal(res.status, 200)
  const b = await res.json()
  assert.equal(b.ok, true)
  assert.equal(b.runtime.accounts, 2)
  assert.ok(Array.isArray(b.events))
})

test('D1：金币独立推进跑完后释放 cron:lock（meta 变回 0）', async () => {
  const realFetch = globalThis.fetch
  const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname
    if (path === '/yutc/youth/v1/user/info') return json({ status: 1, data: { account: { balance_coins: 1000, total_coins: 1000 } } })
    if (path === '/yutc/youth/v1/task/sign_state') return json({ status: 1, data: { list: [{ today: 1, state: 1, code: '' }] } })
    if (path === '/yutc/youth/v1/task/check_risk') return json({ status: 1, data: { tk: 'x' } })
    if (path === '/yutc/youth/v1/system/infos') return json({ status: 1, data: { ts: Math.floor(Date.now() / 1000), tasks: [] } })
    if (path === '/yutc/youth/v1/task/submit') return json({ status: 1, data: { awards: { coins: 100 } } })
    return json({ status: 1, data: {} })
  }
  try {
    const d = __test.cnDate()
    const now = Date.now()
    const env = await makeD1Env()
    const tokenEnc = await __test.sealToken(env, 'tk')
    const coinAcc = {
      userid: 'coin1',
      nickname: '金币',
      addedAt: '2026-01-02T00:00:00.000Z',
      tokenEnc,
      coinEnabled: true,
      coinMode: 'standard',
      checkin: { ...__test.emptyCheckin(d), listen: 1, done: true, lastAt: now },
      coin: { date: d, phase: 'daily', before: 1000, balance: 1000, nextAt: 0, updatedAt: 0, lastRunAt: 0 },
    }
    await __test.mutateAccounts(env, (s) => ({ ...s, accounts: [coinAcc] }))
    env.COIN_DELAY_MS = '0'
    await __test.readState(env)
    const base = new Date(now + 8 * 3600 * 1000)
    const at = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), base.getUTCHours(), 1, 0)
    let pending = null
    worker.scheduled({ scheduledTime: at, cron: '* * * * *' }, env, { waitUntil: (p) => { pending = p } })
    await pending
    const state = await __test.readState(env)
    const c = state.accounts.find((a) => a.userid === 'coin1')
    assert.ok(c.coin.updatedAt > 0, '金币应已推进并写回 D1')
    assert.equal(env.DB.meta('cron:lock'), '0', '金币独立拿的锁用完应释放，不能挡住下一分钟 VIP')
    assert.equal(env.STATE.puts, 0, '全程不应写 KV')
  } finally {
    globalThis.fetch = realFetch
  }
})