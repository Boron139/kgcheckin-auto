// 酷狗音乐（普通版 / 标准版 APP）「纯刷金币」模块
//
// 功能边界：
//   - 只做普通版赚金币：每日金币签到、宝箱 1105、吃饭补贴 1108、日常金币任务；
//   - 不做每日红包活动（无任何 /withdraw 接口、无微信 openid 绑定）；
//   - 绝不花金币兑换会员或任何商品（不调用 excharge 等兑换接口，只攒金币及净收益金币任务）；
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
const MEAL_MAX = 4
export const STD_COIN_MEAL_TASKID = 1108
export const TICKET_SALT = 't6us8yan^mEtWj7P'
// 1129 阶梯听歌任务 extra.ticket 专用盐（反编译金币中心 H5 模块 46ec0256 的 fo 确认）：
// extra = { done_count: 1, seconds, ts, ticket: md5(userid + '1129' + seconds + '1' + ts + 盐) }
export const LISTEN_EXTRA_SALT = 'hrtLeBrQxu$Vaq^j'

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
  1129: '阶梯听歌领金币', 6: '分享歌曲', 2284: '邀请好友用酷狗听歌', 2230: '免费领会员领好物',
  21: '看直播1分钟', 35: '免费看小说5分钟', 37: '浏览礼品专区60秒', 1192: '听仙逆有声剧10分钟',
  1198: '通过桌面进入金币中心', 23: '听有声读物1分钟', 31: '观看MV1分钟',
  2192: '浏览商城羊毛专区', 2193: '浏览商城返利专区', 2176: '前往首页看短剧',
  2113: '钓鱼达人', 2127: '推币游戏', 1117: '打开奖励提醒', 1172: '打开通知栏权限',
  1197: '添加签到领金币到桌面', 28: '绑定手机号领奖', 29: '绑定微信号领奖',
  2238: '免费领VIP阶梯金币',
}
// 普通版日常赚金币任务表（上限为该任务每天最多尝试提交次数）
// 仅平台只读接口 done>=max 才算任务已满；绝不凭 submit 的猜测错误码把任务判死跳过。
// 全局限频信号（30000 操作频繁等）才触发全局短暂冷却；单任务超时/参数错误只退避该任务自身。
function isGlobalRateLimit(errcode, errorText) {
  const n = Number(errcode)
  if (n === 30000) return true
  const t = String(errorText || '')
  if (/安全验证|滑块|验证码|51002/.test(t)) return false
  return /操作太频繁|操作过快|请求频繁|频率太快/.test(t)
}

// 验证码/滑块/安全验证类风控信号：区别于 30000 操作频繁（全局10分钟冷却），也绝不把 50053 签名校验过期/50048 参数错误误判为风控。
// 此类信号走本账号分级退避（15→30→60 分钟），只退避自身、不冻结其它账号。
export function isRiskControlSignal(errcode, errorText) {
  if (Number(errcode) === 51002) return true
  const t = String(errorText || '')
  if (!t) return false
  return /安全验证|滑块|图形验证|验证码|captcha|风控|环境异常|账号异常/i.test(t)
}

function isStdTempBusy(errcode, errorText) {
  if (isGlobalRateLimit(errcode, errorText)) return true
  const n = Number(errcode)
  if (n === 10002 || n === -1) return true
  return /系统繁忙|稍后重试|timeout|超时|网络异常/i.test(String(errorText || ''))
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
// 持久化明细日志保留条数（防高频宝箱挤掉大额任务记录）与接口单次下发条数
export const STD_COIN_ROUND_LOG_MAX = 100
export const STD_COIN_PUBLIC_ROUNDS = 30
// 风控验证分级冷静期：第 1 次 15 分钟、第 2 次 30 分钟、第 3 次起封顶 60 分钟；真实发币成功立即清零
export const STD_COIN_RISK_BACKOFF_MS = [15 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000]

// 仅收录“端到端实测可直接发币”或“核心结构性固定任务”为自动提交白名单：
// 45 实测第 22 次仍真入账（上限按平台 done/max，不写死 10）；1123 实测入账 1000；2103 实测入账 100；1139 实测入账 100~1000。
// 2027-01-02 反编译 22.0.2 原生 l32.a.g 与金币中心 H5（note/v-20890c80）后定位此前 50054 根因：
//   body 携带 source 或 clienttime_ms 会被服务端判 50054；原生把 source 移入 query，干净 body 提交即可。
// 经三账号真实余额前后差交叉验证的正向入账新任务（已排除 delta=0 任务与外部下载任务）：
//   - 1129 阶梯听歌 9 档：extra.ticket 参数签名正确时逐档实发 180/120/180/...（合计 1440/号/天）；
//   - 日常任务 15 个（limit_type=1，合计约 552/号/天）：6/2284/2230/21/35/37/1192/1198/23/31/2192/2193/2176/2113/2127；
//   - 一次性任务 5 个（limit_type=2，平台 done>=max 后自动跳过）：1117(需先开订阅开关)/1172/1197/28(仅服务端已绑手机才发)/29(仅已绑微信才发)；
//   - 2238 免费领VIP阶梯金币（limit_type=1，每日最多 5 次，实测每次净得 +1000 金币、0 扣币，最高 5000/号/天）。
// 未下发到本号任务表（platTasks 无该 id）的任务绝不盲撞；排序按白名单顺序把高价值、单次即满的任务放在 45 之前。
const VERIFIED_TASK_IDS = [
  1123, 2238, 1129, 2103, 1139, 1175, 1160,
  6, 21, 35, 37, 1192, 1198, 2284, 2230, 23, 31, 2192, 2193, 2176,
  1117, 1172, 1197, 28, 29, 2113, 2127,
  9, 45,
]
// 2027-01-02 新接入任务集合：提交时 show_coins 使用 profile.award_coins（与实测一致），旧任务保持原有提交口径
export const STD_COIN_NEW_TASK_IDS = [
  2238, 1129, 6, 21, 35, 37, 1192, 1198, 2284, 2230, 23, 31, 2192, 2193, 2176,
  1117, 1172, 1197, 28, 29, 2113, 2127,
]
const STD_COIN_NEW_TASK_SET = new Set(STD_COIN_NEW_TASK_IDS)
const VERIFIED_TASKS = VERIFIED_TASK_IDS.map((id) => ({ id, lottery: false }))

// 计算 1129 当前档位的 seconds / show_coins / extra（与服务端 state.done_count 档位指针一致）
function buildListen1129(userid, pst, doneCount, nowMs) {
  const durs = String((pst && pst.perDurationStr) || '60;300;600;1200;2400;3600;4800;6000;7200').split(';').map(Number)
  const awds = String((pst && pst.perAwardStr) || '180;120;180;120;120;120;120;180;180').split(';').map(Number)
  const idx = Math.min(Math.max(0, Number(doneCount) || 0), durs.length - 1)
  const seconds = Number(durs[idx]) || 60
  const ts = Math.floor(Number(nowMs) / 1000)
  return {
    showCoins: Number(awds[idx]) || 180,
    extra: { done_count: 1, seconds, ts, ticket: md5(`${userid}1129${seconds}1${ts}${LISTEN_EXTRA_SALT}`) },
  }
}

export const STD_COIN_DEFAULT_START_MIN = 0 // 与仓库原生 DEFAULT_START = '00:00' 一致
export const STD_COIN_REST_START_MIN = 23 * 60 + 10 // 北京时间 23:10 起静默；23:00–23:09 允许检测与执行
export const STD_COIN_MIN_CONT_GAP = 2 * 60 * 1000 // 批次被预算/单批上限截断后的最小续跑间隔 2 分钟
const EVENT_RECHECK_FALLBACK_MS = 15 * 60 * 1000

export function sanitizeStartMin(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return STD_COIN_DEFAULT_START_MIN
  const i = Math.floor(n)
  return i >= 0 && i < 24 * 60 ? i : STD_COIN_DEFAULT_START_MIN
}

function fmtMinOfDay(m) {
  const x = Math.max(0, Math.floor(m))
  return String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0')
}

function bjParts(ms) {
  const d = new Date(Number(ms) + 8 * 3600 * 1000)
  return { ymd: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes() }
}

/** 下一个原生签到开始时刻（严格晚于 nowMs 的下一个 sm:00 北京时间点） */
export function nextDayStartAt(sm, nowMs = Date.now()) {
  const s = sanitizeStartMin(sm)
  const shifted = Number(nowMs) + 8 * 3600 * 1000
  const d = new Date(shifted)
  const dayUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0)
  let target = dayUtc + s * 60000
  while (target <= shifted) target += 24 * 3600 * 1000
  return target - 8 * 3600 * 1000
}

