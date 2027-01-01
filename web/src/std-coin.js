// 酷狗音乐（普通版 / 标准版 APP）「纯刷金币」模块
//
// 功能边界：
//   - 只做普通版赚金币：每日金币签到、宝箱 1105、吃饭补贴 1108、日常金币任务；
//   - 不做现金提现（无任何 /withdraw 接口、无微信 openid 绑定）；
//   - 不做会员/礼品兑换（不跑 2238，不花金币兑换任何商品，只攒金币）；
//   - 状态独立存于账号记录 acc.stdCoin，开关 acc.stdCoinEnabled 默认 false，由管理员按账号开启；
//   - 与概念版金币（src/coin.js，网关前缀 /yutc）完全隔离，本模块只走 /mstc/musicsymbol/v1。
//
// 参数与签名（普通版实测口径）：
//   - appid=1005 / clientver=20909 / srcappid=2919 / framework=hp / appver=1069
//   - WEB_PATHS 用 web 盐 + 毫秒 clienttime + srcappid/framework/appver/target_ver；
//     其余写接口用 android 盐 + 秒级 clienttime + from=client；
//   - /task/submit 带完整 body + ticket = md5(userid + taskid + 秒级时间 + TICKET_SALT)。

import { md5 } from './md5.js'

const BASE = 'https://gateway.kugou.com'
const PREFIX = '/mstc/musicsymbol/v1'
const APPID = '1005'
const CLIENTVER = '20909'
const SRCAPPID = '2919'

export const STD_COIN_CHEST_TASKID = 1105
export const STD_COIN_MEAL_TASKID = 1108
export const TICKET_SALT = 't6us8yan^mEtWj7P'

const WEB_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt'
const ANDROID_SALT = 'OIlwieks28dk2k092lksi2UIkp'

const UA_WEB = 'Android16-AndroidPhone-20909-130-0-HippyWebFragment#661004247/958959317/528178838/350369493/939954335-mobileCallProtocol-wifi'
const UA_POST = 'Android16-AndroidPhone-20909-130-0-HippyWebFragment#661004247/958959317/528178838/350369493/939954335-MusicalNoteProtocol-wifi'

const WEB_PATHS = new Set(['/task/info', '/user/info'])
const POST_UA_PATHS = new Set(['/task/submit', '/task/signon', '/lottery/exchange'])

const USER_LABEL = {
  val1: 0, val2: 1, val3: 0, val4: 0, val5: 0, val6: 131072, val7: 0, val8: 0,
  val9: 0, val10: 0, val11: 0, val12: 0, val13: 0, val14: 0, val15: 0, val16: 0,
  val17: 0, val18: 0, val19: 0, val20: 0, val21: 1795103972, val22: 0, val23: 1024,
  val24: 0, val25: 524482, val26: 1073741824, val27: 0, val28: 16, val29: 0,
  val30: 328, val31: 917504, val32: 128, val33: 44056576, val34: 19136524,
  val35: 8704, val36: 553648128, val37: 2232352, val38: 1024, val39: 196608,
  val40: 130, val41: 0, val42: 0, val43: 37748736, val44: 0, val45: 805441536,
  val46: 1024, val47: 0, val48: 536870912, val49: 393216,
}

export const STD_COIN_TASK_NAMES = {
  6: '分享歌曲', 9: '看视频领奖励', 21: '浏览歌单', 23: '浏览歌曲', 28: '浏览任务',
  29: '浏览任务', 31: '浏览任务', 35: '浏览任务', 36: '浏览任务', 37: '浏览任务',
  45: '应用推广奖励', 1105: '宝箱领金币', 1107: '抽奖活动', 1108: '吃饭补贴',
  1109: '新人专属任务', 1139: '金币中心奖励', 1160: '天天看广告', 1175: '会员每日大额金币',
  1192: '浏览任务', 1198: '浏览任务', 2176: '浏览任务', 2192: '浏览任务', 2193: '浏览任务',
}

