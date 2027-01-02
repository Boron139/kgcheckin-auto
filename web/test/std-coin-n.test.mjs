import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  normalizeStdCoin,
  publicStdCoinState,
  runStdCoinStep,
  computeNextRunAt,
  stdCoinDue,
  isRiskControlSignal,
  STD_COIN_ROUND_LOG_MAX,
  STD_COIN_PUBLIC_ROUNDS,
} from '../src/std-coin.js'

const NOW = Date.UTC(2027, 0, 2, 4, 0, 0) // 北京时间 12:00，允许窗口内
const TODAY = '2027-01-02'

function jsonRes(obj) {
  return new Response(JSON.stringify(obj), { status: 200 })
}

// 构造可控平台 mock：plat 控制任务 done/max，submitBehavior(tid, callsSoFar) 返回 submit 响应
function makeMock(plat, submitBehavior, extra = {}) {
  const calls = []
  const p = JSON.parse(JSON.stringify(plat))
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), path: new URL(String(url)).pathname, time: extra.nowRef ? extra.nowRef.t : NOW })
    const u = new URL(String(url))
    const path = u.pathname
    if (path.endsWith('/user/info')) {
      return jsonRes({ status: 1, errcode: 0, data: { account: { balance_coins: 50000 } } })
    }
    if (path.endsWith('/task/sign_state')) {
      return jsonRes({ status: 1, errcode: 0, data: { list: [{ today: 1, state: extra.signed ? 1 : 0, award_coins: 120 }] } })
    }
    if (path.endsWith('/system/infos')) {
      const tasks = Object.entries(p).map(([k, v]) => ({
        profile: { taskid: Number(k), name: 'T' + k },
        state: { taskid: Number(k), done_count: v.done, max_done_count: v.max, state: v.done >= v.max ? 1 : 0, is_show: true },
      }))
      return jsonRes({ status: 1, errcode: 0, data: { tasks } })
    }
    if (path.endsWith('/task/signon')) {
      return jsonRes({ status: 1, errcode: 0, data: { awards: { coins: 120 } } })
    }
    if (path.endsWith('/task/info')) {
      const tid = Number(u.searchParams.get('taskid'))
      if (tid === 1105) return jsonRes({ status: 1, errcode: 0, data: { state: { done_count: p[1105].done, max_done_count: p[1105].max, next_award_time: 0 } } })
      if (tid === 1108) return jsonRes({ status: 1, errcode: 0, data: { state: { meals: extra.meals || [{ id: 11, name: '晚餐', state: 0 }] } } })
      return jsonRes({ status: 1, errcode: 0, data: { state: {} } })
    }
    if (path.endsWith('/lottery/info')) return jsonRes({ status: 1, errcode: 0, data: { state: { done_count: 0, max_done_count: 10 } } })
    if (path.endsWith('/lottery/exchange')) return jsonRes({ status: 1, errcode: 0, data: {} })
    if (path.endsWith('/task/submit')) {
      const body = JSON.parse(String(init.body || '{}'))
      const tid = Number(body.taskid)
      const custom = submitBehavior && submitBehavior(tid, p, extra)
      if (custom) return jsonRes(custom)
      p[tid] = p[tid] || { done: 0, max: 50 }
      p[tid].done += 1
      return jsonRes({ status: 1, errcode: 0, data: { awards: { coins: 50 }, state: { done_count: p[tid].done, max_done_count: p[tid].max, next_award_time: 0 } } })
    }
    return jsonRes({ status: 1, errcode: 0, data: {} })
  }
  return { fetchImpl: fn, calls }
}