/** 是否处于允许执行的时间窗口：今日签到开始时刻（含）至北京时间 23:10（不含） */
export function stdCoinWindowAllowed(nowMs = Date.now(), startMin = STD_COIN_DEFAULT_START_MIN) {
  const sm = sanitizeStartMin(startMin)
  const minNow = bjParts(nowMs).min
  return minNow >= sm && minNow < STD_COIN_REST_START_MIN
}

/** 纯提现窗口避让：8/12/16/20 点整各避让 [T-3分钟, T+3分钟)，覆盖核心段 T-2s~T+20s、捡漏至 T+60s 及 T+2 非窗口试枪 */
export const STD_COIN_WD_GUARD_HOURS = [8, 12, 16, 20]
export const STD_COIN_WD_GUARD_PRE_MIN = 3
export const STD_COIN_WD_GUARD_POST_MIN = 3

export function stdCoinWithdrawGuardAt(nowMs = Date.now()) {
  const ts = Number(nowMs) || Date.now()
  const d = new Date(ts + 8 * 3600 * 1000)
  const min = d.getUTCHours() * 60 + d.getUTCMinutes()
  for (const h of STD_COIN_WD_GUARD_HOURS) {
    const start = h * 60 - STD_COIN_WD_GUARD_PRE_MIN
    const end = h * 60 + STD_COIN_WD_GUARD_POST_MIN
    if (min >= start && min < end) {
      const dayStartUtcMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0) - 8 * 3600 * 1000
      const resumeAtMs = dayStartUtcMs + end * 60000
      const hm = `${String(h).padStart(2, '0')}:00`
      return { guarded: true, resumeAtMs, label: hm }
    }
  }
  return { guarded: false, resumeAtMs: 0, label: '' }
}