// 普通版日常赚金币任务表（上限为该任务每天最多尝试提交次数）
const EARN_TASKS = [
  { id: 9, max: 24 },
  { id: 1109, max: 5 },
  { id: 45, max: 10 },
  { id: 1107, max: 5, lottery: true }, // lottery 前置：用广告次数抽一次奖（奖品为金币），再提交 1107 入账
  { id: 1139, max: 2 },
  { id: 1175, max: 1 },
  { id: 1160, max: 1 },
  { id: 6, max: 1 }, { id: 21, max: 1 }, { id: 23, max: 1 }, { id: 28, max: 1 },
  { id: 29, max: 1 }, { id: 31, max: 1 }, { id: 35, max: 1 }, { id: 36, max: 1 },
  { id: 37, max: 1 }, { id: 1192, max: 1 }, { id: 1198, max: 1 }, { id: 2176, max: 1 },
  { id: 2192, max: 1 }, { id: 2193, max: 1 },
]

const TERMINAL_CODES = new Set([50003, 50028, 50048, 50053, 50054, 11005])
const CHEST_DAILY_MAX = 50
const MEAL_MAX = 4

function isStdTempBusy(errcode, errorText) {
  const n = Number(errcode)
  if (n === 10002 || n === -1) return true
  const s = String(errorText || '')
  return /系统繁忙|稍后重试|操作过快|操作太频繁|请求频繁|频率太快|timeout|超时|网络异常/i.test(s) && !/安全验证|滑块|验证码|51002/.test(s)
}

function errCode(body) {
  const n = Number((body && (body.errcode != null ? body.errcode : body.error_code)) || 0)
  return Number.isFinite(n) ? n : 0
}
function errText(body) {
  return String((body && (body.error || body.errstr || body.msg)) || '').trim()
}
function okBody(body) {
  return Boolean(body && body.status === 1 && !errCode(body))
}
function hexToDec(hex) {
  try { return BigInt(`0x${hex}`).toString(10) } catch { return String(hex || '0') }
}
function awardTimeMs(v, nowMs) {
  const n = Number(v) || 0
  if (!n) return 0
  if (n > 1e12) return n
  if (n > 1e9) return n * 1000
  return nowMs + n * 1000
}

export function stdCoinDevice(userid, token) {
  const uid = String(userid || '')
  return {
    dfid: '-',
    mid: uid ? hexToDec(md5(uid)) : hexToDec(md5(String(token || ''))),
    uuid: uid || '-',
  }
}

export function normalizeStdCoin(prev, today) {
  const raw = prev && typeof prev === 'object' ? prev : {}
  const sameDay = !raw.date || raw.date === today
  const c = raw.chest && typeof raw.chest === 'object' ? raw.chest : {}
  const m = raw.meals && typeof raw.meals === 'object' ? raw.meals : {}
  return {
    date: today,
    balance: sameDay && raw.balance != null ? Number(raw.balance) : null,
    earnedToday: sameDay ? Math.max(0, Number(raw.earnedToday) || 0) : 0,
    signon: sameDay ? Math.max(0, Number(raw.signon) || 0) : 0,
    signonTried: sameDay ? Boolean(raw.signonTried) : false,
    signonNextAt: sameDay ? Number(raw.signonNextAt) || 0 : 0,
    taskCounts: sameDay && raw.taskCounts && typeof raw.taskCounts === 'object' ? { ...raw.taskCounts } : {},
    taskDead: sameDay && raw.taskDead && typeof raw.taskDead === 'object' ? { ...raw.taskDead } : {},
    taskFails: sameDay && raw.taskFails && typeof raw.taskFails === 'object' ? { ...raw.taskFails } : {},
    earnPauseUntil: sameDay ? Number(raw.earnPauseUntil) || 0 : 0,
    chest: {
      count: sameDay ? Number(c.count) || 0 : 0,
      nextAt: sameDay ? Number(c.nextAt) || 0 : 0,
      due: sameDay ? Boolean(c.due) : false,
      exhausted: sameDay ? Boolean(c.exhausted) : false,
    },
    meals: {
      ids: sameDay && Array.isArray(m.ids) ? m.ids.map(Number) : [],
      nextAt: sameDay ? Number(m.nextAt) || 0 : 0,
      exhausted: sameDay ? Boolean(m.exhausted) : false,
    },
    roundLog: sameDay && Array.isArray(raw.roundLog) ? raw.roundLog.slice(-30) : [],
    lastRunAt: Number(raw.lastRunAt) || 0,
    lastMsg: String(raw.lastMsg || ''),
    loginExpired: Boolean(raw.loginExpired),
  }
}

