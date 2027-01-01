// 酷狗音乐（普通版 / 标准版 APP）「纯刷金币」模块
//
// 功能边界：
//   - 只做普通版赚金币：每日金币签到、宝箱 1105、吃饭补贴 1108、日常金币任务；
//   - 不做每日红包活动（无任何 /withdraw 接口、无微信 openid 绑定）；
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

const WEB_PATHS = new Set(['/task/info', '/user/info', '/system/infos', '/task/sign_state', '/lottery/info'])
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
  45: '应用推广奖励', 1107: '抽奖活动', 1139: '首页激励', 1123: '红包奖励', 2103: '宝箱额外领金币',
  1175: '会员每日大额金币', 9: '看视频领奖励', 1160: '天天看广告',
}
// 普通版日常赚金币任务表（上限为该任务每天最多尝试提交次数）
const TERMINAL_CODES = new Set([50003, 50028, 50054, 11005]) // 仅真正表示已领完/已达上限的码；50053 签名过期、50048 参数错误绝不当成已领完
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

// 已完成/暂不可领任务的复检周期：不锁死到第二天，到期先查只读任务列表确认平台有新额度再提交
export const STD_COIN_RECHECK_MS = 15 * 60 * 1000;

// 仅收录“端到端实测可直接发币”或“核心结构性固定任务”为自动提交白名单：
// 45 实测第 22 次仍真入账（上限按平台 done/max，不写死 10）；1123 实测入账 1000；2103 实测入账 100；1139 实测入账 100~1000。
// 听歌/看直播/听书/看短剧/外部拉新/绑定类等需要真实 App 行为或专用参数的任务绝不盲目 submit 空跑。
const VERIFIED_TASK_IDS = [45, 1123, 2103, 1139, 1175, 9, 1160]
const VERIFIED_TASKS = VERIFIED_TASK_IDS.map((id) => ({ id, lottery: false }))

export const STD_COIN_DEFAULT_START_MIN = 0 // 与仓库原生 DEFAULT_START = '00:00' 一致
export const STD_COIN_REST_START_MIN = 23 * 60 + 10 // 北京时间 23:10 起进入静默，23:00–23:09 仍允许检测

export function sanitizeStartMin(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return STD_COIN_DEFAULT_START_MIN
  const i = Math.floor(n)
  return i >= 0 && i <= 23 * 60 ? i : STD_COIN_DEFAULT_START_MIN
}

function fmtMinOfDay(m) {
  const x = Math.max(0, Math.floor(m))
  return String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0')
}

/** 计算下一整点检测时间：例如 6:42 完成 -> 7:00；若下一整点落在 23:10–24:00 静默期或签到开始时间前，则顺延至下一个签到开始时刻（22:30 完成仍落在 23:00 整点检测） */
export function nextHourlyCheckAt(nowMs, startMin = STD_COIN_DEFAULT_START_MIN) {
  const sm = sanitizeStartMin(startMin)
  const shifted = Number(nowMs) + 8 * 3600 * 1000
  const bj = new Date(shifted)
  const nextShifted = (Math.floor(shifted / 3600000) + 1) * 3600000
  const nb = new Date(nextShifted)
  const nextMinOfDay = nb.getUTCHours() * 60 + nb.getUTCMinutes()
  if (nextMinOfDay >= STD_COIN_REST_START_MIN || nextMinOfDay < sm) {
    const todayMidnightShifted = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), 0, 0, 0, 0)
    let target = todayMidnightShifted + sm * 60000
    while (target <= shifted) target += 24 * 3600 * 1000
    return target - 8 * 3600 * 1000
  }
  return nextShifted - 8 * 3600 * 1000
}