/** 把候选唤醒时间收敛到允许窗口：落入 23:10–24:00、早于签到时间或落入提现窗口避让区间时顺延 */
export function fitToWindow(targetMs, sm, baseMs) {
  let t = Math.max(Number(targetMs) || 0, Number(baseMs) + 45 * 1000)
  if (sm >= STD_COIN_REST_START_MIN) return t // 签到时间本身落在静默段：保持状态由窗口闸门拦截
  for (let i = 0; i < 8; i += 1) {
    const g = stdCoinWithdrawGuardAt(t)
    if (g.guarded) {
      t = Math.max(t + 60 * 1000, g.resumeAtMs)
      continue
    }
    const minNow = bjParts(t).min
    if (minNow >= sm && minNow < STD_COIN_REST_START_MIN) return t
    const nextStart = nextDayStartAt(sm, t)
    if (nextStart <= t) return t + 15 * 60 * 1000
    t = nextStart
  }
  return t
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
  const rawPlatDone = sameDay && raw.taskPlatDone && typeof raw.taskPlatDone === 'object' ? raw.taskPlatDone : {}
  const taskPlatDone = {}
  for (const k of Object.keys(rawPlatDone)) taskPlatDone[k] = Number(rawPlatDone[k]) || 0
  const rawTry = sameDay && raw.taskLastTryAt && typeof raw.taskLastTryAt === 'object' ? raw.taskLastTryAt : {}
  const taskLastTryAt = {}
  for (const k of Object.keys(rawTry)) taskLastTryAt[k] = Number(rawTry[k]) || 0
  const earnedToday = sameDay ? Math.max(0, Math.round(Number(raw.earnedToday) || 0)) : 0
  const rawEs = sameDay && raw.earnStats && typeof raw.earnStats === 'object' ? raw.earnStats : {}
  const es = {
    sign: Math.max(0, Math.round(Number(rawEs.sign) || 0)),
    chest: Math.max(0, Math.round(Number(rawEs.chest) || 0)),
    meal: Math.max(0, Math.round(Number(rawEs.meal) || 0)),
    task: Math.max(0, Math.round(Number(rawEs.task) || 0)),
    other: 0,
  }
  // other 作为兜底对账项（含历史升级前未拆分的入账），保证五项之和恒等于 earnedToday
  const esSum4 = es.sign + es.chest + es.meal + es.task
  if (esSum4 > earnedToday && esSum4 > 0) {
    // 防御异常脏数据：超出 earnedToday 的部分优先从 task 冲减，保证分项总账不虚高
    es.task = Math.max(0, es.task - (esSum4 - earnedToday))
  }
  es.other = Math.max(0, earnedToday - (es.sign + es.chest + es.meal + es.task))
  // 记录升级前尚未拆分的历史累计部分，供前端单独标注（不把历史未拆分误当成普通“其它”入账）；
  // 后续新入账会正常进入 sign/chest/meal/task，other 扣掉这部分基线后即真实“其它”。
  const rawPreUp = raw.earnPreUpgrade
  const earnPreUpgrade = sameDay
    ? Math.min(es.other, Math.max(0, Math.round(Number(rawPreUp != null ? rawPreUp : (rawEs && rawEs.other != null ? rawEs.other : earnedToday)) || 0)))
    : 0
  return {
    date: today,
    startMin: sm,
    // phase='done' 仅表示“今日平台侧已全满睡到明天”；其余均为 running 按 nextCheckAt 事件唤醒
    phase: sameDay && raw.phase === 'done' ? 'done' : 'running',
    nextCheckAt: sameDay ? Number(raw.nextCheckAt) || 0 : 0,
    balance: sameDay && raw.balance != null ? Number(raw.balance) : null,
    earnedToday,
    earnStats: es,
    earnPreUpgrade,
    signon: sameDay ? Math.max(0, Number(raw.signon) || 0) : 0,
    signonTried: sameDay ? Boolean(raw.signonTried) : false,
    signonNextAt: sameDay ? Number(raw.signonNextAt) || 0 : 0,
    taskCounts: sameDay && raw.taskCounts && typeof raw.taskCounts === 'object' ? { ...raw.taskCounts } : {},
    taskRetryAt, // 单任务 15 分钟软退避；平台 done 有新增时无视此软退避立即领取
    taskPlatDone, // 上次只读平台 done_count 快照，用于识别用户在 App 新完成的次数
    taskLastTryAt, // taskid -> 上次实际 submit 时间，用于跨批次 LRU 公平轮换防预算挤占
    lastBalDelta: sameDay && raw.lastBalDelta != null ? Number(raw.lastBalDelta) : 0,
    earnPauseUntil: sameDay ? Number(raw.earnPauseUntil) || 0 : 0,
    riskStrikes: sameDay ? Math.max(0, Number(raw.riskStrikes) || 0) : 0,
    riskPauseUntil: sameDay ? Number(raw.riskPauseUntil) || 0 : 0,
    riskCode: sameDay ? (Number(raw.riskCode) || 0) : 0,
    chest: {
      count: sameDay ? Number(c.count) || 0 : 0,
      max: sameDay ? Number(c.max) || 50 : 50,
      nextAt: sameDay ? Number(c.nextAt) || 0 : 0,
      due: sameDay ? Boolean(c.due) : false,
      exhausted: sameDay ? Boolean(c.exhausted) : false,
    },
    meals: {
      ids: sameDay && Array.isArray(m.ids) ? [...new Set(m.ids.map(Number))] : [],
      nextAt: sameDay ? Number(m.nextAt) || 0 : 0,
      exhausted: sameDay ? Boolean(m.exhausted) : false,
      lastOpenMealPending: sameDay ? Boolean(m.lastOpenMealPending) : false,
    },
    roundLog: sameDay && Array.isArray(raw.roundLog) ? raw.roundLog.slice(-STD_COIN_ROUND_LOG_MAX) : [],
    lastRunAt: Number(raw.lastRunAt) || 0,
    lastDoneAt: sameDay ? Number(raw.lastDoneAt) || 0 : 0,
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
    chestMax: Number(st.chest.max) || 50,
    chestNextAt: st.chest.nextAt,
    chestExhausted: st.chest.exhausted,
    mealCount: st.meals.ids.length,
    mealMax: MEAL_MAX,
    doneTaskKinds: doneTasks,
    lastBalDelta: st.lastBalDelta,
    earnPauseUntil: st.earnPauseUntil,
    earnStats: st.earnStats,
    earnPreUpgrade: st.earnPreUpgrade,
    riskStrikes: st.riskStrikes,
    riskPauseUntil: st.riskPauseUntil,
    riskCode: st.riskCode,
    lastRunAt: st.lastRunAt,
    lastMsg: st.lastMsg,
    loginExpired: st.loginExpired,
    rounds: st.roundLog.slice(-STD_COIN_PUBLIC_ROUNDS).reverse(),
  }
}

/** 北京时间 23:10–24:00 静默保护窗口：23:00–23:09 不静默，23:10 起不执行 */
export function stdCoinRestWindow(nowMs = Date.now()) {
  return bjParts(nowMs).min >= STD_COIN_REST_START_MIN
}

/** 事件驱动唤醒判定（每分钟由 Cron 在本地内存检查一次，不到点 0 请求、不拿锁）：
 *  - 不在签到开始时间至 23:10 窗口内 -> 不执行；
 *  - 全局限频硬退避期内 -> 不自动执行；
 *  - 跨天 -> 到点即开启新一轮；
 *  - 有 nextCheckAt（精确事件唤醒点） -> 到点即执行，不要求整点。
 */
export function stdCoinDue(acc, nowMs = Date.now(), startMin = null) {
  const s = (acc && acc.stdCoin) || {}
  const sm = sanitizeStartMin(startMin != null ? startMin : s.startMin)
  if (!stdCoinWindowAllowed(nowMs, sm)) return false
  if (stdCoinWithdrawGuardAt(nowMs).guarded) return false
  if (Number(s.earnPauseUntil || 0) > nowMs) return false
  if (Number(s.riskPauseUntil || 0) > nowMs) return false
  const todayCn = bjParts(nowMs).ymd
  if (s.date !== todayCn) return true
  const nextAt = Number(s.nextCheckAt) || 0
  if (nextAt > 0) return nowMs >= nextAt
  if (s.phase === 'done') return false
  const last = Number(s.lastRunAt) || 0
  return nowMs - last >= 3 * 60 * 1000 // 仅兼容历史无 nextCheckAt 数据，新数据一律走 nextCheckAt
}