test('n版 收益构成汇总：分类精确累加且五项之和恒等于 earnedToday，跨天与旧数据迁移安全', async () => {
  const { fetchImpl } = makeMock({ 1105: { done: 49, max: 50 }, 45: { done: 20, max: 21 } }, (tid, p) => {
    if (tid === 1105) return { status: 1, errcode: 0, data: { awards: { coins: 88 }, state: { done_count: 50, max_done_count: 50, next_award_time: 0 } } }
    return null
  })
  const r = await runStdCoinStep({
    prev: { date: TODAY, signonTried: false, meals: { ids: [1, 2], nextAt: Date.now() + 3600e3 }, taskRetryAt: {} },
    token: 't', userid: 'u1', today: TODAY, now: NOW, maxCalls: 30, fetchImpl, sleepImpl: async () => {}, startMin: 5,
  })
  const es = r.state.earnStats
  assert.ok(es, '必须返回 earnStats')
  const sum = es.sign + es.chest + es.meal + es.task + es.other
  assert.equal(sum, r.state.earnedToday, '收益构成五项之和必须恒等于 earnedToday')
  assert.equal(es.sign, 120)
  assert.ok(es.chest > 0, '宝箱入账应归入 chest')

  // 旧版本无 earnStats 数据迁移：earnedToday 归入 other 兜底，后续新增入账不丢失且总额不变
  const migrated = normalizeStdCoin({ date: TODAY, earnedToday: 14389, signon: 150, chest: { count: 50, max: 50 } }, TODAY, 5)
  assert.equal(migrated.earnStats.other, 14389)
  assert.equal(migrated.earnStats.sign + migrated.earnStats.chest + migrated.earnStats.meal + migrated.earnStats.task + migrated.earnStats.other, 14389)
  const pub = publicStdCoinState({ ...migrated, earnStats: { sign: 120, chest: 200, meal: 100, task: 300 } }, true)
  assert.equal(pub.earnStats.other, 14389 - 720, 'publicStdCoinState 必须下发对账后的 earnStats')

  // 跨天清空
  const nextDay = normalizeStdCoin({ ...r.state, riskCode: 51002, riskStrikes: 2, riskPauseUntil: NOW + 600e3 }, '2027-01-03', 5)
  assert.equal(nextDay.earnedToday, 0)
  assert.equal(nextDay.earnStats.other, 0)
  assert.equal(nextDay.riskStrikes, 0)
  assert.equal(nextDay.riskCode, 0)
})

test('n版 日志扩容：roundLog 保留100条，public 投影下发最近30条倒序', () => {
  const log = Array.from({ length: 130 }, (_, i) => ({ seq: i + 1, at: NOW + i, label: 'L' + (i + 1), delta: 1 }))
  const st = normalizeStdCoin({ date: TODAY, roundLog: log }, TODAY, 5)
  assert.equal(st.roundLog.length, STD_COIN_ROUND_LOG_MAX)
  assert.equal(st.roundLog[0].label, 'L31')
  const pub = publicStdCoinState({ date: TODAY, roundLog: log }, true)
  assert.equal(STD_COIN_PUBLIC_ROUNDS, 30)
  assert.equal(pub.rounds.length, 30)
  assert.equal(pub.rounds[0].label, 'L130', '接口下发必须是最近记录且最新在前')
})