/** 是否在允许执行的时间窗口内：今日签到开始时刻起（含）至北京时间 23:10（不含） */
export function stdCoinWindowAllowed(nowMs = Date.now(), startMin = STD_COIN_DEFAULT_START_MIN) {
  const sm = sanitizeStartMin(startMin)
  const d = new Date(Number(nowMs) + 8 * 3600 * 1000)
  const minNow = d.getUTCHours() * 60 + d.getUTCMinutes()
  return minNow >= sm && minNow < STD_COIN_REST_START_MIN
}

export function normalizeStdCoin(prev, today, startMin = null) {
  const raw = prev && typeof prev === 'object' ? prev : {}
  const sm = sanitizeStartMin(startMin != null ? startMin : raw.startMin)
  const sameDay = !raw.date || raw.date === today
  const c = raw.chest && typeof raw.chest === 'object' ? raw.chest : {}
  const m = raw.meals && typeof raw.meals === 'object' ? raw.meals : {}
  const rawRetry = sameDay && raw.taskRetryAt && typeof raw.taskRetryAt === 'object' ? raw.taskRetryAt : {}
  const taskRetryAt = {}
  for (const k of Object.keys(rawRetry)) {
    const t = Number(rawRetry[k]) || 0
    if (t) taskRetryAt[k] = t
  }
  return {
    date: today,
    startMin: sm,
    phase: raw.phase === 'done' ? 'done' : 'running',
    nextCheckAt: Number(raw.nextCheckAt) || 0,
    balance: sameDay && raw.balance != null ? Number(raw.balance) : null,
    earnedToday: sameDay ? Math.max(0, Number(raw.earnedToday) || 0) : 0,
    signon: sameDay ? Math.max(0, Number(raw.signon) || 0) : 0,
    signonTried: sameDay ? Boolean(raw.signonTried) : false,
    signonNextAt: sameDay ? Number(raw.signonNextAt) || 0 : 0,
    taskCounts: sameDay && raw.taskCounts && typeof raw.taskCounts === 'object' ? { ...raw.taskCounts } : {},
    taskRetryAt, // taskid -> 下次允许再次写提交的时间戳（对平台已满的任务只做只读检查，绝不盲目提交）
    lastBalDelta: sameDay && raw.lastBalDelta != null ? Number(raw.lastBalDelta) : 0,
    earnPauseUntil: sameDay ? Number(raw.earnPauseUntil) || 0 : 0,
    chest: {
      count: sameDay ? Number(c.count) || 0 : 0,
      max: sameDay ? Number(c.max) || 50 : 50,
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
    startMin: st.startMin,
    phase: st.phase,
    nextCheckAt: st.nextCheckAt,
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
    lastBalDelta: st.lastBalDelta,
    earnPauseUntil: st.earnPauseUntil,
    lastRunAt: st.lastRunAt,
    lastMsg: st.lastMsg,
    loginExpired: st.loginExpired,
    rounds: st.roundLog.slice(-8).reverse(),
  }
}

/** 北京时间 23:10–24:00 静默保护窗口：23:00–23:09 不静默，23:10 起不执行任何新任务 */
export function stdCoinRestWindow(nowMs = Date.now()) {
  const d = new Date(Number(nowMs) + 8 * 3600 * 1000)
  return d.getUTCHours() * 60 + d.getUTCMinutes() >= STD_COIN_REST_START_MIN
}

/** 定时调度判定：
 *  - 未到签到开始时间或处于 23:10–24:00 静默期 -> 不执行；
 *  - 跨天 -> 进入新的一天执行；
 *  - phase === 'running'（上批任务未执行完） -> 距上次推进满 3 分钟即可继续做完（不按整点触发新检测）；
 *  - phase === 'done'（已全部执行完） -> 必须到达 nextCheckAt（下一整点，或次日签到开始时刻）才做整点检测。
 */
export function stdCoinDue(acc, nowMs = Date.now(), startMin = null) {
  const s = (acc && acc.stdCoin) || {}
  const sm = sanitizeStartMin(startMin != null ? startMin : s.startMin)
  if (!stdCoinWindowAllowed(nowMs, sm)) return false
  if (Number(s.earnPauseUntil || 0) > nowMs) return false
  const todayCn = new Date(Number(nowMs) + 8 * 3600 * 1000).toISOString().slice(0, 10)
  if (s.date !== todayCn) return true
  if (s.phase === 'done') {
    const nextAt = Number(s.nextCheckAt) || 0
    return nextAt > 0 && nowMs >= nextAt
  }
  const last = Number(s.lastRunAt) || 0
  return nowMs - last >= 3 * 60 * 1000
}

function fmtHm(ms) {
  try { return new Date(ms + 8 * 3600 * 1000).toISOString().slice(11, 16) } catch { return '' }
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

/**
 * 端到端推进一小段普通版刷金币任务：
 *  1. 前置只读核验：/user/info 起始余额 + /task/sign_state 签到真实状态 + /system/infos 全量任务真实 done/max；
 *  2. 平台已满的任务绝不发 /task/submit；只有平台确认 done < max 且在已验证白名单内的任务才执行提交；
 *  3. 每笔提交必须 awards.coins > 0 才入账，空成功（coins=0）不计收益；
 *  4. 收尾再拉一次 /user/info 对账平台真实余额增量（lastBalDelta），杜绝虚假记账；
 *  5. 未做完/暂失败任务 15 分钟后重新检测（复检优先走只读列表，有新额度立刻续领），不等第二天；
 *  6. 北京时间 23:10–24:00 一律不执行任何新任务（23:00–23:09 允许继续检测）。
 */
export async function runStdCoinStep({
  prev,
  token,
  userid,
  today,
  now = Date.now(),
  fetchImpl = null,
  maxCalls = 30,
  source = 'auto',
  startMin = STD_COIN_DEFAULT_START_MIN,
  sleepImpl = null,
}) {
  const sm = sanitizeStartMin(startMin)
  const state = normalizeStdCoin(prev, today, sm)
  state.startMin = sm
  if (!stdCoinWindowAllowed(now, sm)) {
    const msg = stdCoinRestWindow(now)
      ? `23:10–24:00 静默保护时段：不执行新任务，明日签到时间（${fmtMinOfDay(sm)}）开始后恢复`
      : `未到今日签到开始时间（${fmtMinOfDay(sm)}，跟随每日签到时间设置），暂不执行金币任务`
    state.lastMsg = msg
    state.lastRunAt = now
    return { state, calls: 0, gained: 0, message: msg }
  }

  let vNow = Number(now) || Date.now()
  let calls = 0
  const ctx = {
    token,
    userid: String(userid),
    now: () => vNow,
    fetchImpl,
    trackCalls: (n = 1) => { calls += Number(n) || 0 },
  }
  let budget = Math.max(1, Math.min(32, Number(maxCalls) || 30))
  const notes = []
  const startEarned = Number(state.earnedToday || 0)

  const briefSleep = async (ms = 600) => {
    if (sleepImpl) await sleepImpl(ms)
    vNow += Math.max(0, Number(ms) || 0)
  }
  const earnDelta = (coins, label, note) => {
    const c = Math.max(0, Number(coins) || 0)
    if (c <= 0) return // 平台未发币绝不记账
    state.earnedToday += c
    pushRound(state, ctx.now(), label, c, note || label, source)
  }

  const fetchBal = async () => {
    try {
      const uInfo = await stdCoinRequest(ctx, '/user/info')
      if (okBody(uInfo)) {
        state.loginExpired = false
        return Math.floor(Number(uInfo.data && uInfo.data.account && uInfo.data.account.balance_coins || 0)) || 0
      }
      const um = String((uInfo && (uInfo.error || uInfo.msg)) || '')
      if (/token|登录|凭证|授权|过期|未登录/i.test(um)) state.loginExpired = true
    } catch {}
    return null
  }

  let balStart = await fetchBal()
  budget -= 1
  if (balStart != null) state.balance = balStart

  // 全量只读任务状态表：taskid -> { done, max, stState, infoDone }
  let platTasks = {}
  const loadPlatTasks = async () => {
    try {
      const b = await stdCoinRequest(ctx, '/system/infos', { params: { source: '5' } })
      if (okBody(b)) {
        const list = (b.data && Array.isArray(b.data.tasks)) ? b.data.tasks : []
        const map = {}
        for (const it of list) {
          const tid = Number((it.profile && it.profile.taskid) || (it.state && it.state.taskid)) || 0
          if (!tid) continue
          const stt = it.state || {}
          map[tid] = { done: Number(stt.done_count || 0) || 0, max: Number(stt.max_done_count || 0) || 0, stState: stt.state, isShow: stt.is_show !== false }
        }
        return map
      }
    } catch {}
    return null
  }
  platTasks = await loadPlatTasks()
  budget -= 1

  try {
    // 1) 签到：每轮先做只读 /task/sign_state 查询（只读不受写退避限制）；确认未签且写退避已到期才发 /task/signon
    if (!state.signonTried && budget >= 1) {
      budget -= 1
      let already = false
      let signCoins = 0
      try {
        const ss = await stdCoinRequest(ctx, '/task/sign_state', { params: { source: '5' } })
        const list = (ss && ss.data && Array.isArray(ss.data.list)) ? ss.data.list : []
        const cur = list.find((x) => Number(x.today) === 1)
        if (okBody(ss) && cur && Number(cur.state) === 1) {
          already = true
          signCoins = Number(cur.award_coins) || 0
        }
      } catch {}
      if (already) {
        state.signonTried = true
        state.signon = signCoins
        state.signonNextAt = 0
        notes.push(`今日已签到（平台核实${signCoins ? ' +' + signCoins : ''}）`)
      } else if (ctx.now() >= Number(state.signonNextAt || 0) && budget >= 1) {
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
        } else {
          const msg = errText(raw) || `errcode ${errCode(raw)}`
          if (okBody(raw) || /已领|已签|领取过|重复/.test(msg)) {
            state.signonTried = true
            notes.push('签到已确认（平台已受理或已签）')
          } else {
            state.signonNextAt = ctx.now() + (isStdTempBusy(errCode(raw), msg) ? 20 : 30) * 60 * 1000
            notes.push(`签到未完成（${msg}，退避后重试）`)
          }
        }
      }
      await briefSleep(700)
    }

    // 2) 宝箱 1105：先用本轮刚查的平台真实次数同步，再决定本轮是否可领
    // 每次用只读 /system/infos 同步宝箱平台真实 done/max（即使已领满也准确展示 50 次）
    if (platTasks[STD_COIN_CHEST_TASKID]) {
      const pc = platTasks[STD_COIN_CHEST_TASKID]
      state.chest.count = Number(pc.done) || 0
      state.chest.max = Number(pc.max) || 50
      if (state.chest.count >= state.chest.max || (pc.done >= pc.max && pc.max > 0)) state.chest.exhausted = true
      else if (pc.done < pc.max) state.chest.exhausted = false // 平台复检发现未满，自动恢复
    }
    if (budget >= 1 && !state.chest.exhausted && state.chest.count < state.chest.max) {
      const chest = state.chest
      if (chest.due && ctx.now() >= chest.nextAt && Number(state.earnPauseUntil || 0) <= ctx.now()) {
        budget -= 1
        const r = await coinSubmit(ctx, STD_COIN_CHEST_TASKID)
        const nextMs = awardTimeMs(r.nextAwardTime, ctx.now())
        if (r.ok && r.coins > 0) {
          chest.count += 1
          chest.due = true
          chest.nextAt = nextMs > ctx.now() ? Math.max(ctx.now() + 60 * 1000, nextMs - 15 * 1000) : ctx.now() + 10 * 60 * 1000
          earnDelta(r.coins, `宝箱 1105（第 ${chest.count} 次）`, `宝箱到账 +${r.coins}，今日宝箱第 ${chest.count} 次`)
          notes.push(`宝箱 +${r.coins}`)
          if (r.max && r.done >= r.max) { chest.exhausted = true; chest.count = r.done }
        } else if (r.errcode === 50028) {
          chest.nextAt = nextMs > ctx.now() ? nextMs - 15 * 1000 : ctx.now() + 10 * 60 * 1000
        } else {
          if (isStdTempBusy(r.errcode, r.error)) {
            chest.nextAt = ctx.now() + 15 * 60 * 1000
          } else {
            chest.nextAt = ctx.now() + 10 * 60 * 1000
          }
          if (r.errcode === 11005) { chest.exhausted = true; chest.retryAt = ctx.now() + STD_COIN_RECHECK_MS }
          chest.due = false
          notes.push(`宝箱未领：${r.error || r.errcode}`)
        }
        await briefSleep(700)
      } else if (!chest.due && ctx.now() >= chest.nextAt) {
        budget -= 1
        const info = await stdCoinRequest(ctx, '/task/info', { params: { taskid: String(STD_COIN_CHEST_TASKID), source: '5' } })
        chest.nextAt = ctx.now() + 10 * 60 * 1000
        if (okBody(info)) {
          const stt = (info.data && info.data.state) || {}
          const done = Number(stt.done_count || 0) || 0
          const max = Number(stt.max_done_count || 50) || 50
          chest.count = done
          chest.max = max
          const nextMs = awardTimeMs(stt.next_award_time, ctx.now())
          if (done >= max) {
            chest.exhausted = true
          } else if (nextMs > ctx.now() + 20000) {
            chest.nextAt = Math.max(ctx.now() + 60 * 1000, nextMs - 15 * 1000)
            chest.due = true
          } else if (budget >= 1 && Number(state.earnPauseUntil || 0) <= ctx.now()) {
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
        } else if (isStdTempBusy(errCode(info), errText(info))) {
          chest.nextAt = ctx.now() + 15 * 60 * 1000
        }
        await briefSleep(700)
      }
    }


    // 3) 餐补 1108：合并平台已领餐食，21 点宵夜到点自动领（23 点后由全局闸门拦截）
    if (budget >= 2 && ctx.now() >= state.meals.nextAt) {
      budget -= 1
      const info = await stdCoinRequest(ctx, '/task/info', { params: { taskid: String(STD_COIN_MEAL_TASKID), source: '5' } })
      state.meals.nextAt = ctx.now() + 15 * 60 * 1000
      state.meals.lastOpenMealPending = false
      if (okBody(info)) {
        const list = Array.isArray(info.data && info.data.state && info.data.state.meals) ? info.data.state.meals : []
        for (const m of list) {
          if (Number(m.state) === 1 && !state.meals.ids.includes(Number(m.id))) state.meals.ids.push(Number(m.id))
        }
        const target = list.find((m) => Number(m.state) === 0 && !state.meals.ids.includes(Number(m.id)))
        state.meals.lastOpenMealPending = Boolean(target && Number(state.earnPauseUntil || 0) <= ctx.now())
        if (target && budget >= 1 && Number(state.earnPauseUntil || 0) <= ctx.now()) {
          budget -= 1
          const r = await coinSubmit(ctx, STD_COIN_MEAL_TASKID, { mealId: target.id })
          const mName = target.name || `餐补 ${target.id}`
          if (r.ok && r.coins > 0) {
            state.meals.ids.push(Number(target.id))
            state.meals.lastOpenMealPending = false
            earnDelta(r.coins, `吃饭补贴 ${mName}`, `吃饭补贴「${mName}」到账 +${r.coins}（今日已领 ${state.meals.ids.length}/4 餐）`)
            notes.push(`餐补 +${r.coins}`)
          } else if (isStdTempBusy(r.errcode, r.error)) {
            state.earnPauseUntil = ctx.now() + 15 * 60 * 1000
            state.meals.nextAt = ctx.now() + 15 * 60 * 1000
          } else {
            state.meals.nextAt = ctx.now() + 10 * 60 * 1000
          }
        }
      } else if (isStdTempBusy(errCode(info), errText(info))) {
        state.meals.nextAt = ctx.now() + 20 * 60 * 1000
      }
      await briefSleep(700)
    }

    // 4) 抽奖 1107：先只读查 /lottery/info 剩余抽奖次数/可抽状态与平台 done/max，未满才抽并提交
    const lotState = platTasks[1107]
    if (lotState && lotState.done < lotState.max && budget >= 2 && Number(state.earnPauseUntil || 0) <= ctx.now() && Number(state.taskRetryAt[1107] || 0) <= ctx.now()) {
      budget -= 1
      let canDraw = true
      try {
        const li = await stdCoinRequest(ctx, '/lottery/info', { params: { source: '5' } })
        // 若平台下发剩余抽奖次数 chances 且明确为 0，则先走 exchange 尝试兑换广告抽奖机会；done>=max 直接跳过
        const stt = (li && li.data && li.data.state) || {}
        if (Number(stt.done_count || 0) >= Number(stt.max_done_count || 10)) canDraw = false
      } catch {}
      if (canDraw && budget >= 1) {
        budget -= 1
        const ex = await stdCoinRequest(ctx, '/lottery/exchange', { params: { source: '5' }, body: { way: 'ad' } })
        if (okBody(ex)) {
          if (budget >= 1) {
            budget -= 1
            const r = await coinSubmit(ctx, 1107)
            if (r.ok && r.coins > 0) {
              state.taskCounts[1107] = Number(state.taskCounts[1107] || 0) + 1
              earnDelta(r.coins, `抽奖活动（+${r.coins}）`, `抽奖入账 +${r.coins} 金币`)
              notes.push(`抽奖 +${r.coins}`)
            } else {
              state.taskRetryAt[1107] = ctx.now() + STD_COIN_RECHECK_MS
            }
          }
        } else if (isStdTempBusy(errCode(ex), errText(ex))) {
          state.earnPauseUntil = ctx.now() + 15 * 60 * 1000
          state.taskRetryAt[1107] = ctx.now() + 15 * 60 * 1000
        } else {
          state.taskRetryAt[1107] = ctx.now() + STD_COIN_RECHECK_MS
        }
        await briefSleep(700)
      }
    }

    // 5) 白名单日常赚币任务（端到端核验）：平台 done < max 的任务在本批内持续领到上限/平台不发币为止
    let hasUnfinishedNow = false
    for (const task of VERIFIED_TASKS) {
      if (Number(state.earnPauseUntil || 0) > ctx.now()) break
      const taskid = task.id
      const pst = platTasks[taskid]
      if (!pst || pst.isShow === false) continue
      if (pst.done >= pst.max) {
        delete state.taskRetryAt[taskid]
        continue
      }
      // 非整点新检测的普通批次中，未到退避点的任务不重复撞；到点（整点检测）时若平台 done<max 允许再试一次
      const inHourlyCheck = source !== 'manual' && prev && prev.phase === 'done'
      if (!inHourlyCheck && Number(state.taskRetryAt[taskid] || 0) > ctx.now()) continue

      let attempts = 0
      const maxAttemptsPerTask = taskid === 45 ? 25 : 8
      while (pst.done < pst.max && attempts < maxAttemptsPerTask) {
        if (budget < 1 || Number(state.earnPauseUntil || 0) > ctx.now()) {
          if (pst.done < pst.max) hasUnfinishedNow = true // 还有可做的但因预算耗尽没做完，保持 running 下轮继续
          break
        }
        budget -= 1
        attempts += 1
        const r = await coinSubmit(ctx, taskid)
        const name = STD_COIN_TASK_NAMES[taskid] || `任务 ${taskid}`
        if (r.ok && r.coins > 0) {
          state.taskCounts[taskid] = Number(state.taskCounts[taskid] || 0) + 1
          earnDelta(r.coins, `${name}（+${r.coins}）`, `${name} 入账 +${r.coins} 金币`)
          notes.push(`${name} +${r.coins}`)
          delete state.taskRetryAt[taskid]
          if (r.done > pst.done && r.max) {
            pst.done = r.done
            pst.max = r.max || pst.max
          } else {
            pst.done += 1
          }
        } else {
          // 未发币：视为本轮已处理过此任务（不阻塞整批完成），15 分钟退避仅作保护，后续整点统一检测
          state.taskRetryAt[taskid] = ctx.now() + STD_COIN_RECHECK_MS
          if (isStdTempBusy(r.errcode, r.error)) {
            notes.push(`${name} 平台繁忙，本轮先到这，整点再检测`)
            break
          }
          notes.push(`${name} 暂未发币（${r.error || r.errcode}）`)
          break
        }
        await briefSleep(1200)
      }
      // 达到单任务本轮次数上限但平台仍未满 -> 还有剩余可做，保持 running 下轮继续
      if (pst.done < pst.max && attempts >= maxAttemptsPerTask) hasUnfinishedNow = true
    }

    // 6) 判定整批是否执行完成：
    //    - 签到已确认（或处于失败退避等待整点复检）
    //    - 无预算耗尽导致的未完成可做项
    //    - 餐补当前没有已开放未领的餐食，宝箱已领满或处于平台冷却中
    const mealPending = state.meals.lastOpenMealPending === true
    const allFinished = !hasUnfinishedNow && !mealPending
    if (allFinished) {
      state.phase = 'done'
      state.lastDoneAt = now
      state.nextCheckAt = nextHourlyCheckAt(now, sm)
    } else {
      state.phase = 'running'
      state.nextCheckAt = 0
    }
    const nextBjHm = state.nextCheckAt ? fmtHm(state.nextCheckAt) : ''
    notes.push(state.phase === 'done'
      ? `本批任务已执行完，将在 ${nextBjHm} 整点检测新任务`
      : `本批任务尚未执行完，稍后继续做完，做完后整点再检测`)
  } catch (e) {
    const msg = (e && e.message) || String(e)
    state.lastMsg = `普通版刷金币请求异常：${/timeout|aborted/i.test(msg) ? '接口超时，稍后自动重试' : msg}`
    pushRound(state, ctx.now(), '普通版刷金币异常', 0, state.lastMsg, source)
    state.lastRunAt = now
    return { state, calls, gained: 0, message: state.lastMsg }
  }

  // 收尾端到端对账：再次读取平台真实金币余额，核对本轮真实余额增量
  budget -= 1
  const balEnd = await fetchBal()
  if (balEnd != null) {
    state.balance = balEnd
    state.lastBalDelta = balStart != null ? (balEnd - balStart) : 0
  }

  // 计算下一次复检时刻（任一待重试任务最早的 taskRetryAt，或下一轮 5 分钟推进）
  let nextCheckAt = ctx.now() + 10 * 60 * 1000
  for (const k of Object.keys(state.taskRetryAt)) {
    const t = Number(state.taskRetryAt[k]) || 0
    if (t > ctx.now() && t < nextCheckAt) nextCheckAt = t
  }
  const balNote = state.lastBalDelta ? `，平台余额实增 ${state.lastBalDelta > 0 ? '+' : ''}${state.lastBalDelta}` : ''
  const briefNotes = notes.length > 3 ? [...notes.slice(0, 2), notes[notes.length - 1]] : notes
  state.lastMsg = briefNotes.length ? briefNotes.join('；') : '已完成本轮检查'
  state.lastRunAt = now
  return { state, calls, gained: Math.max(0, state.earnedToday - startEarned), message: state.lastMsg }
}