export function stdCoinEnabledFor(env, acc) {
  const list = String((env && env.STD_COIN_USERIDS) || '').split(',').map((s) => s.trim()).filter(Boolean)
  if (acc && list.includes(String(acc.userid))) return true
  return Boolean(acc && acc.stdCoinEnabled === true)
}

export function publicStdCoinState(s, enabled = false) {
  const todayCn = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  const st = normalizeStdCoin(s || {}, (s && s.date) || todayCn)
  const doneTasks = Object.values(st.taskCounts).filter((n) => Number(n) > 0).length
  return {
    enabled: Boolean(enabled),
    date: st.date,
    balance: st.balance,
    earnedToday: st.earnedToday,
    signon: st.signon,
    signonTried: st.signonTried,
    chestCount: st.chest.count,
    chestNextAt: st.chest.nextAt,
    chestExhausted: st.chest.exhausted,
    mealCount: st.meals.ids.length,
    mealMax: MEAL_MAX,
    doneTaskKinds: doneTasks,
    earnPauseUntil: st.earnPauseUntil,
    lastRunAt: st.lastRunAt,
    lastMsg: st.lastMsg,
    loginExpired: st.loginExpired,
    rounds: st.roundLog.slice(-8).reverse(),
  }
}

/** 定时调度是否到点：开启开关、未处于风控暂停期，且距上次推进满 10 分钟（宝箱到点时最多提前到 5 分钟间隔） */
export function stdCoinDue(acc, nowMs = Date.now()) {
  const s = acc && acc.stdCoin
  const last = Number(s && s.lastRunAt) || 0
  const pauseUntil = Number(s && s.earnPauseUntil) || 0
  if (pauseUntil > nowMs) return false
  const chestReady = s && s.chest && s.chest.due && !s.chest.exhausted && Number(s.chest.nextAt) <= nowMs
  const gap = chestReady ? 5 * 60 * 1000 : 10 * 60 * 1000
  return nowMs - last >= gap
}

function pushRound(state, at, label, delta, note, source = 'auto') {
  const prevLog = Array.isArray(state.roundLog) ? state.roundLog : []
  const lastSeq = prevLog.length ? Number(prevLog[prevLog.length - 1].seq) || prevLog.length : 0
  const entry = {
    seq: lastSeq + 1,
    at,
    label: String(label || ''),
    delta: Math.max(0, Math.round(Number(delta) || 0)),
    total: Math.round(state.earnedToday || 0),
    note: String(note || '').slice(0, 90),
    source: source === 'manual' ? 'manual' : 'auto',
  }
  state.roundLog = [...prevLog, entry].slice(-30)
}

