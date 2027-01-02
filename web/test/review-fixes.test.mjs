// 回归测试：Node 内置 test runner（cd web && node --test test/），不引入新依赖。
// 覆盖 2026-12-20 复审修复的关键点：状态谓词、风控、账号锁、响应可见范围、损坏保护等。
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import worker, { __test } from '../src/index.js'
import { md5 } from '../src/md5.js'
import { pickAvatar, getMyUserInfo } from '../src/kugou.js'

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

function makeEnv() {
  return {
    STATE: new MemKV(),
    ADMIN_TOKEN: 'local-test-admin-token-0001',
    SYNC_TOKEN: 'local-test-sync-token-0001',
    ACCT_KEY: Buffer.alloc(32, 7).toString('base64'),
  }
}

const ADMIN_H = { 'X-Auth': 'local-test-admin-token-0001' }

function seedSession(kv, id, userids) {
  kv.map.set(`gsess:${id}`, JSON.stringify({
    userids,
    nicks: {},
    profiles: {},
    last: userids[0] || '',
    createdAt: Date.now(),
    exp: Date.now() + 30 * 86400 * 1000,
  }))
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

function account(userid, today, extra = {}) {
  return {
    userid,
    nickname: 'nick-' + userid,
    addedAt: '2026-01-01T00:00:00.000Z',
    checkin: __test.emptyCheckin(today),
    ...extra,
  }
}

function seedAccounts(env, accounts) {
  env.STATE.map.set('accounts', JSON.stringify({ accounts, updatedAt: null, source: null }))
}

function readAccounts(env) {
  return JSON.parse(env.STATE.map.get('accounts')).accounts
}

test('md5 标准向量', () => {
  const cases = ['', 'a', 'abc', 'message digest', 'abcdefghijklmnopqrstuvwxyz',
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
    '12345678901234567890123456789012345678901234567890123456789012345678901234567890', '中文测试']
  for (const s of cases) {
    assert.equal(md5(s), crypto.createHash('md5').update(s, 'utf8').digest('hex'))
  }
})

test('pickAvatar: 只接受酷狗图床域名（https）', () => {
  assert.equal(pickAvatar({ pic: 'https://c1.kgimg.com/abc.jpg' }), 'https://c1.kgimg.com/abc.jpg')
  assert.equal(pickAvatar({ pic: 'http://c1.kgimg.com/abc.jpg' }), 'https://c1.kgimg.com/abc.jpg')
  assert.equal(pickAvatar({ pic: 'https://evil.example.com/x.jpg' }), '')
  assert.equal(pickAvatar({ pic: 'abc.jpg' }), 'https://c1.kgimg.com/v2/kugouicon/abc.jpg')
  assert.equal(pickAvatar({ pic: 'https://kgimg.com.evil.com/x.jpg' }), '')
})

test('getMyUserInfo: https 失败时不回退明文 http', async () => {
  const realFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async (u) => { urls.push(String(u)); throw new Error('net down') }
  try {
    await assert.rejects(() => getMyUserInfo({ token: 'tok', userid: '1' }))
    assert.equal(urls.length, 1)
    assert.ok(urls[0].startsWith('https://'))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('isPending: done / 风控冷却 / 到点 的判断', () => {
  const today = __test.cnDate()
  assert.equal(__test.isPending({ userid: 'u1' }, today, 0, Date.now()), true)
  assert.equal(__test.isPending({ userid: 'u1', checkin: { date: today, done: true } }, today, 0), false)
  const future = Date.now() + 3600000
  assert.equal(__test.isPending({ userid: 'u1', checkin: { date: today, done: false, risk: true, nextRetryAt: future } }, today, 0), false)
  assert.equal(__test.isPending({ userid: 'u1', checkin: { date: today, done: false, risk: true, nextRetryAt: Date.now() - 1 } }, today, 0), true)
  assert.equal(__test.isPending({ userid: 'u1', checkinAt: '23:59' }, today, 0), false)
  // 今天已经领到过部分次数（手动或之前自动领过）→ 视为进行中，继续自动补满，不受随机时段限制
  assert.equal(__test.isPending({ userid: 'u1', checkinAt: '23:59', checkin: { date: today, done: false, claims: 2 } }, today, 0), true)
  assert.equal(__test.isPending({ userid: 'u1', checkinAt: '23:59', checkin: { date: today, done: false, claims: 0 } }, today, 0), false)
})

test('publicStats: 只领了部分广告次数不算已完成', () => {
  const today = __test.cnDate()
  const s = __test.publicStats({
    accounts: [
      { userid: 'a', ok: true, lastCheckin: today, checkin: { date: today, claims: 8, adTotal: 8, quota: true, done: true } },
      { userid: 'b', ok: true, lastCheckin: today, checkin: { date: today, claims: 2, adTotal: 8, quota: false, done: false } },
      { userid: 'c', ok: true, lastCheckin: today, checkin: { date: today, claims: 1, adTotal: 8, quota: false, done: false, risk: true } },
      { userid: 'd', ok: true, lastCheckin: today, checkin: { date: today, claims: 0, adTotal: 8, quota: true, done: true } },
      { userid: 'e', ok: false, error: '风控/需验证（51002）', checkin: { date: today, claims: 0, adTotal: 8, done: false } },
    ],
  })
  assert.equal(s.total, 5)
  assert.equal(s.done, 2)
  assert.equal(s.wait, 1)
  assert.equal(s.err, 2)
})

test('scheduled: 只有风控冷却中的账号时不写任何 KV（不拿锁）', async () => {
  const env = makeEnv()
  const today = __test.cnDate()
  const acc = account('u1', today)
  acc.checkin.risk = true
  acc.checkin.nextRetryAt = Date.now() + 3600000
  seedAccounts(env, [acc])
  env.STATE.map.set('cron:beat', JSON.stringify({ at: Date.now(), work: null }))

  let pending = null
  worker.scheduled({}, env, { waitUntil: (p) => { pending = p } })
  assert.ok(pending)
  await pending

  assert.equal(env.STATE.map.has('cron:lock'), false)
  assert.equal(env.STATE.puts, 0)
})

test('/api/schedule: 普通扫码会话返回 401，管理员可设置并拿到全部账号', async () => {
  const env = makeEnv()
  const today = __test.cnDate()
  seedAccounts(env, [account('u1', today), account('u2', today)])
  seedSession(env.STATE, 's1', ['u1'])

  const guestRes = await worker.fetch(makeReq('/api/schedule', {
    method: 'POST', cookie: 's1', body: { userid: 'u1', mode: 'default' },
  }), env)
  assert.equal(guestRes.status, 401)

  const res = await worker.fetch(makeReq('/api/schedule', {
    method: 'POST', headers: ADMIN_H, body: { userid: 'u1', mode: 'default' },
  }), env)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.deepEqual(body.accounts.map((a) => a.userid), ['u1', 'u2'])
})

test('/api/accounts: 今天有失败账号时 latestRun.conclusion 为 failed', async () => {
  const env = makeEnv()
  const today = __test.cnDate()
  const acc = account('u1', today)
  acc.lastCheckin = today
  acc.ok = false
  acc.error = 'x'
  seedAccounts(env, [acc])
  seedSession(env.STATE, 's1', ['u1'])

  const guestAcc = await worker.fetch(makeReq('/api/accounts', { cookie: 's1' }), env)
  assert.equal(guestAcc.status, 401)

  const res = await worker.fetch(makeReq('/api/accounts', { headers: ADMIN_H }), env)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.latestRun.conclusion, 'failed')
})

test('readState 损坏时返回 500 且带明确错误，而不是空列表', async () => {
  const env = makeEnv()
  env.STATE.map.set('accounts', '{broken json')
  const res = await worker.fetch(makeReq('/api/accounts', { headers: ADMIN_H }), env)
  assert.equal(res.status, 500)
  const body = await res.json()
  assert.match(String(body.error), /账号数据解析失败/)
})

test('signinStep: 广告领取返回 51002 也进入风控状态（不按普通失败收尾）', async () => {
  const env = makeEnv()
  const realNow = Date.now
  const fixed = Date.parse('2026-12-19T12:00:00+08:00') // 周六，避开周日 token 刷新分支
  Date.now = () => fixed
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (url) => {
    calls++
    const u = String(url)
    if (u.includes('listen_song')) return new Response(JSON.stringify({ status: 1, data: {} }), { status: 200 })
    if (u.includes('play_report')) return new Response(JSON.stringify({ status: 0, error_code: 51002, error_msg: 'risk' }), { status: 200 })
    throw new Error('unexpected fetch ' + u)
  }
  try {
    const tokenEnc = await __test.sealToken(env, 'tok-1')
    const acc = { userid: 'u1', tokenEnc, checkin: __test.emptyCheckin('2026-12-19') }
    const r = await __test.signinStep(env, acc, { maxClaims: 1 })
    assert.equal(r.checkin.risk, true)
    assert.equal(r.checkin.done, false)
    assert.equal(r.checkin.listen, 1)
    assert.ok(r.checkin.nextRetryAt > fixed)
    assert.equal(r.patch.error, '风控/需验证（51002）')
    assert.equal(calls, 2)
  } finally {
    Date.now = realNow
    globalThis.fetch = realFetch
  }
})

test('/api/resign: 普通扫码会话 401；管理员对未领满账号可正常触发补签', async () => {
  const env = makeEnv()
  const today = __test.cnDate()
  const acc = account('u1', today)
  acc.checkin.claims = 8
  acc.checkin.adTotal = 8
  acc.checkin.quota = true
  seedAccounts(env, [acc])
  seedSession(env.STATE, 's1', ['u1'])

  const guest = await worker.fetch(makeReq('/api/resign', { method: 'POST', cookie: 's1', body: { userid: 'u1' } }), env)
  assert.equal(guest.status, 401)

  const res = await worker.fetch(makeReq('/api/resign', { method: 'POST', headers: ADMIN_H, body: { userid: 'u1' } }), env)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.full, true)
})

test('/api/resign: 风控冷却期内普通扫码会话直接 401，不打上游', async () => {
  const env = makeEnv()
  const today = __test.cnDate()
  const acc = account('u1', today)
  acc.checkin.risk = true
  acc.checkin.nextRetryAt = Date.now() + 30 * 60000
  seedAccounts(env, [acc])
  seedSession(env.STATE, 's1', ['u1'])

  const realFetch = globalThis.fetch
  let upstreamCalls = 0
  globalThis.fetch = async () => { upstreamCalls++; throw new Error('不应触发上游') }
  try {
    const res = await worker.fetch(makeReq('/api/resign', { method: 'POST', cookie: 's1', body: { userid: 'u1' } }), env)
    assert.equal(res.status, 401)
    assert.equal(upstreamCalls, 0)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('mutateAccounts: 并发写不丢更新（账号锁生效）', async () => {
  const env = makeEnv()
  const today = __test.cnDate()
  seedAccounts(env, [account('u1', today), account('u2', today)])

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

  const after = readAccounts(env)
  assert.equal(after.find((a) => a.userid === 'u1').checkinAt, '01:00')
  assert.equal(after.find((a) => a.userid === 'u2').checkinAt, '02:00')
})

test('timingSafeEqual 改成 async 后 /api/auth 与 /internal/sign 仍正常', async () => {
  const env = makeEnv()
  let res = await worker.fetch(makeReq('/api/auth', {
    method: 'POST', headers: { 'X-Auth': 'local-test-admin-token-0001' },
  }), env)
  assert.equal(res.status, 200)
  assert.equal((await res.json()).role, 'admin')

  res = await worker.fetch(makeReq('/api/auth', { method: 'POST', headers: { 'X-Auth': 'wrong' } }), env)
  assert.equal(res.status, 401)

  // 正确 SYNC_TOKEN 通过鉴权（账号为空所以 404），错误 token 必须 403
  res = await worker.fetch(makeReq('/internal/sign', {
    method: 'POST', headers: { Authorization: 'Bearer local-test-sync-token-0001' }, body: {},
  }), env)
  assert.equal(res.status, 404)
  res = await worker.fetch(makeReq('/internal/sign', {
    method: 'POST', headers: { Authorization: 'Bearer wrong' }, body: {},
  }), env)
  assert.equal(res.status, 403)
})

test('满员时已有账号仍可扫码重新登录，只有新账号会被 total_limit 拦截', async () => {
  const realFetch = globalThis.fetch
  let scanUserid = 'u1'
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('get_userinfo_qrcode')) {
      return new Response(JSON.stringify({
        status: 1,
        data: { status: 4, userid: scanUserid, token: 'tk-' + scanUserid, nickname: 'nick-' + scanUserid },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response(JSON.stringify({ status: 1, data: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const env = makeEnv()
    env.STATE.map.set('guestcfg', JSON.stringify({ dailyLimit: 3, acctLimit: 2, totalLimit: 1, updatedAt: null }))
    seedAccounts(env, [account('u1', __test.cnDate())])
    const guestQr = await worker.fetch(makeReq('/api/qr/status?key=k-anon'))
    assert.equal(guestQr.status, 403, '访客扫码状态接口必须 403')

    scanUserid = 'u1'
    let res = await worker.fetch(makeReq('/api/qr/status?key=k-existing', { headers: ADMIN_H }), env)
    let body = await res.json()
    assert.equal(res.status, 200, '已退出但仍在名单里的账号重新扫码应放行')
    assert.equal(body.ok, true)
    assert.equal(body.userid, 'u1')
    assert.equal(body.inList, true)

    scanUserid = 'u2'
    res = await worker.fetch(makeReq('/api/qr/status?key=k-new', { headers: ADMIN_H }), env)
    body = await res.json()
    assert.equal(res.status, 429)
    assert.equal(body.code, 'total_limit')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('登录页仅保留管理员口令入口（无访客扫码、公开统计与人数上限展示）', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  assert.match(html, /id="adminBox"/)
  assert.match(html, /id="tokenInput"/)
  assert.doesNotMatch(html, /id="scanBtn"/)
  assert.doesNotMatch(html, /id="pubBar"/)
  assert.doesNotMatch(html, /id="gateCap"/)
  assert.doesNotMatch(html, /id="gateLogout"/)
  assert.ok(!html.includes('enterScan'))
})

test('后端已删除跨项目批量导入接口 /internal/import（404）', async () => {
  const env = makeEnv()
  const res = await worker.fetch(makeReq('/internal/import', {
    method: 'POST', headers: { Authorization: 'Bearer local-test-sync-token-0001' }, body: { accounts: [] },
  }), env)
  assert.equal(res.status, 404)
})

test('前端脚本在 stub DOM 下执行：未登录只显示管理员口令框，不显示任何访客数据卡片', async () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  const m = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(m)
  new vm.Script(m[1])

  const elements = new Map()
  const mkEl = () => ({
    style: {}, value: '', textContent: '', innerHTML: '', className: '', hidden: true,
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, scrollIntoView() {}, focus() {},
    append() {}, appendChild() {}, querySelector: () => null, querySelectorAll: () => [],
  })
  const storage = { getItem: () => null, setItem() {}, removeItem() {} }
  const sandbox = {
    console, setTimeout: (fn) => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    Date, Math, JSON, Number, String, Boolean, Array, Object, Promise, RegExp, Error, Set, Map,
    document: {
      getElementById: (id) => { if (!elements.has(id)) elements.set(id, mkEl()); return elements.get(id) },
      querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
      createElement: () => mkEl(), createTextNode: (t) => ({ textContent: t }), body: mkEl(), documentElement: mkEl(),
    },
    sessionStorage: storage, localStorage: storage,
    fetch: async () => ({ status: 200, json: async () => ({ ok: true, role: null, needAuth: true, version: 'test' }) }),
    location: { href: 'https://example.test/', search: '', replace() {}, reload() {} },
    navigator: {}, confirm: () => false, alert() {},
    window: null,
  }
  sandbox.window = sandbox
  vm.runInNewContext(m[1], sandbox)
  await new Promise((r2) => setTimeout(r2, 80))
  assert.equal(elements.get('gate').hidden, false, '未登录必须显示管理员登录卡片')
  assert.equal(elements.get('app').hidden, true, '未登录不能进入账号管理主区')
  assert.equal(elements.get('adminBox').hidden, false, '管理员口令输入框默认直接展开')
})


test('管理员空库时添加账号入口直接可见：管理页顶部、签到看板顶部及空列表均有可点击扫码按钮', async () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  const m = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(m)

  function mkEl(tag = 'div') {
    return {
      tagName: String(tag).toUpperCase(), children: [], listeners: {}, style: {}, value: '', textContent: '', innerHTML: '', className: '', hidden: true,
      classList: { _s: new Set(), add(...c) { c.forEach((x) => this._s.add(x)) }, remove(...c) { c.forEach((x) => this._s.delete(x)) }, toggle(c, f) { if (f === undefined ? !this._s.has(c) : f) this._s.add(c); else this._s.delete(c) }, contains(c) { return this._s.has(c) } },
      dataset: {},
      setAttribute() {}, removeAttribute() {},
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
      removeEventListener() {},
      appendChild(ch) { this.children.push(ch); return ch },
      append(...chs) { chs.forEach((c) => { if (c && typeof c === 'object') this.children.push(c) }) },
      replaceWith() {}, remove() {}, focus() {}, scrollIntoView() {},
      querySelector: () => null, querySelectorAll: () => [],
      closest: () => null, getContext: () => null,
    }
  }
  function findButtons(node) {
    const out = []
    if (!node || typeof node !== 'object') return out
    if (node.tagName === 'BUTTON') out.push(node)
    for (const c of node.children || []) out.push(...findButtons(c))
    return out
  }

  const elements = new Map()
  const storage = { getItem: () => null, setItem() {}, removeItem() {} }
  const sandbox = {
    console, setTimeout: (fn) => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    Date, Math, JSON, Number, String, Boolean, Array, Object, Promise, RegExp, Error, Set, Map,
    document: {
      getElementById: (id) => { if (!elements.has(id)) elements.set(id, mkEl()); return elements.get(id) },
      querySelector: () => null, querySelectorAll: () => [],
      createElement: (tag) => mkEl(tag), createTextNode: (text) => ({ textContent: text, nodeType: 3 }),
      body: mkEl('body'), documentElement: mkEl('html'),
      addEventListener() {}, removeEventListener() {},
    },
    sessionStorage: storage, localStorage: storage,
    fetch: async () => ({ status: 200, ok: true, json: async () => ({ ok: true, role: 'admin', version: 'test', capacity: { totalLimit: 300, totalUsed: 0, totalFull: false } }) }),
    location: { href: 'https://example.test/', search: '', hash: '', replace() {}, reload() {} },
    navigator: { userAgent: 'node-test' }, confirm: () => false, alert() {}, requestAnimationFrame: (fn) => 0, cancelAnimationFrame() {},
    window: null,
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  vm.runInContext(m[1], ctx)
  vm.runInContext("while (typeof tabs !== 'undefined' && tabs.length < 2) { const el = document.createElement('button'); el.querySelector = () => ({ innerHTML: '' }); tabs.push(el) }", ctx)
  vm.runInContext("role = 'admin'; state.accounts = []; applyRoleUI(); renderAdmin();", ctx)

  assert.equal(elements.get('adminPane').hidden, false, '管理员必须显示 adminPane')
  assert.equal(elements.get('dashAdminAddWrap').hidden, false, '签到看板顶部加号容器必须对管理员可见')
  assert.ok(html.includes('id="dashAdminAddWrap"') && html.indexOf('id="dashAdminAddWrap"') < html.indexOf('id="dashKpis"'), '看板顶部加号按钮位于指标卡上方')
  assert.ok((elements.get('dashAdminAddBtn').listeners.click || []).length >= 1, 'dashAdminAddBtn 绑定了点击事件')
  assert.ok((elements.get('adminAddTopBtn').listeners.click || []).length >= 1, 'adminAddTopBtn 绑定了点击事件')
  assert.ok(findButtons(elements.get('adminList')).some((b) => (b.listeners.click || []).length >= 1), '桌面空列表包含可点击添加按钮')
  assert.ok(findButtons(elements.get('adminListM')).some((b) => (b.listeners.click || []).length >= 1), '手机空列表包含可点击添加按钮')
})