/** 计算下一次事件驱动唤醒时间与“今日是否全满”：
 *  - 今日全满必须同时满足：平台列表本轮读取成功、签到已确认、宝箱平台满、餐补平台满、白名单任务平台 done>=max；
 *    全满后 phase='done'，nextCheckAt = 次日原生签到时刻（中途不再按整点醒来空跑）。
 *  - 未全满：取宝箱冷却到期、餐补下次检查、单任务 15 分钟退避、签到退避、预算续跑中的最早事件时间。
 */
export function computeNextRunAt(state, startMin = STD_COIN_DEFAULT_START_MIN, nowMs = Date.now(), platTasks = {}, opts = {}) {
  const time = Number(nowMs) || Date.now()
  const sm = sanitizeStartMin(startMin)
  const c = state.chest || {}
  const m = state.meals || {}
  const chestMax = Number(c.max) || 50
  const chestFull = Boolean(c.exhausted) || (Number(c.count) || 0) >= chestMax
  const mealsFull = Boolean(m.exhausted) || (Array.isArray(m.ids) && m.ids.length >= MEAL_MAX)
  const platLoaded = opts.platLoaded != null ? Boolean(opts.platLoaded) : Boolean(platTasks && Object.keys(platTasks).length)

  let allPlatFull = platLoaded
  const watchIds = [...new Set([1107, ...VERIFIED_TASK_IDS])]
  for (const id of watchIds) {
    const pst = platTasks ? platTasks[id] : null
    if (!pst) continue // 平台未下发该任务（未开放给本号）不阻塞毕业
    const max = Number(pst.max) || 0
    if (max > 0 && Number(pst.done || 0) >= max) {
      delete state.taskRetryAt[id] // 平台已满的任务清理残留退避，绝不重复写提交
      continue
    }
    if (max <= 0) { allPlatFull = false; break } // max 字段缺失不算全满证据，不据此假毕业睡到明天
    allPlatFull = false // 平台只读明确 done < max：只要有一个任务未满就绝不能睡到明天
    break
  }

  const allDoneToday = Boolean(platLoaded && state.signonTried && chestFull && mealsFull && allPlatFull)
  if (allDoneToday) {
    return { allDoneToday: true, nextCheckAt: nextDayStartAt(sm, time) }
  }

  const candidates = []
  if (!state.signonTried) {
    candidates.push(Number(state.signonNextAt) > time ? Number(state.signonNextAt) : time + STD_COIN_MIN_CONT_GAP)
  }
  if (!chestFull) {
    const nextAt = Number(c.nextAt) || 0
    candidates.push(nextAt > time ? nextAt : time + STD_COIN_MIN_CONT_GAP)
  }
  if (!mealsFull) {
    if (m.lastOpenMealPending) candidates.push(time + STD_COIN_MIN_CONT_GAP)
    else {
      const nextAt = Number(m.nextAt) || 0
      candidates.push(nextAt > time ? nextAt : time + STD_COIN_MIN_CONT_GAP)
    }
  }
  for (const k of Object.keys(state.taskRetryAt || {})) {
    const t = Number(state.taskRetryAt[k]) || 0
    if (t > time) candidates.push(t)
  }
  if (opts.budgetHit) candidates.push(time + STD_COIN_MIN_CONT_GAP)
  if (!candidates.length) candidates.push(time + EVENT_RECHECK_FALLBACK_MS)
  const riskUntil = Number(state.riskPauseUntil) || 0
  const earliest = Math.max(Math.min(...candidates), riskUntil)
  return { allDoneToday: false, nextCheckAt: fitToWindow(earliest, sm, time) }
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
  state.roundLog = [...prevLog, entry].slice(-STD_COIN_ROUND_LOG_MAX)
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
 * 端到端推进普通版刷金币（事件驱动批次）：
 *  - 时钟与间隔：默认（线上）使用真实 Date.now() 签名 + 真实 setTimeout 间隔，杜绝虚拟时钟超前导致 50053；
 *    仅测试注入 sleepImpl 时使用随 sleep 步进的模拟时钟以便快速断言边界。
 *  - 跳过原则：只有平台只读 done>=max 才判满跳过；单任务失败只退避该任务，平台 done 有新增立即放行领取。
 *  - 23:10 静默与跨天：每发一次写请求前实时检查窗口，跨点立即刹车且静默期 0 上游请求。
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
    let msg
    if (sm >= STD_COIN_REST_START_MIN) {
      msg = `签到开始时间（${fmtMinOfDay(sm)}）处于 23:10 后静默段，普通版刷金币当日暂停，请将签到时间设在 23:10 前`
    } else if (stdCoinRestWindow(now)) {
      msg = `23:10–24:00 静默保护时段：不执行新任务，明日签到时间（${fmtMinOfDay(sm)}）开始后恢复`
    } else {
      msg = `未到今日签到开始时间（${fmtMinOfDay(sm)}，跟随每日签到时间设置），暂不执行金币任务`
    }
    state.lastMsg = msg
    state.lastRunAt = now
    state.nextCheckAt = sm < STD_COIN_REST_START_MIN ? nextDayStartAt(sm, now) : Number(state.nextCheckAt) || (now + 3600 * 1000)
    return { state, calls: 0, gained: 0, message: msg }
  }

  const useSimClock = typeof sleepImpl === 'function'
  let vNow = Number(now)
  const ctx = {
    token,
    userid: String(userid),
    now: () => (useSimClock ? vNow : Date.now()),
    fetchImpl,
    trackCalls: (n = 1) => { calls += Number(n) || 0 },
  }
  let calls = 0
  ctx.trackCalls = (n = 1) => { calls += Number(n) || 0 }
  const maxBudget = Math.max(6, Math.min(45, Number(maxCalls) || 30))
  const left = () => Math.max(0, maxBudget - calls)
  const startDayBj = bjParts(now).ymd
  const stillAllowed = () => stdCoinWindowAllowed(ctx.now(), sm) && bjParts(ctx.now()).ymd === startDayBj

  const briefSleep = async (ms = 800) => {
    const d = Math.max(0, Number(ms) || 0)
    if (useSimClock) {
      await sleepImpl(d)
      vNow += d
    } else if (d > 0) {
      await new Promise((resolve) => setTimeout(resolve, d))
    }
  }

  const notes = []
  const startEarned = Number(state.earnedToday || 0)
  const earnDelta = (coins, label, note, cat = 'task') => {
    const c = Math.max(0, Number(coins) || 0)
    if (c <= 0) return
    state.earnedToday += c
    if (cat === 'sign') state.earnStats.sign += c
    else if (cat === 'chest') state.earnStats.chest += c
    else if (cat === 'meal') state.earnStats.meal += c
    else if (cat === 'task') state.earnStats.task += c
    // 拿到真实金币说明未处于风控限制：清零分级冷静标记
    state.riskStrikes = 0
    state.riskPauseUntil = 0
    state.riskCode = 0
    pushRound(state, ctx.now(), label, c, note || label, source)
  }
  // 命中验证码/滑块类风控信号：登记连续次数并写分级冷静期；返回是否命中
  const noteRiskControl = (errcode, errorText) => {
    if (!isRiskControlSignal(errcode, errorText)) return false
    const strikes = (Number(state.riskStrikes) || 0) + 1
    state.riskStrikes = strikes
    const backoffMs = STD_COIN_RISK_BACKOFF_MS[Math.min(strikes - 1, STD_COIN_RISK_BACKOFF_MS.length - 1)]
    state.riskPauseUntil = ctx.now() + backoffMs
    state.riskCode = Number(errcode) || 0
    return true
  }
  // 命中风控后本批立即停止后续写提交（只读对账仍允许），冷静期内自动批次不再唤醒写任务
  let riskStopWrites = false
  const inRiskCooling = () => !manual && Number(state.riskPauseUntil || 0) > ctx.now()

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

  const balStart = await fetchBal()
  if (balStart != null) state.balance = balStart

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
          const prof = it.profile || {}
          map[tid] = {
            done: Number(stt.done_count || 0) || 0,
            max: Number(stt.max_done_count || 0) || 0,
            stState: stt.state,
            isShow: stt.is_show !== false,
            awardCoins: Number(prof.award_coins || 0) || 0,
            perAwardStr: String(prof.per_award_str || ''),
            perDurationStr: String(prof.per_duration_str || ''),
          }
        }
        return map
      }
    } catch {}
    return null
  }
  const platTasks = (await loadPlatTasks()) || {}

  // 对比上次平台 done 快照：识别用户在 App 里新完成的次数，一旦增长立即无视软退避去领取
  const progressedIds = new Set()
  for (const k of Object.keys(platTasks)) {
    const curDone = Number(platTasks[k].done) || 0
    if (state.taskPlatDone[k] != null && curDone > Number(state.taskPlatDone[k])) progressedIds.add(Number(k))
    state.taskPlatDone[k] = curDone
  }
  // 平台已满（只读接口确认）的任务清理软退避，且恢复宝箱非 exhaust 标记仅由平台满额决定
  for (const k of Object.keys(platTasks)) {
    const pt = platTasks[k]
    if (pt.max > 0 && pt.done >= pt.max) delete state.taskRetryAt[k]
  }

  const manual = source === 'manual'
  let stoppedByWindow = false
  let budgetHit = false

  try {
    // 1) 签到：只读 /task/sign_state 核实，未签才写 /task/signon
    if (!state.signonTried && left() >= 1 && stillAllowed()) {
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
      } else if ((manual || ctx.now() >= Number(state.signonNextAt || 0)) && left() >= 1) {
        if (!stillAllowed()) { stoppedByWindow = true }
        else {
          const ts = Math.floor(ctx.now() / 1000)
          const raw = await stdCoinRequest(ctx, '/task/signon', {
            params: { source: '5', clienttime: String(ts) },
            body: { code: String(today).replace(/-/g, '') },
          })
          const coins = okBody(raw) ? Math.floor(Number(raw.data && raw.data.awards && raw.data.awards.coins || 0)) || 0 : 0
          if (coins > 0) {
            state.signonTried = true
            state.signon = coins
            state.signonNextAt = 0
            earnDelta(coins, '普通版金币签到', `签到到账 +${coins} 金币`, 'sign')
            notes.push(`签到 +${coins}`)
          } else {
            const msg = errText(raw) || `errcode ${errCode(raw)}`
            if (okBody(raw) || /已领|已签|领取过|重复/.test(msg)) {
              state.signonTried = true
              notes.push('签到已确认（平台已受理或已签）')
            } else {
              if (noteRiskControl(errCode(raw), msg)) {
                state.signonNextAt = state.riskPauseUntil
                riskStopWrites = true
                notes.push(`签到疑似触发风控验证（${msg}），第 ${state.riskStrikes} 级保护至 ${fmtHm(state.riskPauseUntil)}`)
              } else {
                state.signonNextAt = ctx.now() + (isStdTempBusy(errCode(raw), msg) ? 20 : 30) * 60 * 1000
                notes.push(`签到未完成（${msg}，退避后重试）`)
                if (isGlobalRateLimit(errCode(raw), msg)) state.earnPauseUntil = ctx.now() + 10 * 60 * 1000
              }
            }
          }
        }
      }
      await briefSleep(700)
    }

    // 2) 宝箱 1105：同步平台真实 done/max；可领时单批最多连续领 10 个，冷却时精确到 nextAt 唤醒
    if (platTasks[STD_COIN_CHEST_TASKID]) {
      const pc = platTasks[STD_COIN_CHEST_TASKID]
      state.chest.count = Number(pc.done) || 0
      state.chest.max = Number(pc.max) || 50
      if (pc.max > 0 && pc.done >= pc.max) state.chest.exhausted = true
      else state.chest.exhausted = false
    }

    const CHEST_BATCH_MAX = 10
    const RESERVE_AFTER_CHEST = 8 // 给餐补/抽奖/日常任务预留至少 8 次子请求
    let chestBatchCount = 0
    let chestInfoChecked = false
    while (
      !stoppedByWindow &&
      !riskStopWrites &&
      !inRiskCooling() &&
      !state.chest.exhausted &&
      state.chest.count < state.chest.max &&
      left() > RESERVE_AFTER_CHEST &&
      chestBatchCount < CHEST_BATCH_MAX &&
      Number(state.earnPauseUntil || 0) <= ctx.now()
    ) {
      if (!stillAllowed()) { stoppedByWindow = true; break }

      // 冷却中（nextAt 在未来）：自动批次直接等 nextAt 到点唤醒，不空发请求；手动执行允许查一次平台最新状态
      if (ctx.now() < state.chest.nextAt) {
        if (!manual) break
        if (chestInfoChecked) break
      }

      // 状态未解锁（!due）或冷却复查：先查一次 /task/info 确认 next_award_time（每批最多查 1 次 info 兜底）
      if ((!state.chest.due || ctx.now() < state.chest.nextAt) && left() > RESERVE_AFTER_CHEST) {
        if (chestInfoChecked) break
        chestInfoChecked = true
        const info = await stdCoinRequest(ctx, '/task/info', { params: { taskid: String(STD_COIN_CHEST_TASKID), source: '5' } })
        if (okBody(info)) {
          const stt = (info.data && info.data.state) || {}
          const done = Number(stt.done_count || 0) || 0
          const max = Number(stt.max_done_count || 50) || 50
          state.chest.count = done
          state.chest.max = max
          if (done >= max) {
            state.chest.exhausted = true
            break
          }
          const nextMs = awardTimeMs(stt.next_award_time, ctx.now())
          if (nextMs > ctx.now() + 15000) {
            state.chest.due = false
            state.chest.nextAt = Math.max(ctx.now() + 30 * 1000, nextMs - 10 * 1000)
            await briefSleep(600)
            break // 仍在平台冷却期，等 nextAt 到点唤醒
          }
          state.chest.due = true
          state.chest.nextAt = ctx.now()
        } else {
          state.chest.due = false
          state.chest.nextAt = ctx.now() + 15 * 60 * 1000
          if (isGlobalRateLimit(errCode(info), errText(info))) state.earnPauseUntil = ctx.now() + 10 * 60 * 1000
          await briefSleep(600)
          break
        }
      }

      if (state.chest.due && ctx.now() >= state.chest.nextAt && left() > RESERVE_AFTER_CHEST) {
        if (!stillAllowed()) { stoppedByWindow = true; break }
        const r = await coinSubmit(ctx, STD_COIN_CHEST_TASKID)
        chestBatchCount += 1
        if (r.ok && r.coins > 0) {
          state.chest.due = true
          state.chest.count = Math.max(state.chest.count + 1, Number(r.done) || 0) // 只增不减防滞后回退，下一轮只读列表再精确对齐
          if (r.max > 0) state.chest.max = r.max
          if (r.max > 0 && state.chest.count >= r.max) {
            state.chest.exhausted = true
            state.chest.nextAt = 0
          }
          earnDelta(r.coins, `宝箱 1105（第 ${state.chest.count} 次）`, `宝箱到账 +${r.coins}，今日宝箱第 ${state.chest.count} 次`, 'chest')
          notes.push(`宝箱 +${r.coins}`)
          const nextMs = awardTimeMs(r.nextAwardTime, ctx.now())
          if (!state.chest.exhausted && nextMs > ctx.now() + 15000) {
            // 平台明确给出下一次冷却时间：精确到冷却点唤醒，不原地等待
            state.chest.nextAt = Math.max(ctx.now() + 30 * 1000, nextMs - 10 * 1000)
            await briefSleep(700)
            break
          }
          state.chest.nextAt = ctx.now() // 无冷却：紧接下一个真实间隔后继续领
        } else {
          state.chest.due = false
          if (noteRiskControl(r.errcode, r.error)) {
            state.chest.nextAt = state.riskPauseUntil
            riskStopWrites = true
            notes.push(`宝箱疑似风控验证，第 ${state.riskStrikes} 级保护至 ${fmtHm(state.riskPauseUntil)}`)
          } else {
            // 未发币不判死：写 15 分钟单任务复检点，由下次只读列表对齐
            state.chest.nextAt = ctx.now() + STD_COIN_RECHECK_MS
            if (isGlobalRateLimit(r.errcode, r.error)) state.earnPauseUntil = ctx.now() + 10 * 60 * 1000
            notes.push(`宝箱暂未领（${r.error || r.errcode}），稍后复检`)
          }
          await briefSleep(600)
          break
        }
        await briefSleep(800)
      } else {
        break
      }
    }
    if (!state.chest.exhausted && state.chest.count < state.chest.max && left() <= RESERVE_AFTER_CHEST && !stoppedByWindow) {
      budgetHit = true // 本波预算留给其它任务，宝箱剩余额度排到下次唤醒
    }

    // 3) 餐补 1108：未满 4 餐才查；手动执行不受 meals.nextAt 软间隔限制
    if (!riskStopWrites && !inRiskCooling() && !state.meals.exhausted && state.meals.ids.length < MEAL_MAX && (manual || ctx.now() >= state.meals.nextAt) && left() >= 2 && !stoppedByWindow) {
      if (!stillAllowed()) stoppedByWindow = true
      else {
        const info = await stdCoinRequest(ctx, '/task/info', { params: { taskid: String(STD_COIN_MEAL_TASKID), source: '5' } })
        state.meals.nextAt = ctx.now() + 15 * 60 * 1000
        state.meals.lastOpenMealPending = false
        if (okBody(info)) {
          const list = Array.isArray(info.data && info.data.state && info.data.state.meals) ? info.data.state.meals : []
          for (const m of list) {
            if (Number(m.state) === 1 && !state.meals.ids.includes(Number(m.id))) state.meals.ids.push(Number(m.id))
          }
          const allMealsClaimed = list.length >= MEAL_MAX && list.every((m) => Number(m.state) === 1)
          if (allMealsClaimed || state.meals.ids.length >= MEAL_MAX) {
            state.meals.exhausted = true
            state.meals.lastOpenMealPending = false
          } else {
            const target = list.find((m) => Number(m.state) === 0 && !state.meals.ids.includes(Number(m.id)))
            if (target && left() >= 1 && Number(state.earnPauseUntil || 0) <= ctx.now() && stillAllowed()) {
              const r = await coinSubmit(ctx, STD_COIN_MEAL_TASKID, { mealId: target.id })
              const mName = target.name || `餐补 ${target.id}`
              if (r.ok && r.coins > 0) {
                if (!state.meals.ids.includes(Number(target.id))) state.meals.ids.push(Number(target.id))
                earnDelta(r.coins, `吃饭补贴 ${mName}`, `吃饭补贴「${mName}」到账 +${r.coins}（今日已领 ${state.meals.ids.length}/4 餐）`, 'meal')
                notes.push(`餐补 +${r.coins}`)
                if (state.meals.ids.length >= MEAL_MAX) state.meals.exhausted = true
              } else {
                // 已发起过 submit 但失败：清 pending 防原地死磕，由 meals.nextAt（15 分钟）复检
                if (noteRiskControl(r.errcode, r.error)) {
                  state.meals.nextAt = state.riskPauseUntil
                  riskStopWrites = true
                  notes.push(`餐补疑似风控验证，第 ${state.riskStrikes} 级保护至 ${fmtHm(state.riskPauseUntil)}`)
                } else {
                  state.meals.nextAt = ctx.now() + 15 * 60 * 1000
                  if (isGlobalRateLimit(r.errcode, r.error)) state.earnPauseUntil = ctx.now() + 10 * 60 * 1000
                  notes.push(`餐补暂未领（${r.error || r.errcode}）`)
                }
              }
            } else if (target && left() < 1) {
              state.meals.lastOpenMealPending = true // 纯预算不足未提交，保留待下批优先处理
              budgetHit = true
            }
          }
        } else if (isGlobalRateLimit(errCode(info), errText(info))) {
          state.earnPauseUntil = ctx.now() + 10 * 60 * 1000
        }
        await briefSleep(700)
      }
    }

    // 4) 抽奖 1107：只读 /lottery/info + 平台 done/max 确认未满才 exchange + submit
    const lotState = platTasks[1107]
    const lotRetryOk = manual || progressedIds.has(1107) || Number(state.taskRetryAt[1107] || 0) <= ctx.now()
    if (!stoppedByWindow && !riskStopWrites && !inRiskCooling() && lotState && lotState.done < lotState.max && lotRetryOk && left() >= 3 && Number(state.earnPauseUntil || 0) <= ctx.now()) {
      let canDraw = true
      try {
        const li = await stdCoinRequest(ctx, '/lottery/info', { params: { source: '5' } })
        const stt = (li && li.data && li.data.state) || {}
        const lDone = Number(stt.done_count || 0)
        const lMax = Number(stt.max_done_count || 10)
        if (lMax > 0 && lDone >= lMax) canDraw = false
      } catch {}
      if (canDraw && left() >= 2 && stillAllowed()) {
        const ex = await stdCoinRequest(ctx, '/lottery/exchange', { params: { source: '5' }, body: { way: 'ad' } })
        if (okBody(ex)) {
          if (left() >= 1 && stillAllowed()) {
            const r = await coinSubmit(ctx, 1107)
            if (r.ok && r.coins > 0) {
              state.taskCounts[1107] = Number(state.taskCounts[1107] || 0) + 1
              if (platTasks[1107]) {
                platTasks[1107].done += 1
                state.taskPlatDone[1107] = platTasks[1107].done
              }
              delete state.taskRetryAt[1107]
              earnDelta(r.coins, '抽奖活动', `抽奖入账 +${r.coins} 金币`, 'task')
              notes.push(`抽奖 +${r.coins}`)
            } else {
              if (noteRiskControl(r.errcode, r.error)) {
                state.taskRetryAt[1107] = state.riskPauseUntil
                riskStopWrites = true
              } else {
                state.taskRetryAt[1107] = ctx.now() + STD_COIN_RECHECK_MS
                if (isGlobalRateLimit(r.errcode, r.error)) state.earnPauseUntil = ctx.now() + 10 * 60 * 1000
              }
            }
          }
        } else {
          if (noteRiskControl(errCode(ex), errText(ex))) {
            state.taskRetryAt[1107] = state.riskPauseUntil
            riskStopWrites = true
          } else {
            state.taskRetryAt[1107] = ctx.now() + STD_COIN_RECHECK_MS
            if (isGlobalRateLimit(errCode(ex), errText(ex))) state.earnPauseUntil = ctx.now() + 10 * 60 * 1000
          }
        }
        await briefSleep(700)
      }
    }

    // 5) 白名单日常任务：平台 done < max 即允许尝试（不看 isShow，防隐藏任务漏领）；单任务失败只退避自身。
    // 防饿死排序：45 次数多（上限 50）、单次收益小，放到最后吃剩余预算；1123（实测单次 1000 金币）等高价值小次数任务优先跑，
    // 避免 45 一直成功不退避、每轮把预算吃光导致 1123/2103/1139 长期排不上被跳过。
    let rateLimitedAll = false
    const priorityRank = (id) => (id === 45 ? 100 : VERIFIED_TASK_IDS.indexOf(id))
    // 组 0（最优先）：软退避刚到期或平台进度刚增长的任务（先清到期欠账，承诺退避到点必复检）；
    // 组 1：今日还没尝试过的任务（小次数高价值在前、45 在后）；组 2：其它按最久未尝试优先
    const groupOf = (id) => {
      const retry = Number(state.taskRetryAt[id] || 0)
      if (progressedIds.has(id) || (retry > 0 && retry <= ctx.now())) return 0
      return Number(state.taskLastTryAt[id] || 0) === 0 ? 1 : 2
    }
    const orderedTasks = [...VERIFIED_TASKS].sort((a, b) => {
      const ga = groupOf(a.id)
      const gb = groupOf(b.id)
      if (ga !== gb) return ga - gb
      const la = Number(state.taskLastTryAt[a.id] || 0)
      const lb = Number(state.taskLastTryAt[b.id] || 0)
      if (la !== lb) return la - lb
      return priorityRank(a.id) - priorityRank(b.id)
    })
    for (const task of orderedTasks) {
      if (stoppedByWindow || rateLimitedAll || riskStopWrites) break
      if (inRiskCooling()) { budgetHit = false; break } // 自动批次在风控冷静期内只读对齐进度、不发写提交
      if (Number(state.earnPauseUntil || 0) > ctx.now()) { budgetHit = true; break }
      const taskid = task.id
      const pst = platTasks[taskid]
      if (!pst) continue // 平台未下发该任务不盲撞
      const effectiveMax = Number(pst.max) > 0 ? Number(pst.max) : Number(pst.done) + 1 // 平台 max 字段缺失(<=0)时允许试 1 次，绝不因字段异常漏币
      if (Number(pst.max) > 0 && pst.done >= effectiveMax) {
        delete state.taskRetryAt[taskid]
        continue
      }
      // 平台进度刚有增长（用户 App 新做的次数）或手动执行：无视软退避立即领取
      const bypassSoftRetry = manual || progressedIds.has(taskid)
      if (!bypassSoftRetry && Number(state.taskRetryAt[taskid] || 0) > ctx.now()) continue

      let attempts = 0
      let notifySubscribed = false
      const maxAttemptsPerTask = taskid === 45 ? 25 : (taskid === 1129 ? 9 : 8)
      while (pst.done < effectiveMax && attempts < maxAttemptsPerTask) {
        if (!stillAllowed()) { stoppedByWindow = true; break }
        if (Number(state.earnPauseUntil || 0) > ctx.now()) { budgetHit = true; break }
        if (left() < 1) { budgetHit = true; break } // 还有可做次数但预算耗尽 -> 保持未完成，下批优先续跑

        // 1117 打开奖励提醒：原生领取前先开启 type=0 奖励提醒订阅开关，服务端才发放一次性 +100
        if (taskid === 1117 && !notifySubscribed) {
          notifySubscribed = true
          const subRes = await stdCoinRequest(ctx, '/user/subscribe', {
            method: 'POST', params: { source: '5' }, body: { type: 0, status: 1 },
          })
          if (noteRiskControl(errCode(subRes), errText(subRes))) {
            state.taskRetryAt[taskid] = state.riskPauseUntil
            riskStopWrites = true
            break
          }
          if (left() < 1) { budgetHit = true; break }
        }

        attempts += 1
        state.taskLastTryAt[taskid] = ctx.now()
        const submitOpts = taskid === 1129
          ? buildListen1129(ctx.userid, pst, pst.done, ctx.now())
          : (STD_COIN_NEW_TASK_SET.has(taskid) ? { showCoins: Number(pst.awardCoins) || 0 } : {})
        const r = await coinSubmit(ctx, taskid, submitOpts)
        const name = STD_COIN_TASK_NAMES[taskid] || `任务 ${taskid}`
        if (r.ok && r.coins > 0) {
          state.taskCounts[taskid] = Number(state.taskCounts[taskid] || 0) + 1
          earnDelta(r.coins, name, `${name} 入账 +${r.coins} 金币`, 'task')
          notes.push(`${name} +${r.coins}`)
          delete state.taskRetryAt[taskid]
          if (r.done > pst.done) pst.done = r.done
          else pst.done += 1
          state.taskPlatDone[taskid] = pst.done
          if (r.max > pst.max) pst.max = r.max
        } else {
          // 不凭猜测错误码判满：普通失败只写 15 分钟单任务软退避；风控验证走账号分级冷静期并停止本批后续写请求
          if (noteRiskControl(r.errcode, r.error)) {
            state.taskRetryAt[taskid] = state.riskPauseUntil
            riskStopWrites = true
            notes.push(`${name} 疑似风控验证，第 ${state.riskStrikes} 级保护至 ${fmtHm(state.riskPauseUntil)}，已暂停后续写提交`)
          } else {
            state.taskRetryAt[taskid] = ctx.now() + STD_COIN_RECHECK_MS
            if (isGlobalRateLimit(r.errcode, r.error)) {
              state.earnPauseUntil = ctx.now() + 10 * 60 * 1000
              notes.push(`${name} 触发平台限频，全局限频冷却 10 分钟后恢复`)
              rateLimitedAll = true
            } else {
              notes.push(`${name} 暂未发币（${r.error || r.errcode}），15 分钟后复检该任务`)
            }
          }
          break
        }
        await briefSleep(1200)
      }
      // 达到单批上限或预算耗尽但平台仍有剩余次数 -> 交由 computeNextRunAt 安排短间隔续跑
      if (!stoppedByWindow && !rateLimitedAll && !riskStopWrites && !inRiskCooling() && pst.done < effectiveMax && attempts >= maxAttemptsPerTask) budgetHit = true
    }

    // 6) 跨窗口刹车：23:10 静默或跨天后立即收尾，不再发任何上游请求（含收尾余额查询）
    if (stoppedByWindow) {
      state.phase = 'running'
      state.lastDoneAt = state.lastDoneAt || 0
      state.nextCheckAt = nextDayStartAt(sm, ctx.now())
      state.lastRunAt = ctx.now()
      state.lastBalDelta = balStart != null ? 0 : state.lastBalDelta
      notes.push(`已到 23:10 静默或跨天边界，剩余任务顺延至明日签到时间（${fmtMinOfDay(sm)}）继续`)
      state.lastMsg = (notes.length > 3 ? [...notes.slice(0, 2), notes[notes.length - 1]] : notes).join('；')
      return { state, calls, gained: Math.max(0, state.earnedToday - startEarned), message: state.lastMsg }
    }

    // 收尾端到端对账：读取平台真实余额计算单轮真实增量（子请求最多 maxBudget+1 <= 46，远低于平台 50 上限）
    const balEnd = await fetchBal()
    if (balEnd != null) {
      state.balance = balEnd
      state.lastBalDelta = balStart != null ? (balEnd - balStart) : 0
    }

    const endNow = ctx.now()
    const sched = computeNextRunAt(state, sm, endNow, platTasks, {
      platLoaded: Boolean(platTasks && Object.keys(platTasks).length),
      budgetHit,
    })
    state.phase = sched.allDoneToday ? 'done' : 'running'
    state.nextCheckAt = sched.nextCheckAt
    if (sched.allDoneToday) state.lastDoneAt = endNow
    state.lastRunAt = endNow

    const nextBjHm = fmtHm(state.nextCheckAt)
    const inRiskCool = !sched.allDoneToday && Number(state.riskPauseUntil || 0) > endNow
    const tail = sched.allDoneToday
      ? `今日已全部领满，明日 ${nextBjHm} 继续`
      : inRiskCool
        ? `疑似风控保护中，${fmtHm(state.riskPauseUntil)} 再试（第 ${state.riskStrikes} 级）`
        : `下次 ${nextBjHm} 自动继续`
    notes.push(tail)
    const briefNotes = notes.length > 4 ? [...notes.slice(0, 2), notes[notes.length - 2], notes[notes.length - 1]] : notes
    state.lastMsg = inRiskCool ? tail : (briefNotes.length ? briefNotes.join('；') : tail)
    return { state, calls, gained: Math.max(0, state.earnedToday - startEarned), message: state.lastMsg }
  } catch (e) {
    const msg = (e && e.message) || String(e)
    const endNow = ctx.now()
    state.lastMsg = `普通版刷金币请求异常：${/timeout|aborted/i.test(msg) ? '接口超时，15 分钟后重试' : msg}`
    pushRound(state, endNow, '普通版刷金币异常', 0, state.lastMsg, source)
    state.lastRunAt = endNow
    state.phase = 'running'
    // 异常不判死任务，给一个 15 分钟后的复检点，下轮仍先走只读平台列表核实
    state.nextCheckAt = fitToWindow(endNow + STD_COIN_RECHECK_MS, sm, endNow)
    return { state, calls, gained: Math.max(0, state.earnedToday - startEarned), message: state.lastMsg }
  }
}