test('n版 51002 风控分级退避：15→30→60分钟封顶、保护期不自动唤醒、停止本批后续写提交、拿币后清零', async () => {
  const plat = { 1105: { done: 50, max: 50 }, 45: { done: 0, max: 50 }, 1139: { done: 0, max: 3 } }
  const nowRef = { t: NOW }
  let riskMode = true
  const { fetchImpl, calls } = makeMock(plat, (tid) => {
    if (!riskMode) return null
    return { status: 0, errcode: 51002, error: '安全验证' }
  }, { nowRef, signed: true, meals: [{ id: 11, name: '晚餐', state: 0 }] })

  const runAt = async (t, prev, source = 'auto') => {
    nowRef.t = t
    calls.length = 0
    const r = await runStdCoinStep({ prev, token: 't', userid: 'u1', today: TODAY, now: t, maxCalls: 30, fetchImpl, sleepImpl: async () => {}, startMin: 5, source })
    return { r, submits: calls.filter((c) => c.path.endsWith('/task/submit')).length }
  }

  // 第 1 级：15 分钟；且本批只发出 1 个写请求，撞风控立即停写
  const basePrev = { date: TODAY, signonTried: true, meals: { ids: [1, 2, 3, 4], exhausted: true }, taskRetryAt: {} }
  const { r: r1, submits: s1 } = await runAt(NOW, basePrev)
  assert.equal(r1.state.riskStrikes, 1)
  assert.equal(r1.state.riskCode, 51002)
  assert.ok(r1.state.riskPauseUntil >= NOW + 15 * 60 * 1000 && r1.state.riskPauseUntil < NOW + 16 * 60 * 1000, `第1级退避应约15分钟，实际 ${r1.state.riskPauseUntil - NOW}`)
  assert.ok(r1.state.nextCheckAt >= r1.state.riskPauseUntil, 'nextCheckAt 不得早于风控冷静期结束')
  assert.ok(r1.state.lastMsg.includes('疑似风控保护中') && r1.state.lastMsg.includes('再试'), `lastMsg 应明确提示风控再试，实际: ${r1.state.lastMsg}`)
  assert.equal(s1, 1, '本批首个写请求撞 51002 后必须立刻停止后续所有写提交')

  // 冷静期内 Cron 内存门控不唤醒；手动执行则允许验证
  assert.equal(stdCoinDue({ stdCoin: r1.state }, r1.state.riskPauseUntil - 1000, 5), false)
  assert.equal(stdCoinDue({ stdCoin: r1.state }, r1.state.riskPauseUntil + 1000, 5), true)
  const { r: rManualStillRisk } = await runAt(NOW + 5 * 60 * 1000, r1.state, 'manual')
  assert.ok(rManualStillRisk.state.riskStrikes >= 2, '手动验证若仍返回 51002 应继续累加风控级别')

  // 逐级到第 2、3、4 级验证 30/60/60 分钟阶梯（用自动批次，nextCheckAt 同步收敛）
  const runAutoAt = async (t, prev) => runAt(t, prev, 'auto')
  const t2 = rManualStillRisk.state.riskPauseUntil + 2000
  const { r: rA2 } = await runAutoAt(t2, rManualStillRisk.state)
  const expectedBackoff = (st, prevUntil) => st.riskPauseUntil - Math.max(prevUntil, t2)
  assert.equal(rA2.state.riskStrikes, rManualStillRisk.state.riskStrikes + 1)

  // 直接用干净状态逐级精确测 15/30/60/60 阶梯
  let prevClean = basePrev
  const expectMinutes = [15, 30, 60, 60]
  for (let i = 0; i < expectMinutes.length; i++) {
    const startT = NOW + i * 3600 * 1000
    const { r } = await runAt(startT, { ...prevClean, riskPauseUntil: 0, riskStrikes: i > 0 ? i : 0 }, 'auto')
    // 第 i+1 次未拿到币，riskStrikes 递增为 i+1（首项 prev riskStrikes=0）
    const expectedStrike = i + 1
    assert.equal(r.state.riskStrikes, expectedStrike)
    const diffMin = Math.round((r.state.riskPauseUntil - startT) / 60000)
    assert.equal(diffMin, expectMinutes[i], `第 ${expectedStrike} 级退避应为 ${expectMinutes[i]} 分钟，实际 ${diffMin}`)
    prevClean = r.state
  }

  // 拿到真实金币立即清零恢复
  riskMode = false
  const tRecover = NOW + 10 * 3600 * 1000
  const { r: rRec } = await runAt(tRecover, prevClean, 'auto')
  assert.equal(rRec.state.riskStrikes, 0)
  assert.equal(rRec.state.riskPauseUntil, 0)
  assert.equal(rRec.state.riskCode, 0)
  assert.ok(rRec.state.earnedToday > 0)

  // computeNextRunAt 不会把唤醒排在 riskPauseUntil 之前
  const sched = computeNextRunAt({ chest: { count: 0, max: 50 }, meals: { ids: [] }, taskRetryAt: {}, riskPauseUntil: NOW + 30 * 60e3, signonTried: true }, 5, NOW, { 45: { done: 0, max: 10 } }, { platLoaded: true })
  assert.ok(sched.nextCheckAt >= NOW + 30 * 60e3)
})

