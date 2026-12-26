/**
 * phi-plugin for DeepSeek Harness
 *
 * 入口职责很薄：把 DSH 的 Host 能力接成 phi-plugin 的平台适配器，
 * 然后把「一段命令文本」当成一条虚拟聊天消息交给原项目的 app 分发器，
 * 最后把 app 产生的文本 / 渲染图整理成工具输出。
 *
 * 业务逻辑、模板与美术资源全部沿用上游 phi-plugin（ISC 协议）。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import Schema from '@deepseek-ai/schemastery'

import { setPlatformAdapter } from './components/platform/state.js'
import {
    bindSink,
    collectPayload,
    createDshAdapter,
    createEvent,
    readLogRing,
    setCurrentSink,
} from './components/platform/dsh.js'
import { dataPath, pluginRoot } from './model/filesystem/path.js'

export const name = 'phi-plugin-dsh'

/** 每个 ESM 模块实例一个 tag：用来判断插件热重载是否真的换了一份模块。 */
const BUILD_STAMP = 'build-2026-12-26T15:33-upstream-data'
const MODULE_TAG = crypto.randomUUID()
/** 渲染会话的归属标记：池子只有一个，重载时用来收走上一轮的会话。 */
const POOL_OWNER_KEY = Symbol.for('phi-plugin-dsh.pool-owner')
const TAG_KEY = Symbol.for('phi-plugin-dsh.module-tags')
if (!globalThis[TAG_KEY]) globalThis[TAG_KEY] = new Set()
globalThis[TAG_KEY].add(MODULE_TAG)

export const inject = ['tools']

export const Config = Schema.object({
    chromiumPath: Schema.string()
        .description('Chromium / Edge 可执行文件路径，留空则自动探测本机 Edge / Chrome。')
        .default(''),
    botName: Schema.string().description('在渲染图页脚与 @ 提示中显示的机器人名称。').default('phi-plugin'),
    userId: Schema.string()
        .description('默认虚拟用户 ID，用于绑定存档、别名等按用户存储的数据；留空则按会话区分。')
        .default(''),
    maxImages: Schema.number().description('单次回复最多附带的图片数量。').min(1).max(20).default(9),
    defaultGroupId: Schema.string()
        .description('默认虚拟群 ID：猜曲绘 / 猜字母 / 猜RKS 等群聊玩法需要群上下文，留空表示按私聊处理。')
        .default('dsh-room'),
    timeoutMs: Schema.number().description('单条命令的渲染 / 处理超时（毫秒）。').min(5000).max(600000).default(120000),
    replyWindowMs: Schema.number()
        .description('等待指令回复的最长时间（毫秒）；猜曲绘 / 开字母这类整局玩法一开始出结果就返回，其余留在后台。')
        .min(2000)
        .max(300000)
        .default(30000),
    bridgeToken: Schema.string()
        .description('QQ 桥接调用本地 HTTP 接口时使用的共享令牌；留空则读取 data/bridge-token.txt（首次自动生成）。')
        .default(''),
    bridgePath: Schema.string().description('QQ 桥接接口的路径前缀。').default('/phi-bridge'),
})

const VERSION = '1.0.2'

/** @type {{instances: any[], routes: {instance: any, fnc: string, reg: RegExp}[], logger: any, games?: any} | null} */
let runtimeState = null
/** @type {Promise<any> | null} */
let loading = null

/** @type {Record<string, any>} */
let pluginConfig = {}

const DEFAULT_CHROMIUM_CANDIDATES = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
]

/** @returns {string} */
function detectChromium() {
    const configured = String(pluginConfig.chromiumPath || '').trim()
    if (configured) return configured
    for (const candidate of DEFAULT_CHROMIUM_CANDIDATES) {
        if (fs.existsSync(candidate)) return candidate
    }
    return ''
}

/** 渲染与业务日志：默认只输出 warn / error，避免刷屏。 */
const logger = {
    mark: (...args) => console.log('[phi-plugin]', ...args),
    info: (...args) => console.log('[phi-plugin]', ...args),
    warn: (...args) => console.warn('[phi-plugin]', ...args),
    error: (...args) => console.error('[phi-plugin]', ...args),
    debug: () => { },
    green: text => text,
    red: text => text,
}

/** 业务数据与临时目录，交给 phi-plugin 自己的路径约定。 */
function ensureDirectories() {
    for (const dir of [
        path.join(pluginRoot, 'temp'),
        path.join(dataPath, 'pluginData'),
        path.join(dataPath, 'saveData'),
        path.join(dataPath, 'apiSaveData'),
        path.join(dataPath, 'otherData'),
        path.join(pluginRoot, 'config', 'config'),
    ]) {
        try {
            fs.mkdirSync(dir, { recursive: true })
        } catch (error) {
            logger.warn(`创建目录失败：${dir}`, error)
        }
    }
}

/**
 * 加载上游 runtime：必须先注入平台适配器，`components/platform/index.js`
 * 才不会回落到 Yunzai 默认实现。
 */
