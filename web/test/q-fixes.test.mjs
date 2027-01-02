import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { coinStep, coinDue, emptyCoinState, COIN_SIGN_RETRY_GAP_MS, COIN_SIGN_RISK_RETRY_MS } from '../src/coin.js'
import { normalizeStdCoin, publicStdCoinState, stdCoinDue, fitToWindow, stdCoinWithdrawGuardAt } from '../src/std-coin.js'

const today = '2027-01-02'
const baseNow = Date.UTC(2027, 0, 2, 2, 0, 0) // 北京时间 10:00
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })

function conceptMock({ signonImpl, balanceRef }) {
  const calls = []
  const fetchImpl = async (url) => {
    const u = String(url)
    calls.push(u)
    if (u.includes('/youth/v1/user/info')) {
      return json({ status: 1, data: { account: { balance_coins: balanceRef.value } } })
    }
    if (u.includes('sign_state')) {
      return json({ status: 1, data: { list: [{ today: 1, state: balanceRef.signed ? 1 : 0, code: 'sig-code' }] } })
    }
    if (u.includes('check_risk')) return json({ status: 1, data: {} })
    if (u.includes('/youth/v1/task/signon')) {
      return signonImpl()
    }
    if (u.includes('system/infos')) return json({ status: 1, data: { tasks: [] } })
    // free_vip / welfare / 1105 等后续阶段：给空成功或关闭态即可，不阻塞状态机
    if (u.includes('1105') || u.includes('task/info')) return json({ status: 1, data: { state: { done_count: 35, max_done_count: 35, server_time: 0 } } })
    return json({ status: 1, data: {} })
  }
  return { fetchImpl, calls }
}

test('q版概念币：签到失败原因在 daily 清空点后仍保留（signError + lastError 双保留）', async () => {
  const bal = { value: 1000, signed: false }
  const mock = conceptMock({ balanceRef: bal, signonImpl: () => json({ status: 0, errcode: 40001, error: '签到通道维护中' }) })
  const r1 = await coinStep({ acc: { userid: 'u1', coin: emptyCoinState(today) }, token: 'tk', today, now: baseNow, budget: 20, fetchImpl: mock.fetchImpl })
  assert.equal(r1.coin.sign, 'fail')
  assert.equal(r1.coin.phase, 'daily')
  assert.equal(r1.coin.signTriedCount, 1)
  assert.match(r1.coin.signError, /签到通道维护中/)
  assert.equal(r1.coin.lastError, r1.coin.signError)
  assert.equal(r1.coin.signNextAt, baseNow + COIN_SIGN_RETRY_GAP_MS)

  // 紧接着推进 daily（tasks 为空 -> daily 阶段末尾执行 c.lastError='' 再切 free_vip）：签到原因不能被抹掉
  const r2 = await coinStep({ acc: { userid: 'u1', coin: r1.coin }, token: 'tk', today, now: baseNow + 1000, budget: 20, fetchImpl: mock.fetchImpl })
  assert.equal(r2.coin.phase, 'free_vip')
  assert.equal(r2.coin.signError.includes('签到通道维护中'), true)
  assert.equal(r2.coin.lastError, r2.coin.signError)
})

test('q版概念币：done 后按 signNextAt 到点自动补签，未到期 0 上游请求，补签成功刷新余额与 gained', async () => {
  const bal = { value: 5000, signed: false }
  const mock = conceptMock({ balanceRef: bal, signonImpl: () => {
    bal.signed = true
    bal.value += 120
    return json({ status: 1, data: { coins: 120 } })
  } })
  const doneState = {
    ...emptyCoinState(today),
    phase: 'done',
    done: true,
    before: 1000,
    after: 5000,
    balance: 5000,
    gained: 4000,
    sign: 'fail',
    signTriedCount: 1,
    signError: '签到：旧失败',
    lastError: '签到：旧失败',
    signNextAt: baseNow + 30 * 60 * 1000,
  }
  const acc = { userid: 'u1', coin: doneState }
  assert.equal(coinDue(acc, today, baseNow + 29 * 60 * 1000), false)
  const early = await coinStep({ acc, token: 'tk', today, now: baseNow + 29 * 60 * 1000, budget: 20, fetchImpl: mock.fetchImpl })
  assert.equal(early.calls, 0)
  assert.equal(mock.calls.length, 0)

  const dueMs = doneState.signNextAt
  assert.equal(coinDue(acc, today, dueMs), true)
  const rr = await coinStep({ acc, token: 'tk', today, now: dueMs, budget: 20, fetchImpl: mock.fetchImpl })
  assert.equal(rr.coin.sign, 'ok')
  assert.equal(rr.coin.done, true)
  assert.equal(rr.coin.signError, '')
  assert.equal(rr.coin.lastError, '')
  assert.equal(rr.coin.signNextAt, 0)
  assert.equal(rr.coin.after, 5120)
  assert.equal(rr.coin.gained, 4120)
  assert.equal(rr.coin.risk, false)
})