export async function stdCoinRequest(ctx, path, { params = {}, body } = {}) {
  const web = WEB_PATHS.has(path)
  const device = stdCoinDevice(ctx.userid, ctx.token)
  const ts = Math.floor(ctx.now() / 1000)
  const clienttime = web ? ctx.now() : ts

  const p = {
    dfid: device.dfid,
    mid: device.mid,
    uuid: web ? device.uuid : '-',
    appid: APPID,
    clientver: CLIENTVER,
    clienttime: String(clienttime),
    userid: String(ctx.userid || ''),
    token: String(ctx.token || ''),
  }
  if (!web) p.from = 'client'
  if (path === '/task/submit') {
    p.vip_user_type = '0'
    p.support_more_count = '1'
  }
  if (web) {
    p.srcappid = SRCAPPID
    p.framework = 'hp'
    p.appver = '1069'
    p.target_ver = '2'
  }
  Object.assign(p, params)

  const rawBody = body === undefined || body === null ? '' : JSON.stringify(body)
  const joined = Object.keys(p).sort().map((k) => `${k}=${p[k]}`).join('')
  const salt = web ? WEB_SALT : ANDROID_SALT
  p.signature = md5(`${salt}${joined}${rawBody}${salt}`)

  const qs = new URLSearchParams()
  for (const k of Object.keys(p)) qs.append(k, String(p[k]))
  const url = `${BASE}${PREFIX}${path}?${qs.toString()}`
  const headers = { 'User-Agent': POST_UA_PATHS.has(path) ? UA_POST : UA_WEB, 'kg-rc': '1' }
  if (rawBody) headers['Content-Type'] = 'application/json; charset=utf-8'

  if (typeof ctx.trackCalls === 'function') ctx.trackCalls(1)
  const timeoutMs = Number(ctx.timeoutMs) > 0 ? Number(ctx.timeoutMs) : 10000
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined
  const res = await (ctx.fetchImpl || fetch)(url, {
    method: rawBody ? 'POST' : 'GET',
    headers,
    ...(rawBody ? { body: rawBody } : {}),
    ...(signal ? { signal } : {}),
  })
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    return { status: 0, errcode: -1, error: `非 JSON 响应（HTTP ${res.status}）` }
  }
}

function submitBody(userid, taskid, nowMs, { showCoins = 0, mealId = null, extra = {} } = {}) {
  const ts = Math.floor(nowMs / 1000)
  const body = {
    taskid: Number(taskid),
    show_coins: Math.floor(showCoins) || 0,
    show_miles: 0,
    user_label: USER_LABEL,
    is_vip: 0,
    extra,
    framework: 'hp',
    appver: 1069,
    ticket: md5(`${userid}${Number(taskid)}${ts}${TICKET_SALT}`),
  }
  if (mealId != null) body.meal_id = Number(mealId)
  return { ts, body }
}

async function coinSubmit(ctx, taskid, opts = {}) {
  const { ts, body } = submitBody(ctx.userid, taskid, ctx.now(), opts)
  const raw = await stdCoinRequest(ctx, '/task/submit', {
    params: { source: '5', clienttime: String(ts) },
    body,
  })
  const stt = (raw && raw.data && raw.data.state) || {}
  const aw = (raw && raw.data && raw.data.awards) || {}
  return {
    raw,
    ok: okBody(raw),
    errcode: errCode(raw),
    error: errText(raw),
    coins: Math.floor(Number(aw.coins || 0)) || 0,
    done: Number(stt.done_count ?? 0),
    max: Number(stt.max_done_count ?? 0),
    nextAwardTime: Number(stt.next_award_time || 0) || 0,
  }
}

/**
 * 推进一小段普通版刷金币任务（在 maxCalls 子请求预算内完成若干动作）。
 * 不修改传入的 prev；返回 { state, calls, message }。纯函数，不碰存储、不碰网络以外的副作用。
 */