async function loadRuntime() {
    ensureDirectories()

    const adapter = createDshAdapter({
        rootPath: pluginRoot,
        botName: pluginConfig.botName || 'phi-plugin',
        chromiumPath: detectChromium(),
        version: VERSION,
        logger,
        puppeteerIdle: 600000,
        puppeteerTimeout: Number(pluginConfig.timeoutMs) || 120000,
    })
    setPlatformAdapter(adapter)

    // DSH 热重载只会重新 import 插件入口，runtime.js 会被 ESM 缓存留住，
    // 所以每次重载都换一个 URL，让 runtime 和 apps/*.js 拿到新代码。
    const { apps } = await import(`./runtime.js?v=${MODULE_TAG}`)

    /** @type {{instance: any, fnc: string, reg: RegExp}[]} */
    const routes = []
    /** @type {any[]} */
    const instances = []
    for (const [key, AppClass] of Object.entries(apps)) {
        if (typeof AppClass !== 'function') {
            logger.warn(`跳过无法识别的 app：${key}`)
            continue
        }
        let instance
        try {
            instance = new AppClass()
        } catch (error) {
            logger.error(`实例化 app 失败：${key}`, error)
            continue
        }
        instance.phiAppKey = key
        instances.push(instance)
        for (const rule of instance.rule || []) {
            if (!rule || typeof instance[rule.fnc] !== 'function') continue
            const reg = rule.reg instanceof RegExp ? rule.reg : new RegExp(rule.reg)
            routes.push({ instance, fnc: rule.fnc, reg })
        }
    }
    // 与 koishi 适配器一致：优先级小的先处理。
    instances.sort((a, b) => (a.priority ?? 5000) - (b.priority ?? 5000))
    routes.sort((a, b) => (a.instance.priority ?? 5000) - (b.instance.priority ?? 5000))

    const { default: Config } = await import('./components/Config.js')
    const cmdhead = String(Config.getUserCfg('config', 'cmdhead') || 'phi')

    /** 猜曲游戏的状态在 apps/guessGame.js 的模块级 gameList 里，桥接需要它来判断是否转发普通消息。 */
    const games = await import(`./apps/guessGame.js?v=${MODULE_TAG}`)

    runtimeState = { instances, routes, logger, cmdhead, games }
    logger.mark(`已载入 ${instances.length} 个 app、${routes.length} 条规则，命令头：${cmdhead}`)
    return runtimeState
}

/** @returns {Promise<any>} */
function ensureRuntime() {
    if (runtimeState) return Promise.resolve(runtimeState)
    loading ??= loadRuntime().catch(error => {
        loading = null
        throw error
    })
    return loading
}

/**
 * 后台预热渲染器：启动浏览器通常要 0.5~1 秒，把它挪到插件载入后的空闲时间，
 * 群友发来的第一条指令就不用再等这一次冷启动。
 */
function warmUpRenderer() {
    const task = (async () => {
        const { default: rendererPool } = await import('./model/render/picmodle.js')
        const started = Date.now()
        // 接管渲染会话：重载后池子可能属于上一轮实例（甚至已经被关掉）。
        const previousOwner = globalThis[POOL_OWNER_KEY]
        if (previousOwner && previousOwner !== MODULE_TAG) {
            await rendererPool.endSession?.(previousOwner).catch(() => { })
        }
        await rendererPool.beginSession?.(MODULE_TAG)
        globalThis[POOL_OWNER_KEY] = MODULE_TAG
        const ok = await rendererPool.warmUp?.()
        runtimeState?.logger?.mark?.(ok
            ? `渲染器预热完成（${Date.now() - started}ms）`
            : '渲染器预热跳过')
    })().catch(error => {
        runtimeState?.logger?.warn?.(`渲染器预热失败：${error?.message ?? error}`)
    })
    task.unref?.()
    return task
}

/**
 * 单趟分发：先处理等待态（多曲选择等），再按优先级匹配正则规则。
 * @param {any} e
 * @param {any} state
 */
async function dispatchOnce(e, state) {
    for (const instance of state.instances) {
        const context = instance.getKoishiContext?.(e)
        if (!context || typeof instance[context.name] !== 'function') continue
        instance.e = e
        // 处理函数可能一挂就是几分钟（猜曲绘整局循环），先把「谁接的」记下来，
        // 这样即使调用方等不及先返回，也能知道这条指令确实被消费了。
        state.handledBy = `${instance.name}.${context.name}`
        const before = state.sink ? state.sink.length : 0
        const result = await instance[context.name](e)
        if (result !== false) return { consumed: true, handledBy: state.handledBy }
        // return false 但已经回过消息（猜错 / 提示），同样算被消费，不能再补一句「没有匹配到指令」。
        if (state.sink && state.sink.length > before) return { consumed: true, handledBy: state.handledBy }
    }
    for (const route of state.routes) {
        route.reg.lastIndex = 0
        if (!route.reg.test(e.msg)) continue
        route.instance.e = e
        state.handledBy = `${route.instance.name}.${route.fnc}`
        const before = state.sink ? state.sink.length : 0
        const result = await route.instance[route.fnc](e)
        if (result !== false) return { consumed: true, handledBy: state.handledBy }
        if (state.sink && state.sink.length > before) return { consumed: true, handledBy: state.handledBy }
    }
    return { consumed: false, handledBy: '' }
}

/**
 * 上游所有指令都以「命令头」开头（默认 phi，#phi b19 / /phi help）。
 * 用户习惯直接发 "#b19"，这里自动补一次命令头再试，避免误判为未命中。
 * @param {any} e
 */