test('q版概念币：done 后平台已签则标记 already 清错误；自动补签上限 3 次、手动 force 仍可再试', async () => {
  const bal = { value: 2000, signed: true } // 平台端 state=1（如 App 手动已签），无需再发 signon
  const mock = conceptMock({ balanceRef: bal, signonImpl: () => json({ status: 0, errcode: 50003, error: '不应再发签到' }) })
  const doneState = {
    ...emptyCoinState(today),
    phase: 'done', done: true, before: 2000, after: 2000, balance: 2000,
    sign: 'fail', signTriedCount: 3, signError: '签到：旧错', lastError: '签到：旧错', signNextAt: baseNow - 1000,
  }
  assert.equal(coinDue({ coin: doneState }, today, baseNow), false, '已达自动上限 3 次后自动 due 必须关闭')
  const rr = await coinStep({ acc: { userid: 'u1', coin: doneState }, token: 'tk', today, now: baseNow, budget: 20, force: true, fetchImpl: mock.fetchImpl })
  assert.equal(rr.coin.sign, 'already')
  assert.equal(rr.coin.signError, '')
  assert.equal(rr.coin.lastError, '')
  assert.equal(mock.calls.some((u) => u.includes('/signon')), false, '平台已签时不应重复提交 signon')
})

test('q版概念币：done 状态连续补签失败到第 3 次后自动 due 关闭，手动 force 可破例再试', async () => {
  const bal = { value: 1000, signed: false }
  const mock = conceptMock({ balanceRef: bal, signonImpl: () => json({ status: 0, errcode: 40001, error: '仍然失败' }) })
  let c = {
    ...emptyCoinState(today),
    phase: 'done', done: true, before: 1000, after: 1000,
    sign: 'fail', signTriedCount: 2, signError: '签到：第1次', signNextAt: baseNow - 1000,
  }
  const r3 = await coinStep({ acc: { userid: 'u1', coin: c }, token: 'tk', today, now: baseNow, budget: 20, fetchImpl: mock.fetchImpl })
  c = r3.coin
  assert.equal(c.signTriedCount, 3)
  assert.match(c.lastError, /仍然失败/)
  assert.equal(coinDue({ coin: c }, today, baseNow + 3600 * 1000), false)
  const beforeManual = c.signTriedCount
  const manual = await coinStep({ acc: { userid: 'u1', coin: c }, token: 'tk', today, now: baseNow + 60 * 1000, budget: 20, force: true, fetchImpl: mock.fetchImpl })
  assert.equal(manual.coin.signTriedCount, beforeManual + 1, '手动 force 允许在自动次数用完后额外补签一次')
})

test('q版概念币：签到返回风控信号时补签间隔为 2 小时且不误置主链 retryAt', async () => {
  const bal = { value: 1000, signed: false }
  const mock = conceptMock({ balanceRef: bal, signonImpl: () => json({ status: 0, errcode: 51002, error: '需要安全验证' }) })
  const doneState = {
    ...emptyCoinState(today), phase: 'done', done: true, before: 1000, after: 1000,
    sign: 'fail', signTriedCount: 1, signError: '签到：风控', signNextAt: baseNow - 1000,
  }
  const r = await coinStep({ acc: { userid: 'u1', coin: doneState }, token: 'tk', today, now: baseNow, budget: 20, fetchImpl: mock.fetchImpl })
  assert.equal(r.coin.signNextAt, baseNow + COIN_SIGN_RISK_RETRY_MS)
  assert.equal(r.coin.retryAt, 0, '补签风控不应把 retryAt 设为 2h 阻塞其它阶段')
  assert.equal(r.coin.risk, true)
})