export async function runStdCoinStep({
  prev,
  token,
  userid,
  today,
  now = Date.now(),
  fetchImpl = null,
  maxCalls = 8,
  source = 'auto',
  sleepImpl = null,
}) {
  const state = normalizeStdCoin(prev, today)
  let vNow = Number(now) || Date.now()
  let calls = 0
  const ctx = {
    token,
    userid: String(userid),
    now: () => vNow,
    fetchImpl,
    trackCalls: (n = 1) => { calls += Number(n) || 0 },
  }
  let budget = Math.max(1, Math.min(16, Number(maxCalls) || 8))
  let actionTaken = false
  const notes = []

  const earnDelta = (coins, label, note) => {
    const c = Math.max(0, Number(coins) || 0)
    state.earnedToday += c
    pushRound(state, ctx.now(), label, c, note || label, source)
  }
  const briefSleep = async (ms = 800) => {
    if (sleepImpl) await sleepImpl(ms)
    vNow += Math.max(0, Number(ms) || 0)
  }

  // 1) 拉最新金币余额
  if (budget >= 1) {
    budget -= 1
    try {
      const uInfo = await stdCoinRequest(ctx, '/user/info')
      if (okBody(uInfo)) {
        state.balance = Math.floor(Number(uInfo.data && uInfo.data.account && uInfo.data.account.balance_coins || 0)) || 0
        state.loginExpired = false
      } else {
        const um = String((uInfo && (uInfo.error || uInfo.msg)) || '')
        if (/token|登录|凭证|授权|过期|未登录/i.test(um)) state.loginExpired = true
      }
    } catch { /* 余额失败不阻塞 */ }
  }

  try {
    // 2) 每日金币签到
    if (!state.signonTried && ctx.now() >= Number(state.signonNextAt || 0) && budget >= 1) {
      budget -= 1
      const ts = Math.floor(ctx.now() / 1000)
      const raw = await stdCoinRequest(ctx, '/task/signon', {
        params: { source: '5', clienttime: String(ts) },
        body: { code: String(today).replace(/-/g, '') },
      })
      const coins = okBody(raw) ? Math.floor(Number(raw.data && raw.data.awards && raw.data.awards.coins || 0)) || 0 : 0
      if (coins > 0) {
        state.signonTried = true
        state.signon = coins
        earnDelta(coins, '普通版金币签到', `签到到账 +${coins} 金币`)
        notes.push(`签到 +${coins}`)
        actionTaken = true
      } else {
        const msg = errText(raw) || `errcode ${errCode(raw)}`
        if (okBody(raw) && !msg) {
          state.signonTried = true
          notes.push('签到接口成功（已签或今日无额外奖励）')
        } else if (/已领|已签|领取过|重复/.test(msg)) {
          state.signonTried = true
          notes.push('今日已签到')
        } else {
          const tempBusy = isStdTempBusy(errCode(raw), msg)
          state.signonNextAt = ctx.now() + (tempBusy ? 20 : 30) * 60 * 1000
          notes.push(`签到未成功：${msg}`)
          if (tempBusy) state.earnPauseUntil = Math.max(Number(state.earnPauseUntil || 0), state.signonNextAt)
        }
      }
      await briefSleep(900)
    }

    // 3) 宝箱 1105（普通版的 1105 是定时宝箱）
    if (!state.chest.exhausted && state.chest.count < CHEST_DAILY_MAX && budget >= 1) {
      const chest = state.chest
      if (chest.due && ctx.now() >= chest.nextAt) {
        budget -= 1
        const r = await coinSubmit(ctx, STD_COIN_CHEST_TASKID)
        actionTaken = true
        const nextMs = awardTimeMs(r.nextAwardTime, ctx.now())
        if (r.ok && r.coins > 0) {
          chest.count += 1
          chest.due = true
          chest.nextAt = nextMs > ctx.now() ? Math.max(ctx.now() + 60 * 1000, nextMs - 15 * 1000) : ctx.now() + 10 * 60 * 1000
          earnDelta(r.coins, `宝箱 1105（第 ${chest.count} 次）`, `宝箱到账 +${r.coins}，今日宝箱 ${chest.count} 次`)
          notes.push(`宝箱 +${r.coins}`)
          if (r.max && r.done >= r.max) chest.exhausted = true
        } else if (r.errcode === 50028) {
          chest.nextAt = nextMs > ctx.now() ? nextMs - 15 * 1000 : ctx.now() + 10 * 60 * 1000
        } else {
          if (isStdTempBusy(r.errcode, r.error || '')) {
            state.earnPauseUntil = Math.max(Number(state.earnPauseUntil || 0), ctx.now() + 20 * 60 * 1000)
            chest.nextAt = ctx.now() + 20 * 60 * 1000
          } else {
            chest.nextAt = ctx.now() + 10 * 60 * 1000
          }
          if (TERMINAL_CODES.has(r.errcode) && r.errcode !== 50028) chest.exhausted = true
          chest.due = false
          notes.push(`宝箱未领：${r.error || r.errcode}`)
        }
        await briefSleep(800)
      } else if (!chest.due && ctx.now() >= chest.nextAt) {
        budget -= 1
        const info = await stdCoinRequest(ctx, '/task/info', { params: { taskid: String(STD_COIN_CHEST_TASKID), source: '5' } })
        chest.nextAt = ctx.now() + 10 * 60 * 1000
        actionTaken = true
        if (!okBody(info)) {
          if (isStdTempBusy(errCode(info), errText(info))) {
            state.earnPauseUntil = Math.max(Number(state.earnPauseUntil || 0), ctx.now() + 20 * 60 * 1000)
            chest.nextAt = ctx.now() + 20 * 60 * 1000
          } else if (errCode(info) === 11005) chest.exhausted = true
        } else {
          const stt = (info.data && info.data.state) || {}
          const done = Number(stt.done_count || 0) || 0
          const max = Number(stt.max_done_count || 50) || 50
          const nextMs = awardTimeMs(stt.next_award_time, ctx.now())
          if (done >= max) chest.exhausted = true
          else if (nextMs > ctx.now() + 20000) {
            chest.nextAt = Math.max(ctx.now() + 60 * 1000, nextMs - 15 * 1000)
            chest.due = true
          } else if (budget >= 1) {
            budget -= 1
            const r = await coinSubmit(ctx, STD_COIN_CHEST_TASKID)
            const nextSubmitMs = awardTimeMs(r.nextAwardTime, ctx.now())
            if (r.ok && r.coins > 0) {
              chest.count += 1
              chest.due = true
              chest.nextAt = nextSubmitMs > ctx.now() ? Math.max(ctx.now() + 60 * 1000, nextSubmitMs - 15 * 1000) : ctx.now() + 10 * 60 * 1000
              earnDelta(r.coins, `宝箱 1105（第 ${chest.count} 次）`, `宝箱到账 +${r.coins}`)
              notes.push(`宝箱 +${r.coins}`)
            } else {
              chest.due = false
              chest.nextAt = ctx.now() + 10 * 60 * 1000
            }
          }
        }
        await briefSleep(800)
      }
    }

    // 4) 餐补 1108
    if (!state.meals.exhausted && state.meals.ids.length < MEAL_MAX && ctx.now() >= state.meals.nextAt && budget >= 2) {
      budget -= 1
      const info = await stdCoinRequest(ctx, '/task/info', { params: { taskid: String(STD_COIN_MEAL_TASKID), source: '5' } })
      actionTaken = true
      state.meals.nextAt = ctx.now() + 30 * 60 * 1000
      if (!okBody(info)) {
        if (isStdTempBusy(errCode(info), errText(info))) {
          state.earnPauseUntil = Math.max(Number(state.earnPauseUntil || 0), ctx.now() + 20 * 60 * 1000)
          state.meals.nextAt = ctx.now() + 20 * 60 * 1000
        } else if (errCode(info) === 11005) state.meals.exhausted = true
      } else {
        const list = Array.isArray(info.data && info.data.state && info.data.state.meals) ? info.data.state.meals : []
        const target = list.find((m) => Number(m.state) === 0 && !state.meals.ids.includes(Number(m.id)))
        if (target && budget >= 1) {
          budget -= 1
          const r = await coinSubmit(ctx, STD_COIN_MEAL_TASKID, { mealId: target.id })
          const mName = target.name || `餐补 ${target.id}`
          if (r.ok && r.coins > 0) {
            state.meals.ids.push(Number(target.id))
            state.meals.nextAt = ctx.now() + 30 * 60 * 1000
            earnDelta(r.coins, `吃饭补贴 ${mName}`, `吃饭补贴「${mName}」到账 +${r.coins}（今日已领 ${state.meals.ids.length}/4 餐）`)
            notes.push(`餐补 +${r.coins}`)
          } else {
            if (r.errcode === 11005) state.meals.exhausted = true
            state.meals.nextAt = ctx.now() + (isStdTempBusy(r.errcode, r.error || '') ? 20 : 10) * 60 * 1000
            if (isStdTempBusy(r.errcode, r.error || '')) state.earnPauseUntil = Math.max(Number(state.earnPauseUntil || 0), ctx.now() + 20 * 60 * 1000)
          }
        } else {
          state.meals.nextAt = ctx.now() + 20 * 60 * 1000
        }
      }
      await briefSleep(800)
    }

    // 5) 日常赚金币任务
    if (budget >= 1 && Number(state.earnPauseUntil || 0) <= ctx.now()) {
      for (const task of EARN_TASKS) {
        if (budget < 1) break
        const limit = task.max || 1
        const got = Number(state.taskCounts[task.id] || 0)
        if (got >= limit || state.taskDead[task.id]) continue

        if (task.lottery) {
          budget -= 1
          try {
            const ex = await stdCoinRequest(ctx, '/lottery/exchange', {
              params: { source: '5' },
              body: { way: 'ad' },
            })
            if (!okBody(ex)) {
              if (isStdTempBusy(errCode(ex), errText(ex))) {
                state.earnPauseUntil = ctx.now() + 20 * 60 * 1000
                notes.push('抽奖接口繁忙，退避 20 分钟')
              } else {
                state.taskDead[task.id] = 1
              }
              break
            }
          } catch {
            break
          }
          if (budget < 1) break
        }

        budget -= 1
        const r = await coinSubmit(ctx, task.id)
        actionTaken = true
        const name = STD_COIN_TASK_NAMES[task.id] || `任务 ${task.id}`
        if (r.ok && r.coins > 0) {
          state.taskCounts[task.id] = got + 1
          earnDelta(r.coins, `${name}（${got + 1}/${limit}）`, `${name} 第 ${got + 1} 次完成 +${r.coins} 金币`)
          notes.push(`${name} +${r.coins}`)
        } else {
          if (isStdTempBusy(r.errcode, r.error || errText(r.raw))) {
            state.earnPauseUntil = ctx.now() + 20 * 60 * 1000
            notes.push(`${name} 平台繁忙（${r.error || r.errcode}），退避 20 分钟`)
            break
          }
          const fails = Number(state.taskFails[task.id] || 0) + 1
          state.taskFails[task.id] = fails
          if (TERMINAL_CODES.has(r.errcode) || fails >= 3) state.taskDead[task.id] = 1
          break
        }
        if (budget < 1) break
        await briefSleep(1000)
      }
    }
  } catch (e) {
    const msg = (e && e.message) || String(e)
    state.lastMsg = `普通版刷金币请求异常：${/timeout|aborted/i.test(msg) ? '接口超时，稍后自动重试' : msg}`
    pushRound(state, ctx.now(), '普通版刷金币异常', 0, state.lastMsg, source)
    state.lastRunAt = now
    return { state, calls, message: state.lastMsg }
  }

  state.lastMsg = notes.length
    ? notes.join('；')
    : (actionTaken
      ? `已推进（宝箱 ${state.chest.count} 次 · 餐补 ${state.meals.ids.length}/4 · 今日已赚 ${state.earnedToday}）`
      : `冷却等待中（今日宝箱 ${state.chest.count} 次 · 餐补 ${state.meals.ids.length}/4 · 今日已赚 ${state.earnedToday}）`)
  state.lastRunAt = now
  return { state, calls, message: state.lastMsg }
}