async function dispatch(e) {
    const state = await ensureRuntime()
    const first = await dispatchOnce(e, state)
    if (first.consumed) return first

    const bare = e.msg.replace(/^[#/]\s*/, '')
    const head = state.cmdhead
    if (head && bare && !bare.toLowerCase().startsWith(head.toLowerCase())) {
        const alt = `#${head} ${bare}`
        e.msg = alt
        e.text = alt
        const second = await dispatchOnce(e, state)
        if (second.consumed) return second
    }
    return first
}

/**
 * 把 sink 中的图片条目转成 DSH 附件。
 * @param {any[]} entries
 * @param {number} limit
 */
async function materializeImages(entries, limit) {
    const images = entries.filter(entry => entry.type === 'image')
    const notes = []
    /** @type {any[]} */
    const refs = []
    for (const [index, image] of images.entries()) {
        if (refs.length >= limit) {
            notes.push(`（本次回复共 ${images.length} 张图片，按设置仅展示前 ${limit} 张）`)
            break
        }
        try {
            const buffer = await readImageBuffer(image)
            if (!buffer || !buffer.length) continue
            const ref = await getAttachments().saveImage({
                data: new Uint8Array(buffer),
                mediaType: detectMediaType(buffer),
                name: `phi-${Date.now()}-${index}`,
            })
            refs.push(ref)
        } catch (error) {
            logger.warn('图片转存失败', error)
            notes.push('（有 1 张图片转存失败）')
        }
    }
    return { refs, notes }
}

/** @param {any} image */
async function readImageBuffer(image) {
    if (image.buffer) return image.buffer
    if (image.file) {
        if (!fs.existsSync(image.file)) throw new Error(`图片文件不存在：${image.file}`)
        return await fs.promises.readFile(image.file)
    }
    if (image.url) {
        const response = await fetch(image.url, { signal: AbortSignal.timeout(20000) })
        if (!response.ok) throw new Error(`图片下载失败：HTTP ${response.status}`)
        return Buffer.from(await response.arrayBuffer())
    }
    return null
}

/** @param {Buffer} buffer */
function detectMediaType(buffer) {
    if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
    if (buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png'
    if (buffer.length > 12 && buffer.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
    if (buffer.length > 6 && buffer.slice(0, 3).toString('ascii') === 'GIF') return 'image/gif'
    return 'image/png'
}

/** @type {any} */
let attachmentsService

function getAttachments() {
    if (!attachmentsService) throw new Error('attachments 服务不可用')
    return attachmentsService
}

/**
 * 这个会话现在是否在等用户的普通消息（猜曲答案、多曲选择编号等）。
 * QQ 桥接用它决定：没带命令头的消息要不要转给插件，而不是丢给模型。
 * @param {{userId?: string, groupId?: string}} input
 * @returns {Promise<{active: boolean, game: string}>}
 */
/**
 * 渲染池自检信息（排障用）：槽位是不是被占死、池子是不是已经关闭。
 * @returns {Promise<Record<string, unknown>>}
 */
async function describeRendererPool() {
    try {
        const { default: pool } = await import('./model/render/picmodle.js')
        return {
            shuttingDown: Boolean(pool.shuttingDown),
            slots: pool.puppeteer?.length ?? -1,
            idle: pool.idle?.length ?? -1,
            leased: pool.leased?.size ?? -1,
            waiting: pool.waiters?.length ?? -1,
            sessionOwner: pool.sessionOwner ? 'set' : 'none',
        }
    } catch (error) {
        return { error: String(error?.message ?? error) }
    }
}

async function checkPhiSession(input) {
    const state = await ensureRuntime()
    const userId = String(input.userId || pluginConfig.userId || 'dsh-user')
    const groupId = input.groupId === null ? '' : String(input.groupId ?? pluginConfig.defaultGroupId ?? '')
    const probe = {
        platform: 'dsh',
        user_id: userId,
        group_id: groupId,
        groupId,
        chatId: groupId || userId,
        chatType: groupId ? 'group' : 'private',
        isGroup: Boolean(groupId),
    }
    // 游戏状态必须问 runtime 载入的那个 phi-games 实例：
    // 猜曲的 gameList 是实例闭包里的模块级变量，从 index.js 再 import 一次会拿到另一份。
    const gamesInstances = state.instances.filter(instance => instance.name === 'phi-games')
    const gamesInstance = gamesInstances[0]
    const game = gamesInstance?.activeGameTypeOf?.(probe) ?? state.games?.activeGameType?.(groupId) ?? ''
    const debug = {
        build: BUILD_STAMP,
        gameInstance: Boolean(gamesInstance),
        gamesCount: gamesInstances.length,
        groupId,
        active: gamesInstances.map(instance => instance.debugGameList?.() ?? {}),
        trace: gamesInstances.map(instance => instance.debugTrace?.() ?? []),
        routeCount: state.routes.length,
        moduleTag: MODULE_TAG,
        moduleTags: [...(globalThis[TAG_KEY] || [])],
        gamesTags: gamesInstances.map(instance => instance.debugTag?.() ?? '?'),
        importedGamesTag: state.games?.debugTag?.() ?? '?',
        instanceNames: state.instances.map(instance => instance.name).filter(n => /game/i.test(String(n))),
        pool: await describeRendererPool(),
        logs: readLogRing(30),
    }
    if (game) return { active: true, game, debug }
    // 除了游戏，还有「多曲选择」这类一次性等待上下文。它偶尔会因为收尾不留神一直挂着，
    // 如果只看有没有上下文，群里之后每条普通消息都会被当成答案吞掉（表现为「无法正常聊天」）。
    // 所以等待上下文只在最近 5 分钟内执行过 phi 指令时才算数，过期就不认。
    const recent = Date.now() - (lastCommandAt.get(sessionKey(userId, groupId)) ?? 0) < 5 * 60 * 1000
    const pending = state.instances.find(instance => instance.hasPendingDshContext?.(probe))
    if (!pending || !recent) return { active: false, game: '', debug }
    return { active: true, game: String(pending.name), debug }
}

/** 会话键：群聊按群、私聊按人。 */
function sessionKey(userId, groupId) {
    return groupId ? `g:${groupId}` : `p:${userId}`
}

/** 最近一次执行 phi 指令的时间，用来给「等待中的上下文」加保质期。 */
const lastCommandAt = new Map()

/** 管理员专用子命令：非管理员调用时上游会直接 return false（群里等于不说话），这里给个明确回应。 */
const ADMIN_ONLY_RE = /^[#＃/／]?\s*(?:phi|pgr|屁股肉)\s+(?:设置|set|ban|unban|allow|del|backup|restore|repu|apiset|auth|tkls|lstk|clearApiData|updateUserToken|updateHistory|updateComment|setApiToken|get)(?=\s|$)/i

/**
 * 执行一条 phi-plugin 指令。
 * @param {{text: string, userId?: string, groupId?: string, userName?: string, admin?: boolean, rawImages?: boolean}} input
 */
async function runPhiCommand(input) {
    const text = String(input.text ?? '').trim()
    if (!input.admin && ADMIN_ONLY_RE.test(text)) {
        return {
            ok: false,
            command: text,
            handledBy: '',
            text: '这条是管理员指令嗷～只有 Bot 管理员能用。查询类指令不带「设置」两个字，例如 /phi b19、/phi song 曲名。',
            images: [],
            rawImages: [],
        }
    }
    const first = await runPhiCommandOnce(input)
    const failed = /渲染失败QAQ|截图返回为空/.test(String(first?.text || '')) && !(first?.images?.length)
    if (!failed) return first
    // Edge 偶发一次截空（尤其刚启动或并发渲染时），重跑一遍基本就正常了。
    // 用户不该看到「渲染失败QAQ」，所以这里在插件内部先重试一次。
    logger.warn(`渲染失败，重试一次：${input.text}`)
    await sleep(800)
    const second = await runPhiCommandOnce(input)
    const improved = (second?.images?.length || 0) > 0 || !/渲染失败QAQ|截图返回为空/.test(String(second?.text || ''))
    return improved ? second : first
}

/**
 * 执行一条 phi-plugin 指令（单次尝试）。
 * @param {{text: string, userId?: string, groupId?: string, userName?: string, admin?: boolean, rawImages?: boolean}} input
 */
async function runPhiCommandOnce(input) {
    const state = await ensureRuntime()
    // 每条指令重新记录「谁接的」，否则会残留上一条指令的结果。
    state.handledBy = ''
    const text = String(input.text ?? '').trim()
    if (!text) return { ok: false, text: '指令不能为空，例如：#help / #b19 曲名 / /phi b19 曲名' }

    const userId = String(input.userId || pluginConfig.userId || 'dsh-user')
    const groupId = input.groupId === null ? '' : String(input.groupId ?? pluginConfig.defaultGroupId ?? '')
    // 记录这次执行，给「等待中的上下文」算保质期（见 checkPhiSession）。
    lastCommandAt.set(sessionKey(userId, groupId), Date.now())
    const sink = []
    const e = createEvent({
        text,
        userId,
        userName: input.userName || 'DSH 用户',
        groupId,
        isGroup: Boolean(groupId),
        // 管理员指令（#phi ban / #phi 设置 / #phi apiset ...）取决于调用方身份：
        // DSH 桌面里是用户本人，QQ 群里则只有 ownerQQ 传入 admin。
        isMaster: Boolean(input.admin),
        sink,
    })
    bindSink(e, sink)
    setCurrentSink(sink)
    // 让 dispatchOnce 能看到「这条指令到底有没有回话」：
    // 上游很多处理器（例如猜曲绘猜错）在回完消息后 return false 表示「没命中下一条」，
    // 如果只看返回值，就会被误判成「没有匹配到指令」。
    state.sink = sink

    let result = { consumed: false, handledBy: '' }
    /** @type {string} */
    let failure = ''
    /** 指令没有在回复窗口内结束（例如猜曲绘 / 猜字母的整局游戏循环会一直等待）。 */
    let background = false
    const grace = Number(pluginConfig.replyWindowMs) || 30000
    const task = dispatch(e)
    try {
        // 多数指令会在处理函数返回后才把消息写进 sink（渲染完成的图片就是这种情况），
        // 少数玩法（开字母 / 猜曲绘）会一直挂到整局结束。所以这里同时看两件事：
        // 处理函数是否已返回；或者已经开始输出、且输出静默了一小段时间 —— 都可以先回给用户。
        const settled = task.then(value => ({ value }), error => { throw error })
        const quiet = waitForQuiet(sink, 1600, 2500)
        const outcome = await Promise.race([
            settled,
            quiet.then(() => null),
            sleep(grace).then(() => null),
        ])
        if (outcome && 'value' in outcome) {
            result = outcome.value
            // 上游有些指令（#phi song / #phi ill / 猜曲绘）把渲染或图片丢在后台异步发送：
            // 处理函数先返回、文字先到，图片过一会儿才写进 sink。
            // 所以只要指令被消费了，就再等一小段静默，确保图片已经落地。
            if (result.consumed) {
                // 已经有图说明本条指令的产物到齐了，再等静默只是白等；
                // 纯文本回复（查无此人、绑定提示等）也不用等——上游要补发图片时
                // 会先丢一句「正在生成图片」，那种情况交给下面的 imageComing 分支去等。
                const hasImage = sink.some(entry => entry && entry.type === 'image')
                const textSoFar = sink.map(entry => String(entry?.text || '')).join('\n')
                const pendingHint = /正在(生成|渲染|查询|计算|下载|更新|绑定)|请稍等|稍等一下|>_<|正在绑定/.test(textSoFar)
                if (!hasImage && (pendingHint || !sink.length)) {
                    const quietMs = input.rawImages ? 600 : 400
                    const minMs = input.rawImages ? 300 : 200
                    await Promise.race([waitForQuiet(sink, quietMs, minMs), sleep(8000)])
                }
            }
        } else {
            background = true
            // 处理函数还没返回（整局游戏循环），但指令已经被某个处理函数接下了。
            if (state.handledBy) result = { consumed: true, handledBy: state.handledBy }
            task.catch(() => { })
        }
    } catch (error) {
        // 上游某些指令会直接抛错（例如未绑定 API Bot 时查询排行榜）。
        // 这里兜住，转成用户能看懂的文本，避免整次工具调用失败。
        failure = error?.message ? String(error.message) : String(error)
        logger.warn(`指令执行出错：${text}`, error)
    } finally {
        setCurrentSink(null)
    }

    const pending = state.instances.find(instance => {
        const context = instance.getKoishiContext?.(e)
        return context && typeof instance[context.name] === 'function'
    })

    // 猜曲绘这类玩法：文字先发、插图后渲染；而且处理函数还挂在游戏循环里不返回。
    // 只要还有等待中的上下文，或者刚发出的文字预告了后面还有图，就再多等一会儿图片。
    // 首次渲染要下载在线曲绘 + 冷启动 Edge，给足 25 秒，否则群里就只看到「本局难度」看不到图。
    const earlyText = sink.map(entry => String(entry?.text || '')).join('\n')
    const imageComing = /开始进行|本局难度|猜曲绘哦|猜字母|翻开字母|猜RKS|正在生成|正在渲染|请稍等/.test(earlyText)
    if (result.consumed && !sink.some(entry => entry && entry.type === 'image') && (pending || imageComing)) {
        await waitForFirstImage(sink, input.rawImages ? 25000 : 15000)
    }

    /** @type {any[]} */
    const entries = []
    collectPayload(sink, entries)
    const texts = entries
        .map(entry => (entry.type === 'text' || entry.type === 'markdown' ? entry.text : ''))
        .filter(Boolean)
    const maxImages = Number(pluginConfig.maxImages) || 9
    // QQ 桥接直接走 HTTP 拿图片本体（它自己负责发到群里），不走 DSH 附件。
    const raw = input.rawImages ? await collectRawImages(sink, maxImages) : { images: [], notes: [] }
    const { refs, notes } = input.rawImages ? { refs: [], notes: raw.notes } : await materializeImages(sink, maxImages)

    const lines = []
    if (texts.length) lines.push(texts.join('\n'))
    if (failure) lines.push(`指令执行出错：${failure}${failureHint(failure)}`)
    if (notes.length) lines.push(notes.join('\n'))
    // 群里还有进行中的小游戏时，用户发的大多是「猜的答案」。猜不中时上游一个字都不回，
    // 这里也不能补「没有匹配到指令」，否则群里每猜一次就多一条噪音。
    const gameActive = groupId ? Boolean(state.games?.hasActiveGame?.(groupId)) : false
    if (!result.consumed && !failure && !background && !gameActive && !texts.length && !refs.length && !raw.images.length) {
        lines.push(`没有匹配到指令：${text}\n发送 "#phi help" 查看全部功能。`)
    }
    if (background && !lines.length) {
        lines.push(`指令已开始执行（${text}），但它在后台继续运行、暂时没有回复。可以再来一条指令查看或结束它。`)
    }
    if (pending) {
        lines.push(`（等待你继续回复：${pending.name}.${pending.getKoishiContext(e)?.name || ''}）`)
    }

    // 猜曲绘/猜字母这类玩法会在开局之后持续往同一个 sink 里补提示和图片，
    // 而 HTTP 请求早就返回了。把这条 sink 挂到「直播通道」上，让 QQ 桥接轮询取走后续消息。
    // 指令超过回复窗口（例如首次 hisb30 要跑 30 秒以上）时同理：图片之后才渲染完，
    // 只要还没有图就挂上通道，桥接会用 /outbox 把迟到的图取回去，不再静默丢掉。
    const liveKey = groupId ? `g:${groupId}` : `p:${userId}`
    const live = Boolean(result.consumed && !raw.images.length && (pending || imageComing || (input.rawImages && background)) || gameActive)
    if (live) registerLiveSession(liveKey, sink, result.handledBy, gameActive)

    return {
        ok: result.consumed || background,
        command: text,
        handledBy: result.handledBy,
        text: lines.join('\n\n').trim(),
        live,
        // 工具路径给 DSH 附件引用；桥接路径（rawImages）给图片本体 base64。
        images: input.rawImages ? raw.images : refs,
    }
}

/**
 * 「直播通道」：长期运行的游戏会把后续提示/图片继续写进同一个 sink。
 * 这里记住每条会话读到了哪一条，桥接用 /outbox 轮询取走新内容。
 */
const liveSessions = new Map()
let liveTimer = null

/** @param {string} key @param {any[]} sink @param {string} handledBy @param {boolean} [game] */
function registerLiveSession(key, sink, handledBy, game) {
    const previous = liveSessions.get(key)
    liveSessions.set(key, {
        sink,
        offset: previous && previous.sink === sink ? previous.offset : sink.length,
        handledBy: handledBy || previous?.handledBy || '',
        // 只有小游戏才需要「游戏结束后自动收工」；其他等待上下文按旧的超时规则回收。
        game: Boolean(game) || Boolean(previous?.game),
        updatedAt: Date.now(),
    })
    if (liveTimer) return
    liveTimer = setInterval(collectLiveOutput, 400)
    liveTimer.unref?.()
}

function collectLiveOutput() {
    const now = Date.now()
    for (const [key, session] of liveSessions) {
        const fresh = session.sink.slice(session.offset)
        if (fresh.length) {
            session.offset = session.sink.length
            session.updatedAt = now
            liveQueues.push({ key, entries: fresh, at: now })
        } else if (now - session.updatedAt > 6 * 60 * 1000) {
            liveSessions.delete(key)
        }
    }
    // 队列别无限涨：最多留 200 条，超了丢最旧的。
    if (liveQueues.length > 200) liveQueues.splice(0, liveQueues.length - 200)
    if (!liveSessions.size && liveTimer) {
        clearInterval(liveTimer)
        liveTimer = null
    }
}

/** @type {{key: string, entries: any[], at: number}[]} */
const liveQueues = []

/** @param {string} key */
async function drainLiveQueue(key, limit) {
    collectLiveOutput()
    const picked = []
    for (let index = 0; index < liveQueues.length && picked.length < limit;) {
        const item = liveQueues[index]
        if (item.key !== key) {
            index += 1
            continue
        }
        const entries = item.entries
        while (entries.length && picked.length < limit) picked.push(entries.shift())
        if (!entries.length) liveQueues.splice(index, 1)
        else index += 1
    }
    const texts = []
    const images = []
    for (const entry of picked) {
        if (!entry) continue
        if (entry.type === 'image') {
            try {
                const buffer = await readImageBuffer(entry)
                if (buffer?.length) images.push({ mediaType: detectMediaType(buffer), base64: buffer.toString('base64') })
            } catch (error) {
                logger.warn('直播通道图片读取失败', error)
            }
            continue
        }
        const value = String(entry.text ?? '').trim()
        if (value) texts.push(value)
    }
    return { texts, images }
}

/**
 * QQ 桥接模式：把 sink 里的图片读成「mediaType + base64」，由桥接直接发到群里。
 * @param {any[]} sink
 * @param {number} limit
 */
async function collectRawImages(sink, limit) {
    // sink 里的条目已经是归一化后的 {type:'image', buffer|file|url}，
    // 不能再走一遍 collectPayload（那会把 buffer 字段当成 data 丢掉）。
    const images = sink.filter(entry => entry && entry.type === 'image')
    /** @type {{mediaType: string, base64: string}[]} */
    const out = []
    const notes = []
    for (const image of images) {
        if (out.length >= limit) {
            notes.push(`（本次回复共 ${images.length} 张图片，按设置仅发送前 ${limit} 张）`)
            break
        }
        try {
            const buffer = await readImageBuffer(image)
            if (!buffer || !buffer.length) continue
            out.push({ mediaType: detectMediaType(buffer), base64: buffer.toString('base64') })
        } catch (error) {
            logger.warn('图片读取失败', error)
            notes.push('（有 1 张图片读取失败）')
        }
    }
    return { images: out, notes }
}

/** @param {number} ms */
const sleep = ms => new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
})

/**
 * 上游在长耗时渲染前会先发一句「正在生成图片，请稍等一下哦！」之类的占位提示，
 * 真正的图片随后才到。这种情况下不能按「安静了就返回」处理，要接着等。
 * @param {any[]} sink
 */
function hasPendingHint(sink) {
    const last = sink[sink.length - 1]
    if (!last) return false
    const text = String(last.text || '')
    if (!text) return false
    return /正在(生成|渲染|查询|计算|下载|更新)|请稍等|稍等一下|>_<|正在绑定/.test(text)
}

/**
 * 等 sink 里已经开始有内容、且保持安静一段时间后返回。
 * 用于「处理函数还在跑、但第一条回复已经发出」的玩法，先把已产生的回复交还给用户。
 * @param {any[]} sink
 * @param {number} quietMs 需要安静的时长
 * @param {number} minMs 至少等待多久才开始判定（避免抢在处理函数写 sink 之前）
 */
async function waitForQuiet(sink, quietMs, minMs) {
    const started = Date.now()
    let lastLength = sink.length
    let lastChange = Date.now()
    while (Date.now() - started < 5 * 60 * 1000) {
        await sleep(100)
        if (sink.length !== lastLength) {
            lastLength = sink.length
            lastChange = Date.now()
            continue
        }
        if (!sink.length) continue
        if (Date.now() - started < minMs) continue
        if (hasPendingHint(sink)) {
            // 还在渲染 / 绑定中：把安静窗口往后推，等真正的结果
            lastChange = Date.now()
            continue
        }
        if (Date.now() - lastChange >= quietMs) return
    }
}

/**
 * 等 sink 里出现第一张图片（渲染类指令通常先发文字、后发图片）。
 * @param {any[]} sink
 * @param {number} timeoutMs
 */
async function waitForFirstImage(sink, timeoutMs) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
        if (sink.some(entry => entry && entry.type === 'image')) return
        await sleep(150)
    }
}

/**
 * 把上游抛出的内部错误翻成对用户有用的下一步提示。
 * @param {string} message
 */
function failureHint(message) {
    if (/尚未绑定|binding_not_found/.test(message)) {
        return '\n小提示：这类查询需要先把 Bot 绑定到 phi-plugin-api。可发送 "#phi bind <查分ID>" 绑定，或 "#phi auth" 查看帮助。'
    }
    if (/timeout|Timed out/i.test(message)) {
        return '\n小提示：渲染超时了，稍后重试或换一条指令试试。'
    }
    return ''
}

/**
 * QQ 桥接共享令牌：配置优先；否则读 data/bridge-token.txt（首次自动生成）。
 * 桥接与被插件跑在同一台机器上，用文件共享密钥比把令牌写进两份配置更省事。
 */
const BRIDGE_TOKEN_FILE = path.join(dataPath, 'bridge-token.txt')

function resolveBridgeToken() {
    const configured = String(pluginConfig.bridgeToken || '').trim()
    if (configured) return configured
    try {
        if (fs.existsSync(BRIDGE_TOKEN_FILE)) {
            const existing = fs.readFileSync(BRIDGE_TOKEN_FILE, 'utf8').trim()
            if (existing) return existing
        }
        const token = crypto.randomBytes(24).toString('hex')
        fs.mkdirSync(path.dirname(BRIDGE_TOKEN_FILE), { recursive: true })
        fs.writeFileSync(BRIDGE_TOKEN_FILE, token, 'utf8')
        return token
    } catch (error) {
        logger.warn('桥接令牌不可用（QQ 桥接接口将不注册）', error)
        return ''
    }
}

/** @param {any} req @returns {Promise<any>} */
async function readJsonBody(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
        size += chunk.length
        if (size > 4 * 1024 * 1024) throw new Error('请求体过大')
        chunks.push(chunk)
    }
    if (!chunks.length) return {}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * 给 QQ 桥接用的本地 HTTP 接口：桥接收到 "#phi ..." 这类指令时直接打这里，
 * 拿到文本 + 图片本体后自己发到群里，不经过模型、也不占用工具调用。
 * @param {any} ctx
 */
function registerBridgeRoute(ctx) {
    ctx.inject(['webServer'], webCtx => {
        const initialToken = resolveBridgeToken()
        if (!initialToken) return
        const routePath = String(pluginConfig.bridgePath || '/phi-bridge')
        /** 每次请求重新读一次文件：桥接/插件重装后令牌可能被重新生成，缓存旧值会一直 403。 */
        const currentToken = () => resolveBridgeToken() || initialToken
        /** 本机回环地址不做令牌校验：桥接与插件天然在同一台机器上。 */
        const isLoopback = (req) => {
            const address = String(req.socket?.remoteAddress || '')
            return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
        }
        // 插件热重载时，上一条注册可能还挂着（webServer 对重复 path 会抛错），
        // 那样新代码永远接不到请求、旧实例一直在响应。用 globalThis 存下上一版的 disposer，
        // 注册前先把它摘掉，保证「最新加载的代码」生效。
        const routeKey = Symbol.for('phi-plugin-dsh.bridge-route')
        const previousDispose = globalThis[routeKey]
        if (typeof previousDispose === 'function') {
            try {
                previousDispose()
            } catch { /* 旧路由已经没了就忽略 */ }
        }
        // 插件热重载时旧路由可能摘不掉（webServer 对重复 path 抛错），
        // 于是旧实例的闭包会一直响应请求。这里把「真正的处理逻辑」放到 globalThis 上，
        // 路由只做一次转发——不管哪一版注册的路由在跑，最后都会走最新加载的代码。
        const handlerKey = Symbol.for('phi-plugin-dsh.bridge-handler')
        /** @type {(req: any, res: any) => Promise<void>} */
        const dispatcher = async (req, res) => {
            /** @type {(status: number, payload: any) => void} */
            const reply = (status, payload) => {
                const body = JSON.stringify(payload)
                res.writeHead(status, {
                        'content-type': 'application/json; charset=utf-8',
                        'content-length': Buffer.byteLength(body),
                    })
                    res.end(body)
                }
                if (req.method !== 'POST') {
                    reply(405, { ok: false, error: '只接受 POST' })
                    return
                }
                const provided = String(req.headers['x-phi-token'] || '')
                if (!isLoopback(req) && provided !== currentToken()) {
                    reply(403, { ok: false, error: '令牌无效' })
                    return
                }
                /** 桥接每收到一条不带命令头的消息就来问一次：这个会话是不是在等猜曲答案。 */
                if (/\/state\/?$/.test(String(req.url || ''))) {
                    try {
                        const input = await readJsonBody(req)
                        const status = await checkPhiSession({
                            userId: input.userId,
                            groupId: input.groupId,
                        })
                        reply(200, { ok: true, ...status })
                    } catch (error) {
                        reply(500, { ok: false, active: false, error: error?.message || String(error) })
                    }
                    return
                }
                /** 桥接轮询：取走猜曲/猜字母这类长跑玩法在开局之后补发的提示与图片。 */
                if (/\/outbox\/?$/.test(String(req.url || ''))) {
                    try {
                        const input = await readJsonBody(req)
                        const key = input.groupId ? `g:${input.groupId}` : `p:${input.userId}`
                        const drained = await drainLiveQueue(key, Number(input.limit) || 6)
                        // 游戏一结束就告诉桥接「别轮询了」，否则它会白白再问 6 分钟。
                        const session = liveSessions.get(key)
                        let active = Boolean(session)
                        if (active && session?.game) {
                            const state = await ensureRuntime()
                            active = Boolean(input.groupId && state.games?.hasActiveGame?.(input.groupId))
                            if (!active) liveSessions.delete(key)
                        }
                        reply(200, {
                            ok: true,
                            texts: drained.texts,
                            images: drained.images,
                            active,
                        })
                    } catch (error) {
                        reply(500, { ok: false, texts: [], images: [], active: false, error: error?.message || String(error) })
                    }
                    return
                }
                try {
                    const input = await readJsonBody(req)
                    const result = await runPhiCommand({
                        text: input.text,
                        userId: input.userId,
                        groupId: input.groupId,
                        userName: input.userName,
                        admin: Boolean(input.admin),
                        rawImages: true,
                    })
                    reply(200, result)
                } catch (error) {
                    logger.warn('桥接指令执行失败', error)
                    reply(500, { ok: false, error: error?.message || String(error) })
                }
        }
        globalThis[handlerKey] = dispatcher
        let dispose
        try {
            dispose = webCtx.webServer.register({
                kind: 'prefix',
                path: routePath,
                handler: (req, res) => {
                    const current = globalThis[handlerKey] || dispatcher
                    return current(req, res)
                },
            })
            globalThis[routeKey] = dispose
        } catch (error) {
            // 旧路由还占着这个 path：它转发到 globalThis 上的最新 dispatcher，功能不受影响。
            logger.warn(`QQ 桥接路由 ${routePath} 已被占用，沿用上一条注册`, error)
        }
        logger.mark(`QQ 桥接接口已就绪：${routePath}`)
        return dispose
    })
}

/**
 * 常用指令速查，供系统提示注入。
 * 上游所有指令都带命令头（默认 phi），因此以 "#phi <子命令>" 为准；
 * 工具内部会把 "#b19 ..." 这类省略命令头的写法自动补成 "#phi b19 ..."。
 */
const COMMAND_GUIDE = [
    '本会话安装了 phi-plugin（Phigros 全能助手），通过工具 phi_plugin 调用：把整条指令放进 text，',
    '指令一律以命令头开头，写作 "#phi <子命令>"（也可用 "/phi ..."）。常用：',
    '#phi help（完整功能图）、#phi bind qrcode / #phi bind <token>（扫码或直接绑定 TapTap 存档）、',
    '#phi b19 [n]、#phi pgr、#phi p30、#phi rks、#phi score [曲名]、#phi song <曲名>、#phi ill <曲名>、',
    '#phi info、#phi list、#phi chart <曲名> [难度]、#phi table <难度>、#phi ranklist、#phi rankfind、',
    '#phi search <曲名>、#phi rand [难度]、#phi theme <0-3>、#phi sign、#phi task、#phi jrrp、',
    '#phi 理论分表、#phi guess（猜曲绘）、#phi ltr（猜字母）、#phi grks（猜RKS）、',
    '#phi market、#phi alias <曲名>、#phi setnick、#phi myset、#phi lvsco、#phi chap、#phi ahv、',
    '#phi suggest、#phi update（更新存档）。省略命令头的写法（如 "#b19 Stasis"）也会被自动补全。',
    '查分类指令需要先绑定存档；插件返回的图片是渲染好的成绩图/信息图，直接展示给用户，不要复述图片内容。',
].join('')

/** @param {any} ctx @param {any} config */
function applyPlugin(ctx, config) {
    pluginConfig = { ...config }
    // attachments 是可选的：只有能把渲染图转成 DSH 附件时才可用。
    ctx.inject(['attachments'], imageCtx => {
        attachmentsService = imageCtx.attachments
    })

    const timeoutMs = Number(pluginConfig.timeoutMs) || 120000

    registerBridgeRoute(ctx)

    ctx.effect(() => ctx.tools.register({
        name: 'phi_plugin',
        description: [
            'phi-plugin：Phigros 全能助手（完整移植自上游 phi-plugin 项目：查分、B19、曲目信息、定数表、',
            '排行榜、猜曲绘/猜字母/猜RKS、商店、别名、主题、备份等全部功能，渲染图与美术风格一致）。',
            '调用方式：text 传整条指令，一律以命令头开头，写作 "#phi <子命令>"，例如 "#phi help"、',
            '"#phi b19"、"#phi b19 Stasis"、"#phi rks"、"#phi song 曲名"、"#phi ranklist"、"#phi score"、',
            '"#phi list"、"#phi info"、"#phi bind 123456"、"#phi theme 1"、"#phi sign"、"#phi guess"。',
            '省略命令头的写法（如 "#b19"）会被自动补全为 "#phi b19"。',
            '查分类指令（#phi b19 / rks / score 等）需要用户先绑定存档：返回绑定提示时把提示原样转告用户，',
            '不要自己编造成绩。插件返回的图片是渲染好的成绩图/信息图，直接展示，不要复述图片里的文字。',
        ].join(''),
        parameters: {
            type: 'object',
            properties: {
                text: {
                    type: 'string',
                    description: '完整指令文本，含命令头，如 "#b19 Stasis" 或 "/phi help"。',
                },
                userId: {
                    type: 'string',
                    description: '虚拟用户 ID，用于区分不同用户的数据（存档绑定、别名、设置）。省略则用插件配置的默认值。',
                },
                groupId: {
                    type: 'string',
                    description: '虚拟群 ID；默认使用插件配置的 dsh-room，按群聊语义处理（群内游戏、排行榜）。传空字符串则按私聊处理。',
                },
                admin: {
                    type: 'boolean',
                    description: '按管理员身份执行（仅限 #phi ban / #phi 设置 / #phi apiset 这类管理员指令）。普通查询不要打开。',
                    default: false,
                },
            },
            required: ['text'],
            additionalProperties: false,
        },
        output: {
            schema: {
                type: 'object',
                properties: {
                    ok: { type: 'boolean', description: '是否命中并执行了某条指令。' },
                    command: { type: 'string', description: '实际执行的指令文本。' },
                    handledBy: { type: 'string', description: '命中的 app 与处理函数。' },
                    text: { type: 'string', description: '文本回复；图片另行以 image 块返回。' },
                    images: { type: 'array', description: '渲染图附件引用。', items: { type: 'object' } },
                },
                required: ['ok', 'text'],
                additionalProperties: true,
            },
            render(args, value) {
                const blocks = []
                const text = [value?.text || '', value?.images?.length ? `（附 ${value.images.length} 张图片）` : '']
                    .filter(Boolean)
                    .join('\n')
                blocks.push({ type: 'text', text: text || '（插件没有返回内容）' })
                for (const image of value?.images || []) {
                    blocks.push({ type: 'image', attachment: image })
                }
                return blocks
            },
        },
        timeoutMs,
        async execute(args, exec) {
            await ensureRuntime()
            const sessionId = exec?.session?.id || exec?.sessionId || ''
            const userId = args.userId || (sessionId ? `dsh-${sessionId}` : undefined)
            return runPhiCommand({
                text: args.text,
                userId,
                groupId: args.groupId,
                admin: Boolean(args.admin),
            })
        },
    }), 'phi-plugin-dsh.tool')

    try {
        ctx.effect(() => ctx.systemPrompt.section({
            name: 'phi-plugin',
            content: COMMAND_GUIDE,
        }), 'phi-plugin-dsh.guide')
    } catch (error) {
        logger.warn('注入系统提示失败（可忽略）', error)
    }

    // 预热：提前加载曲目数据与渲染器，第一次调用不必等太久。
    ctx.effect(() => {
        void ensureRuntime()
            .then(() => warmUpRenderer())
            .catch(error => logger.error('phi-plugin 预加载失败', error))
    }, 'phi-plugin-dsh.preload')

    // 渲染器池是 ESM 单例：插件重载后新实例拿到的是同一个池子。
    // 上一轮如果被 close/endSession 关掉，池子会停在 shuttingDown=true，
    // 之后每条指令都会秒回「等待超时」。这里用 beginSession 接管：
    // 先结束上一轮的会话（顺带关掉它的 Edge，避免进程堆积），再开一轮新的。
    ctx.effect(() => () => {
        void (async () => {
            try {
                const { default: rendererPool } = await import('./model/render/picmodle.js')
                if (globalThis[POOL_OWNER_KEY] === MODULE_TAG) {
                    delete globalThis[POOL_OWNER_KEY]
                    await rendererPool.endSession?.(MODULE_TAG)
                }
            } catch (error) {
                logger.warn('结束渲染会话失败（可忽略）', error)
            }
        })()
    }, 'phi-plugin-dsh.renderer-dispose')

    // 上游会把异步拒绝交给 Koishi/Yunzai 宿主兜底（例如未绑定时 RankList 抛 binding_not_found）。
    // DSH 里不能让一次未处理的拒绝掀翻宿主，这里接管并只记录日志。
    ctx.effect(() => {
        const onRejection = reason => {
            logger.error('phi-plugin 未处理的异步错误（已拦截）', reason)
        }
        process.on('unhandledRejection', onRejection)
        return () => process.off('unhandledRejection', onRejection)
    }, 'phi-plugin-dsh.rejection-guard')
}

export { applyPlugin as apply }