test('q版普通版：8/12/16/20 提现窗口 [T-3m, T+3m) 严格避让，T-4m 与 T+3m 边界正常放行', () => {
  for (const h of [8, 12, 16, 20]) {
    const T = Date.UTC(2027, 0, 2, h - 8, 0, 0)
    for (const offsetMin of [-3, -2, -1, 0, 1, 2]) {
      const ms = T + offsetMin * 60000
      assert.equal(stdCoinWithdrawGuardAt(ms).guarded, true, `h=${h} offset=${offsetMin} 应处于避让期`)
      assert.equal(stdCoinDue({ stdCoin: { date: '2027-01-02', phase: 'running', nextCheckAt: ms - 1000, lastRunAt: ms - 600000 } }, ms, 5), false, `避让期不得触发`)
    }
    assert.equal(stdCoinWithdrawGuardAt(T - 4 * 60000).guarded, false, 'T-4m 不在避让期')
    assert.equal(stdCoinWithdrawGuardAt(T + 3 * 60000).guarded, false, 'T+3m 已恢复')
    assert.equal(stdCoinDue({ stdCoin: { date: '2027-01-02', phase: 'running', nextCheckAt: T + 3 * 60000 - 1000, lastRunAt: T - 600000 } }, T + 3 * 60000, 5), true)
  }
})

test('q版普通版：fitToWindow 把 19:58/20:00/20:02 的唤醒顺延至 20:03，普通时段 20:05 不变', () => {
  const T = Date.UTC(2027, 0, 2, 12, 0, 0) // 北京 20:00
  for (const m of [-2, 0, 2]) {
    const target = T + m * 60000
    assert.equal(fitToWindow(target, 5, target - 15 * 60000), T + 3 * 60000)
  }
  const t2005 = T + 5 * 60000
  assert.equal(fitToWindow(t2005, 5, t2005 - 15 * 60000), t2005)
})

test('q版普通版：earnPreUpgrade 单独标记升级前未拆分基线，且不破坏五项之和恒等式与跨天清零', () => {
  const legacy = { date: today, earnedToday: 14389, earnStats: { sign: 0, chest: 0, meal: 0, task: 0, other: 14389 } }
  const m1 = normalizeStdCoin(legacy, today, 5)
  assert.equal(m1.earnPreUpgrade, 14389)
  // 模拟新产生一笔任务收益 +200（由 earnDelta 写入 task）：other 与 earnPreUpgrade 都不变
  const m2 = normalizeStdCoin({ ...m1, earnedToday: 14589, earnStats: { ...m1.earnStats, task: 200 } }, today, 5)
  assert.equal(m2.earnPreUpgrade, 14389)
  assert.equal(m2.earnStats.other, 14389)
  const pub = publicStdCoinState(m2, true)
  assert.equal(pub.earnPreUpgrade, 14389)
  assert.equal(pub.earnStats.task, 200)
  assert.equal(pub.earnStats.sign + pub.earnStats.chest + pub.earnStats.meal + pub.earnStats.task + pub.earnStats.other, pub.earnedToday)
  assert.equal(normalizeStdCoin(m2, '2027-01-03', 5).earnPreUpgrade, 0)
})

test('q版前后端一致性：手动刷币入口有窗口保护、UI 有补签重试与升级前未拆分标签', () => {
  const idx = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')
  assert.ok(idx.includes("const APP_VERSION = '2027-01-02-q'"))
  const tickPos = idx.indexOf('async function runStdCoinTick')
  const tickHead = idx.slice(tickPos, tickPos + 700)
  assert.ok(tickHead.includes("source === 'manual'") && tickHead.includes('stdCoinWithdrawGuardAt'), '手动刷币入口必须在窗口保护期拦截')
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  assert.ok(html.includes('升级前未拆分'))
  assert.ok(html.includes('function coinSignRetryHint(c)'))
  assert.ok(html.includes("'补签重试'"))
  // 内联脚本语法校验
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim())
  for (const code of scripts) new Function(code)
})