test('n版 风控不误伤：50053 签名校验过期与 50048 参数错误不触发风控冷静期，也不停止同批其它任务', async () => {
  assert.equal(isRiskControlSignal(50053, '任务签名校验过期'), false)
  assert.equal(isRiskControlSignal(50048, '外部任务参数错误'), false)
  assert.equal(isRiskControlSignal(51002, ''), true)
  assert.equal(isRiskControlSignal(0, '请完成滑块验证'), true)

  const plat = { 1105: { done: 50, max: 50 }, 45: { done: 0, max: 50 }, 1139: { done: 0, max: 1 } }
  const { fetchImpl } = makeMock(plat, (tid) => {
    if (tid === 45) return { status: 0, errcode: 50053, error: '任务签名校验过期' }
    if (tid === 1139) return { status: 1, errcode: 0, data: { awards: { coins: 66 }, state: { done_count: 1, max_done_count: 1 } } }
    return null
  }, { signed: true })
  const r = await runStdCoinStep({
    prev: { date: TODAY, signonTried: true, meals: { ids: [1, 2, 3, 4], exhausted: true }, taskRetryAt: {} },
    token: 't', userid: 'u1', today: TODAY, now: NOW, maxCalls: 30, fetchImpl, sleepImpl: async () => {}, startMin: 5,
  })
  assert.equal(r.state.riskStrikes, 0)
  assert.equal(r.state.riskCode, 0)
  assert.equal(r.state.riskPauseUntil, 0)
  const retry45 = Number(r.state.taskRetryAt[45])
  assert.ok(retry45 >= NOW + 15 * 60 * 1000 && retry45 < NOW + 20 * 60 * 1000, `普通任务错误仍保持15分钟单任务软退避，实际 ${retry45 - NOW}`)
  assert.ok(Number(r.state.taskCounts[1139]) === 1, '其它正常任务在同批内不受影响继续完成')
})

test('n版 前端：管理页含 51002 风控警示条、收益构成与日志展开按钮，DOM 结构闭合正确', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  const iProg = html.indexOf('id="stdCoinProgress"')
  const iAlert = html.indexOf('id="stdCoinRiskAlert"')
  const iLog = html.indexOf('id="stdCoinLog"')
  const iMore = html.indexOf('id="stdCoinLogMore"')
  assert.ok(iProg > 0 && iAlert > iProg && iLog > iAlert && iMore > iLog, '警示条与日志按钮必须位于正确 DOM 顺序')
  assert.ok(html.includes("rCode === 51002"), '前端必须对 51002 给出专属提示文案')
  assert.ok(html.includes('触发平台安全验证（51002）'), '警示条文案必须明确包含 51002')
  assert.ok(html.includes("stdCoinLogMore').addEventListener('click'"), '日志展开按钮必须绑定点击事件')
  assert.ok(html.includes("prog.textContent = parts.join(' · ')") && html.includes('构成：'), '卡片必须渲染收益构成汇总行')

  // 新增元素后 #acctSheet 到 #annModal 之间 div 开闭依然归零
  const iStart = html.indexOf('id="acctSheet"')
  const iAnn = html.indexOf('id="annModal"')
  const seg = html.slice(html.lastIndexOf('<div', iStart), iAnn)
  let depth = 0
  for (const m of seg.matchAll(/<(\/?)div\b[^>]*>/g)) depth += m[1] ? -1 : 1
  assert.equal(depth, 0)
})


test('o版/p版 反编译新任务：1129 阶梯 extra.ticket 精确、提交体无 source/clienttime_ms、1117 先订阅、2238 阶梯金币入账且全程零金币兑换', async () => {
  const { createHash } = await import('node:crypto')
  const md5 = (s) => createHash('md5').update(s).digest('hex')
  const { TICKET_SALT, LISTEN_EXTRA_SALT, STD_COIN_NEW_TASK_IDS } = await import('../src/std-coin.js')
  assert.equal(STD_COIN_NEW_TASK_IDS.includes(2238), true, '2238 实测每次净得 +1000 金币，纳入白名单')

  const awards = [180, 120, 180, 120, 120, 120, 120, 180, 180]
  const durs = [60, 300, 600, 1200, 2400, 3600, 4800, 6000, 7200]
  const plat = {
    1129: { done: 0, max: 9 },
    6: { done: 0, max: 1, award_coins: 100 },
    21: { done: 0, max: 1, award_coins: 50 },
    1117: { done: 0, max: 1, award_coins: 100 },
    1172: { done: 0, max: 1, award_coins: 100 },
    2238: { done: 0, max: 5, award_coins: 0 },
  }
  const submits = []
  const allPaths = []
  let subscribeCalls = 0
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url))
    const path = u.pathname
    allPaths.push(path)
    const ok = (obj) => new Response(JSON.stringify(obj), { status: 200 })
    if (path.endsWith('/user/info')) return ok({ status: 1, errcode: 0, data: { account: { balance_coins: 99999 } } })
    if (path.endsWith('/user/subscribe')) {
      subscribeCalls += 1
      assert.deepEqual(JSON.parse(String(init.body)), { type: 0, status: 1 })
      return ok({ status: 1, errcode: 0 })
    }
    if (path.endsWith('/system/infos')) {
      return ok({
        status: 1, errcode: 0,
        data: {
          tasks: Object.entries(plat).map(([k, v]) => ({
            profile: { taskid: Number(k), name: 'T' + k, award_coins: v.award_coins || 0, per_award_str: v.per_award_str || '', per_duration_str: v.per_duration_str || '' },
            state: { taskid: Number(k), done_count: v.done, max_done_count: v.max, state: v.done >= v.max ? 1 : 0 },
          })),
        },
      })
    }
    if (path.endsWith('/task/submit')) {
      const body = JSON.parse(String(init.body))
      const tid = Number(body.taskid)
      assert.equal('source' in body, false, 'body 绝不能携带 source（触发 50054）')
      assert.equal('clienttime_ms' in body, false, 'body 绝不能携带 clienttime_ms（触发 50054）')
      const qct = Number(u.searchParams.get('clienttime'))
      assert.equal(body.ticket, md5(`u1${tid}${qct}${TICKET_SALT}`), '外层 ticket 必须与 query 秒级 clienttime 同源')
      submits.push({ tid, body })
      const p = plat[tid]
      p.done += 1
      let coins = Number(body.show_coins) || 50
      if (tid === 2238) coins = 1000 // 2238 服务端固定每档发 1000，与 show_coins 无关
      if (tid === 1129) {
        assert.deepEqual(body.extra.done_count, 1)
        const idx = submits.filter((s) => s.tid === 1129).length - 1
        assert.equal(body.extra.seconds, durs[idx], '1129 每档 seconds 必须取当前档位 per_duration_str')
        assert.equal(body.extra.ticket, md5(`u11129${body.extra.seconds}1${body.extra.ts}${LISTEN_EXTRA_SALT}`))
        coins = awards[idx]
      }
      return ok({ status: 1, errcode: 0, data: { awards: { coins }, state: { done_count: p.done, max_done_count: p.max } } })
    }
    return ok({ status: 1, errcode: 0, data: {} })
  }
  // 预置 1129 阶梯字段到 profile
  plat[1129].per_award_str = awards.join(';')
  plat[1129].per_duration_str = durs.join(';')
  const prev = {
    date: TODAY, signonTried: true,
    chest: { count: 50, max: 50, exhausted: true },
    meals: { ids: [1, 2, 3, 4], exhausted: true },
  }
  const r = await runStdCoinStep({
    prev, token: 't', userid: 'u1', today: TODAY, now: NOW, maxCalls: 45,
    fetchImpl, sleepImpl: async () => {}, startMin: 5,
  })
  const ids = submits.map((s) => s.tid)
  assert.equal(ids.filter((x) => x === 1129).length, 9, '1129 应连领 9 档')
  for (const id of [6, 21, 1117, 1172]) assert.equal(ids.filter((x) => x === id).length, 1, `新任务 ${id} 应提交一次`)
  assert.equal(ids.filter((x) => x === 2238).length, 5, '2238 应领满平台每日 5 次阶梯奖励')
  assert.equal(allPaths.some((p) => /excharge|withdraw|redeem/i.test(p)), false, '绝不请求金币兑换或提现接口')
  assert.equal(subscribeCalls, 1, '1117 提交前应恰好开启一次奖励提醒订阅')
  const expectedCoins = awards.reduce((a, b) => a + b, 0) + 100 + 50 + 100 + 100 + 5 * 1000
  assert.equal(r.state.earnStats.task, expectedCoins)
  assert.equal(r.state.earnedToday, expectedCoins)
  assert.equal(r.state.earnStats.sign + r.state.earnStats.chest + r.state.earnStats.meal + r.state.earnStats.task + r.state.earnStats.other, r.state.earnedToday)
  for (const id of [1129, 6, 21, 1117, 1172, 2238]) assert.equal(plat[id].done, plat[id].max)
})
