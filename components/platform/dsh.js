/**
 * DeepSeek Harness（DSH）平台适配器。
 *
 * phi-plugin 的全部业务逻辑都通过 `components/platform` 这一层访问宿主，
 * 本文件按 `types.d.ts` 的 `PlatformAdapter` 契约，把宿主能力收敛成
 * 「一次工具调用 = 一条虚拟会话消息」的实现：
 *
 * - 渲染：复用 `RendererBase`（art-template 模板缓存）与后端无关的
 *   `model/render/puppeteer.js`（通过 puppeteer-core 驱动本机 Edge）。
 * - 消息：`segment.*` 生成 phi 自己的段对象，`reply` / `sendWithAt` /
 *   `sendPrivate` 把它们收集进当前调用的 sink，由工具层转成文本与图片附件。
 * - 会话：`setContext` / `finish` 的等待态存在每个 app 实例自己的 Map 里，
 *   与 koishi 适配器一致，只是 key 使用 dsh 平台标识。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import YAML from 'yaml'
import MemoryRedis from './memoryRedis.js'
import { FallbackRenderer, withReliableTemplateCache } from './yunzai.js'
import { pluginRoot } from '../../model/filesystem/path.js'

/** @import {PhiSegment, PlatformAdapter, PlatformEvent, PlatformMessageInput, PlatformPluginConfig, PlatformUserId} from './types.js' */

const rawReplySymbol = Symbol('phi.rawReply')
const wrappedSymbol = Symbol('phi.platformWrapped')
const sinkSymbol = Symbol('phi.dshSink')

/** @type {(stat: fs.Stats) => string} */
const templateIdentity = stat => `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`

/** 模板缓存校验与 Yunzai / Koishi 一致，避免主题热替换后命中旧 HTML。 */
const CachedRenderer = withReliableTemplateCache(FallbackRenderer)

/**
 * 落盘版内存 Redis：上游把 sessionToken、别名缓存、游戏状态放在 redis 里，
 * DSH 没有常驻 redis，插件重载会丢数据，所以这里把 MemoryRedis 的库定期写进 data 目录。
 */
export class FileRedis extends MemoryRedis {
    /** @param {string} file */
    constructor(file) {
        super()
        this.file = file
        this.saveTimer = undefined
        this.load()
    }

    load() {
        try {
            const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
            for (const [key, value] of raw.store || []) this.store.set(key, value)
            for (const [key, entries] of raw.zsets || []) this.zsets.set(key, new Map(entries))
        } catch { }
    }

    saveNow() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true })
            fs.writeFileSync(this.file, JSON.stringify({
                store: [...this.store.entries()],
                zsets: [...this.zsets.entries()].map(([key, map]) => [key, [...map.entries()]]),
            }))
        } catch { }
    }

    scheduleSave() {
        if (this.saveTimer) return
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined
            this.saveNow()
        }, 300)
        this.saveTimer.unref?.()
    }

    set(...args) {
        const result = super.set(...args)
        this.scheduleSave()
        return result
    }

    del(...args) {
        const result = super.del(...args)
        this.scheduleSave()
        return result
    }

    zAdd(...args) {
        const result = super.zAdd(...args)
        this.scheduleSave()
        return result
    }

    zRem(...args) {
        const result = super.zRem(...args)
        this.scheduleSave()
        return result
    }
}

/** 持久化 redis 的存放位置（插件目录 data/dsh/redis.json）。 */
export const redisFile = path.join(pluginRoot, 'data', 'dsh', 'redis.json')

/** 临时 HTML 固定落在插件目录内，避免受宿主工作目录影响。 */
export class DshRenderer extends CachedRenderer {
    /** @param {any} [data] */
    constructor(data = {}) {
        super(data)
        this.dir = path.join(pluginRoot, 'temp', 'html')
        this.createDir(this.dir)
    }
}

let messageCounter = 0

/**
 * 在线曲绘缓存目录：上游本地曲绘包体积过大（约 4.7GB），DSH 侧改为按需下载并落盘缓存，
 * 同一张曲绘第二次渲染直接命中本地文件。
 */
const remoteImageDir = path.join(pluginRoot, 'temp', 'remote')

/** 只认图片后缀的直链，避免误抓页面地址。 */
const remoteImagePattern = /^https?:\/\/\S+?\.(png|jpe?g|webp|gif)(\?\S*)?$/i

/** @type {Map<string, Promise<string | null>>} */
const remoteImageTasks = new Map()

/** 在线曲绘镜像（cnb / xtower）目录名 → 上游 GitHub phi-plugin-ill 目录名。 */
const upstreamIllDirs = {
    illustration: 'ill',
    illustrationBlur: 'illBlur',
    illustrationLowRes: 'illLow',
    chap: 'chap',
}

/** 与 model/game/getInfo.js 的 onlinePhiIllSources[3]/[4] 保持一致。 */
const mirrorIllBases = [
    'https://cnb.cool/r-0semi/asset-xtower/-/git/raw/master',
    'https://r-0semi.xtower.site',
]

const upstreamIllBase = 'https://raw.githubusercontent.com/Catrong/phi-plugin-ill/main'
const defaultGithubProxy = 'https://gh-proxy.com'

/**
 * 读取 config.yaml 里的 githubProxy（上游默认 https://gh-proxy.com）。
 * 直接读文件，避免平台层反向 import Config 造成循环依赖。
 * @returns {string | false}
 */
function readGithubProxy() {
    try {
        const text = fs.readFileSync(path.join(pluginRoot, 'config', 'config', 'config.yaml'), 'utf8')
        const cfg = YAML.parse(text) || {}
        const raw = cfg.githubProxy
        if (raw === false || raw === 'false' || raw === '') return false
        if (typeof raw === 'string' && raw.trim()) return raw.trim().replace(/\/$/, '')
    } catch {
        // ignore
    }
    return defaultGithubProxy
}

/**
 * 把镜像直链转成上游 GitHub 直链（407/404 时兜底）。
 * gh-proxy 对百分号编码的中文路径会 404，这里解码成原始文件名。
 * @param {string} url
 * @param {string | false} githubProxy
 * @returns {string[]}
 */
function buildImageFallbackUrls(url, githubProxy) {
    for (const base of mirrorIllBases) {
        if (!url.startsWith(base + '/')) continue
        const rest = url.slice(base.length + 1)
        const slash = rest.indexOf('/')
        if (slash < 0) return []
        const dir = upstreamIllDirs[rest.slice(0, slash)]
        if (!dir) return []
        let file = rest.slice(slash + 1)
        try {
            file = decodeURIComponent(file)
        } catch {
            // keep as-is
        }
        const raw = `${upstreamIllBase}/${dir}/${file}`
        const urls = []
        if (githubProxy) urls.push(`${githubProxy}/${raw}`)
        urls.push(raw)
        return urls
    }
    return []
}

/** 简单计数信号量：cnb 镜像并发超过 4 会返回 429。 */
class DownloadSemaphore {
    /** @param {number} max */
    constructor(max) {
        this.max = max
        this.active = 0
        /** @type {Array<() => void>} */
        this.queue = []
    }

    async acquire() {
        if (this.active < this.max) {
            this.active++
            return
        }
        await new Promise(resolve => { this.queue.push(/** @type {any} */ (resolve)) })
    }

    release() {
        const next = this.queue.shift()
        if (next) next()
        else this.active--
    }
}

const remoteDownloadSemaphore = new DownloadSemaphore(4)
const REMOTE_FETCH_ATTEMPTS = 3

/**
 * 按魔数判断是否真的是图片，拦截 404/429 的 JSON/HTML 错误体和截断文件。
 * 不绑定扩展名：镜像里偶有扩展名与实际格式不一致的文件。
 * @param {Buffer} buffer
 */
function isImageBuffer(buffer) {
    if (!buffer || buffer.length < 12) return false
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return true
    if (buffer.subarray(0, 3).toString('ascii') === 'GIF') return true
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return true
    return false
}

/**
 * 下载并解码一个候选地址，429/5xx/网络错误重试，4xx 直接换下一个候选。
 * @param {string} url
 * @returns {Promise<Buffer | null>}
 */
async function fetchImageCandidate(url) {
    for (let attempt = 0; attempt < REMOTE_FETCH_ATTEMPTS; attempt++) {
        if (attempt > 0) {
            await new Promise(resolve => setTimeout(resolve, 250 * 2 ** attempt + Math.floor(Math.random() * 100)))
        }
        let response
        try {
            response = await fetch(url, {
                signal: AbortSignal.timeout(30000),
                headers: { 'User-Agent': 'phi-plugin-dsh' },
            })
        } catch {
            continue
        }
        if (response.ok) {
            let buffer
            try {
                buffer = Buffer.from(await response.arrayBuffer())
            } catch {
                continue
            }
            if (isImageBuffer(buffer)) return buffer
            continue
        }
        await response.arrayBuffer().catch(() => {})
        if (response.status === 429 || response.status >= 500) continue
        return null
    }
    return null
}

/**
 * 带并发上限与源回退的下载。
 * @param {string} url
 * @param {string | false} githubProxy
 * @returns {Promise<Buffer | null>}
 */
async function downloadRemoteImage(url, githubProxy) {
    await remoteDownloadSemaphore.acquire()
    try {
        const candidates = [url, ...buildImageFallbackUrls(url, githubProxy)]
        for (const candidate of candidates) {
            const buffer = await fetchImageCandidate(candidate)
            if (buffer) return buffer
        }
        return null
    } finally {
        remoteDownloadSemaphore.release()
    }
}

/**
 * 下载远程图片到本地缓存，失败时返回 null（调用方保留原 URL 让浏览器直连）。
 * @param {string} url
 * @param {string | false} githubProxy
 * @returns {Promise<string | null>}
 */
async function cacheRemoteImage(url, githubProxy) {
    const hit = remoteImageTasks.get(url)
    if (hit) return hit
    const task = (async () => {
        try {
            const digest = createHash('sha1').update(url).digest('hex')
            const ext = (url.match(remoteImagePattern)?.[1] || 'png').toLowerCase().replace('jpeg', 'jpg')
            const target = path.join(remoteImageDir, `${digest}.${ext}`)
            if (fs.existsSync(target)) {
                try {
                    const stat = fs.statSync(target)
                    if (stat.size >= 32) {
                        const fd = fs.openSync(target, 'r')
                        try {
                            const head = Buffer.alloc(16)
                            fs.readSync(fd, head, 0, 16, 0)
                            if (isImageBuffer(head)) return target
                        } finally {
                            fs.closeSync(fd)
                        }
                    }
                } catch {
                    // 读取失败按缓存损坏处理，下面重新下载
                }
                await fsp.rm(target, { force: true }).catch(() => {})
            }
            await fsp.mkdir(remoteImageDir, { recursive: true })
            const buffer = await downloadRemoteImage(url, githubProxy)
            if (!buffer) return null
            const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
            try {
                await fsp.writeFile(tmp, buffer)
                await fsp.rename(tmp, target)
            } catch (err) {
                await fsp.rm(tmp, { force: true }).catch(() => {})
                throw err
            }
            return target
        } catch {
            return null
        }
    })()
    remoteImageTasks.set(url, task)
    const settled = await task
    if (!settled) remoteImageTasks.delete(url)
    return settled
}

/**
 * 渲染前把 data 里的远程图片直链换成缓存后的本地路径。
 * 上游把曲绘包放在本地目录，DSH 没有这份 4.7GB 资源，因此在这里对齐。
 * @param {any} data
 * @param {number} [depth]
 * @returns {Promise<any>}
 */
export async function prefetchRenderImages(data) {
    const urls = []
    // 不限层级：update 卡片的曲绘藏在 box_line[行][组].song[].illustration 里（深度 5+），
    // 之前 depth > 3 直接截断，导致这些曲绘全部没进预取、浏览器只能直连镜像被 429 丢图。
    const walk = (node, seen) => {
        if (!node || typeof node !== 'object' || seen.has(node)) return
        seen.add(node)
        for (const key of Object.keys(node)) {
            const value = node[key]
            if (typeof value === 'string') {
                if (remoteImagePattern.test(value)) urls.push(value)
            } else if (value && typeof value === 'object') {
                walk(value, seen)
            }
        }
    }
    walk(data, new WeakSet())
    if (!urls.length) return data

    // 一张卡里可能同时有曲绘、模糊底图等多张远程图，串行下载会让首屏多等好几个 RTT。
    // 但 cnb 镜像并发过高会返回 429，所以下载并发由 downloadRemoteImage 限制在 4。
    const unique = [...new Set(urls)]
    const githubProxy = readGithubProxy()
    const cached = new Map()
    await Promise.all(unique.map(async (url) => { cached.set(url, (await cacheRemoteImage(url, githubProxy)) || null) }))

    const apply = (node, seen) => {
        if (!node || typeof node !== 'object' || seen.has(node)) return
        seen.add(node)
        for (const key of Object.keys(node)) {
            const value = node[key]
            if (typeof value === 'string') {
                const local = cached.get(value)
                if (local) node[key] = local
            } else if (value && typeof value === 'object') {
                apply(value, seen)
            }
        }
    }
    apply(data, new WeakSet())
    return data
}

/** @type {Record<string, any>} */
let adapterOptions = {}

/** @type {PlatformAdapter | undefined} */
let activeAdapter

/** 没有携带事件对象的发送（如后台推送）落到这里。 @type {any[] | null} */
let currentSink = null

/** @param {unknown} value @returns {any[]} */
function asArray(value) {
    return Array.isArray(value) ? value : [value]
}

/**
 * 把图片入参归一化成「Buffer / 本地文件 / 远程 URL」三选一。
 * @param {unknown} data
 * @returns {{buffer?: Buffer, file?: string, url?: string} | null}
 */
export function normalizeImageSource(data) {
    if (data === null || data === undefined) return null
    if (Buffer.isBuffer(data)) return { buffer: data }
    if (data instanceof Uint8Array) return { buffer: Buffer.from(data) }
    if (typeof data === 'string') {
        const text = data.trim()
        if (!text) return null
        if (text.startsWith('base64://')) return { buffer: Buffer.from(text.slice(9), 'base64') }
        if (/^data:image\//i.test(text)) {
            const comma = text.indexOf(',')
            return comma < 0 ? null : { buffer: Buffer.from(text.slice(comma + 1), 'base64') }
        }
        if (/^https?:\/\//i.test(text)) return { url: text }
        if (text.startsWith('file://')) {
            try {
                return { file: fileURLToPath(text) }
            } catch {
                return null
            }
        }
        return { file: text }
    }
    if (typeof data === 'object') {
        const record = /** @type {Record<string, any>} */ (data)
        for (const key of ['buffer', 'data', 'src', 'path', 'file']) {
            if (record[key] !== undefined && record[key] !== data) {
                const resolved = normalizeImageSource(record[key])
                if (resolved) return resolved
            }
        }
        if (typeof record.url === 'string') return normalizeImageSource(record.url)
    }
    return null
}

/**
 * 上游给 QQ 官方 Bot 用的 Markdown 里塞了 mqqapi:// 的「快捷指令」链接，
 * 在 DSH 里点不动。这里把它们还原成「标签（可以直接发送的指令）」的纯文本。
 * @param {unknown} value
 */
export function dshifyMarkdown(value) {
    const text = String(value ?? '')
    if (!text.includes('mqqapi://')) return text
    return text.replace(/\[([^\]]*)\]\(mqqapi:\/\/[^)]*?command=([^&)]*)[^)]*\)/g, (_all, label, command) => {
        let cmd = ''
        try {
            cmd = decodeURIComponent(String(command).replace(/\+/g, ' '))
        } catch {
            cmd = String(command)
        }
        if (cmd && !cmd.startsWith('/')) cmd = `/${cmd}`
        return cmd ? `${label}（${cmd}）` : String(label)
    })
}

/**
 * 把一个 phi 段 / 数组 / 字符串拆成待输出条目。
 * @param {unknown} payload
 * @param {any[]} out
 */
export function collectPayload(payload, out) {
    if (payload === null || payload === undefined || payload === false) return out
    if (Array.isArray(payload)) {
        for (const item of payload) collectPayload(item, out)
        return out
    }
    if (typeof payload === 'string') {
        if (payload) out.push({ type: 'text', text: payload })
        return out
    }
    if (Buffer.isBuffer(payload) || payload instanceof Uint8Array) {
        const image = normalizeImageSource(payload)
        if (image) out.push({ type: 'image', ...image })
        return out
    }
    if (typeof payload === 'object') {
        const record = /** @type {Record<string, any>} */ (payload)
        if (record.__phiSegment) {
            switch (record.type) {
                case 'image': {
                    const image = normalizeImageSource(record.data)
                    if (image) out.push({ type: 'image', ...image })
                    return out
                }
                case 'at':
                    out.push({ type: 'at', userId: String(record.userId ?? '') })
                    return out
                case 'markdown':
                    if (record.text) out.push({ type: 'markdown', text: dshifyMarkdown(record.text) })
                    return out
                case 'text':
                    if (record.text) out.push({ type: 'text', text: dshifyMarkdown(record.text) })
                    return out
                case 'button':
                    return out
                default:
                    return out
            }
        }
        if (record.type === 'image' || record.type === 'img') {
            const image = normalizeImageSource(record.data ?? record.file ?? record.url)
            if (image) out.push({ type: 'image', ...image })
            return out
        }
        if (typeof record.text === 'string') {
            out.push({ type: 'text', text: dshifyMarkdown(record.text) })
            return out
        }
        if (typeof record.markdown === 'string') {
            out.push({ type: 'markdown', text: dshifyMarkdown(record.markdown) })
            return out
        }
    }
    return out
}

/**
 * 取得事件绑定的 sink；没有绑定时退回当前调用。
 * @param {any} e
 * @returns {any[] | null}
 */
function resolveSink(e) {
    if (e && Array.isArray(e[sinkSymbol])) return e[sinkSymbol]
    return currentSink
}

/**
 * @param {any} e
 * @param {unknown} payload
 * @returns {boolean}
 */
function emit(e, payload) {
    const sink = resolveSink(e)
    if (!sink) return false
    const before = sink.length
    collectPayload(payload, sink)
    return sink.length > before
}

/** @param {PlatformPluginConfig & {contexts?: Map<string, any>}} [config] */
class DshPluginBase {
    /**
     * @param {PlatformPluginConfig} [config]
     */
    constructor({
        name = 'phi-plugin',
        dsc = 'none',
        handler,
        namespace,
        event = 'message',
        priority = 5000,
        task = [],
        rule = [],
    } = {}) {
        this.name = name
        this.dsc = dsc
        this.handler = handler
        this.namespace = namespace
        this.event = event
        this.priority = priority
        this.task = task
        this.rule = rule
        /** @type {Map<string, {name: string, isGroup: boolean, timer?: NodeJS.Timeout}>} */
        this.dshContexts = new Map()
        /** @type {PlatformEvent | undefined} */
        this.e = undefined
    }

    /**
     * @param {string} [name]
     * @param {boolean} [isGroup]
     * @returns {string}
     */
    static contextKey() {
        return ''
    }

    /** @param {PlatformMessageInput} [msg] @param {boolean} [quote] @param {Record<string, unknown>} [data] */
    reply(msg = '', quote = false, data = {}) {
        if (!this.e) return false
        return /** @type {any} */ (activeAdapter).reply(this.e, msg, { quote, ...data })
    }

    /**
     * @param {string} name
     * @param {boolean} [isGroup]
     * @param {number} [timeout]
     * @param {string} [timeoutMsg]
     */
    setContext(name, isGroup = false, timeout = 0, timeoutMsg = '') {
        if (!this.e) return false
        const event = this.e
        const key = contextKey(event, isGroup)
        const previous = this.dshContexts.get(key)
        if (previous?.timer) clearTimeout(previous.timer)
        const state = { name, isGroup, timer: undefined }
        if (timeout > 0) {
            state.timer = setTimeout(() => {
                const current = this.dshContexts.get(key)
                if (!current || current.name !== name) return
                this.dshContexts.delete(key)
                if (timeoutMsg) activeAdapter?.reply(event, timeoutMsg, {}).catch?.(() => { })
            }, timeout * 1000)
            state.timer.unref?.()
        }
        this.dshContexts.set(key, state)
        return true
    }

    /**
     * @param {string} [name]
     * @param {boolean} [isGroup]
     */
    finish(name = '', isGroup = false) {
        if (!this.e) return false
        const key = contextKey(this.e, isGroup)
        const current = this.dshContexts.get(key)
        if (!current || (name && current.name !== name)) return false
        if (current.timer) clearTimeout(current.timer)
        this.dshContexts.delete(key)
        return true
    }

    /**
     * 等待态查询：先按用户，再按群（与 koishi 适配器一致）。
     * @param {PlatformEvent} e
     */
    getKoishiContext(e) {
        return this.dshContexts.get(contextKey(e, false)) || this.dshContexts.get(contextKey(e, true))
    }

    /** @param {PlatformEvent} e */
    getContext(e) {
        return this.getKoishiContext(e)
    }

    /**
     * 是否有等待用户的输入（多曲选择、猜曲等待等）。
     * 桥接据此决定「这条普通消息要不要交给插件处理」。
     * @param {PlatformEvent} e
     * @returns {boolean}
     */
    hasPendingDshContext(e) {
        return Boolean(this.getKoishiContext(e))
    }
}

/**
 * @param {PlatformEvent} e
 * @param {boolean} isGroup
 * @returns {string}
 */
export function contextKey(e, isGroup) {
    const platform = e.platform || 'dsh'
    if (isGroup) return `${platform}:group:${e.group_id || e.groupId || e.chatId || ''}`
    return `${platform}:user:${e.group_id || e.groupId || 'private'}:${e.user_id || e.userId || ''}`
}

/**
 * 构造一个 DSH 会话事件。
 * @param {object} input
 * @param {string} [input.text]
 * @param {string} [input.userId]
 * @param {string} [input.userName]
 * @param {string} [input.groupId]
 * @param {string} [input.chatId]
 * @param {boolean} [input.isGroup]
 * @param {boolean} [input.isMaster]
 * @param {any[]} [input.sink]
 * @returns {PlatformEvent & Record<string | symbol, any>}
 */
export function createEvent({
    text = '',
    userId = 'dsh-user',
    userName = 'DSH 用户',
    groupId = '',
    chatId = '',
    isGroup = false,
    isMaster = true,
    sink,
} = {}) {
    const id = String(userId)
    const group = isGroup ? String(groupId || chatId || 'dsh-group') : ''
    /** @type {Record<string | symbol, any>} */
    const e = {
        msg: String(text ?? ''),
        user_id: id,
        sender: { user_id: id, nickname: userName, card: userName },
        self_id: 'dsh',
        isGroup,
        isPrivate: !isGroup,
        group_id: group,
        groupId: group,
        chatId: chatId || group || id,
        chatType: isGroup ? 'group' : 'private',
        platform: 'dsh',
        userId: id,
        text: String(text ?? ''),
        isMaster,
        bot: { uin: 'dsh', nickname: adapterOptions.botName || 'phi-plugin', adapter: { name: 'dsh' } },
        sink,
    }
    return e
}

/**
 * 包一层 logger：把最近 200 条日志留在内存里，`/state` 的 debug.logs 能直接看到，
 * 这样群里出问题时不用去翻宿主日志（DSH 没有把插件日志写到文件）。
 * @param {Record<string, any>} hostLogger
 */
export function createRingLogger(hostLogger) {
    const key = Symbol.for('phi-plugin-dsh.log-ring')
    const ring = globalThis[key] || (globalThis[key] = [])
    const levels = new Set(['mark', 'info', 'warn', 'error', 'debug', 'green', 'red'])
    return new Proxy(hostLogger, {
        get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver)
            if (typeof value !== 'function') return value
            if (!levels.has(String(prop))) return value.bind(target)
            return (...args) => {
                try {
                    ring.push({
                        t: Date.now(),
                        level: String(prop),
                        msg: args.map(item => (item && item.message) ? item.message : String(item)).join(' ').slice(0, 400),
                    })
                    if (ring.length > 200) ring.splice(0, ring.length - 200)
                } catch { /* 记日志本身不能影响渲染 */ }
                return value.apply(target, args)
            }
        },
    })
}

/** 读取 logger 环形缓冲（最近在前）。 */
export function readLogRing(limit = 40) {
    const key = Symbol.for('phi-plugin-dsh.log-ring')
    const ring = globalThis[key] || []
    return ring.slice(-limit)
}

/**
 * 创建 DSH 平台适配器。
 * @param {{rootPath?: string, botName?: string, chromiumPath?: string, version?: string, redis?: any, logger?: Record<string, any>, puppeteerIdle?: number, puppeteerTimeout?: number}} [options]
 * @returns {PlatformAdapter}
 */
export function createDshAdapter(options = {}) {
    adapterOptions = { ...options }
    const memoryRedis = new FileRedis(options.redisFile || redisFile)
    const redis = options.redis || memoryRedis
    const rootPath = options.rootPath || process.cwd()
    const logger = createRingLogger(options.logger || console)

    /** @type {PlatformAdapter} */
    const adapter = {
        name: 'dsh',
        PluginBase: /** @type {any} */ (DshPluginBase),
        RendererBase: /** @type {any} */ (DshRenderer),
        redis,
        rootPath,
        logger: /** @type {any} */ (logger),

        segment: {
            image(data) {
                return /** @type {PhiSegment} */ ({ __phiSegment: true, type: 'image', data })
            },
            at(userId) {
                return /** @type {PhiSegment} */ ({ __phiSegment: true, type: 'at', userId: String(userId ?? '') })
            },
            markdown(text) {
                return /** @type {PhiSegment} */ ({ __phiSegment: true, type: 'markdown', text: dshifyMarkdown(text) })
            },
            text(text) {
                return /** @type {PhiSegment} */ ({ __phiSegment: true, type: 'text', text: String(text ?? '') })
            },
            button(...rows) {
                return /** @type {PhiSegment} */ ({ __phiSegment: true, type: 'button', rows })
            },
        },

        getBotConfig() {
            return {
                chromium_path: adapterOptions.chromiumPath || '',
                // 浏览器空闲 10 分钟就关掉的话，下一次查询又要重新启动 Edge（多等 0.5~1 秒）。
                // 这里放长到 6 小时：单实例内存占用不高，换来的是稳定的热渲染。
                puppeteer_idle: adapterOptions.puppeteerIdle ?? 6 * 60 * 60 * 1000,
                puppeteer_timeout: adapterOptions.puppeteerTimeout ?? 60000,
                name: adapterOptions.botName || 'phi-plugin',
            }
        },

        /** 渲染前把在线曲绘落到本地缓存，见 prefetchRenderImages 注释。 */
        prefetchRenderImages,

        getPackageVersion() {
            return adapterOptions.version || '1.0.2'
        },

        getBotNickname() {
            return adapterOptions.botName || 'phi-plugin'
        },

        getAdapterName() {
            return 'dsh'
        },

        getActiveRendererName() {
            return 'puppeteer'
        },

        hasPuppeteerService() {
            return false
        },

        hasButtonSegment() {
            return false
        },

        async getHostRenderer() {
            return null
        },

        isBotReady() {
            return true
        },

        /** @param {any} message */
        toPlatformMessage(message) {
            if (Array.isArray(message)) {
                return message
                    .filter(item => item !== false && item !== null && item !== undefined)
                    .map(item => adapter.toPlatformMessage(item))
            }
            if (!message || typeof message !== 'object' || !('__phiSegment' in message)) return message
            const seg = /** @type {PhiSegment} */ (message)
            if (seg.type === 'text' || seg.type === 'markdown') return seg.text
            return seg
        },

        /** @param {any} e */
        wrapEvent(e) {
            if (!e) return e
            const symbols = /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (e))
            if (symbols[wrappedSymbol]) return e
            if (typeof e.reply === 'function') {
                Object.defineProperty(e, rawReplySymbol, {
                    value: e.reply.bind(e),
                    enumerable: false,
                    configurable: true,
                })
            }
            e.reply = (/** @type {any} */ msg = '', /** @type {any} */ quote = false, /** @type {any} */ data = {}) =>
                adapter.reply(e, msg, { quote, ...data })
            e.platform = e.platform || 'dsh'
            e.userId = e.userId || e.user_id
            e.chatId = e.chatId || e.group_id || e.user_id
            e.chatType = e.chatType || (e.isGroup ? 'group' : 'private')
            e.text = e.text || e.msg || ''
            Object.defineProperty(e, wrappedSymbol, { value: true, enumerable: false, configurable: true })
            return e
        },

        /**
         * @param {any} e
         * @param {Record<string, any>} [patch]
         */
        cloneEvent(e, patch = {}) {
            const cloned = { ...e, ...patch }
            cloned.sink = e?.sink
            return adapter.wrapEvent(cloned)
        },

        /**
         * @param {any} e
         * @param {any} msg
         * @param {{quote?: boolean, rawReply?: boolean, [key: string]: any}} [options]
         */
        async reply(e, msg = '', options = {}) {
            if (process.env.PHI_DEBUG) console.error('[phi.dsh.reply] msg=', typeof msg, JSON.stringify(msg)?.slice(0, 160), 'sink=', Boolean(resolveSink(e)))
            if (!msg) return false
            const sink = resolveSink(e)
            if (!sink) return false
            const ok = emit(e, adapter.toPlatformMessage(msg))
            if (!ok) return false
            return { message_id: `dsh-${++messageCounter}`, messageId: `dsh-${messageCounter}` }
        },

        /**
         * @param {any} e
         * @param {any} msg
         * @param {boolean} [quote]
         * @param {Record<string, unknown>} [data]
         */
        async sendWithAt(e, msg, quote = false, data = {}) {
            return adapter.reply(e, msg, { quote, ...data })
        },

        /** @param {any} e @param {any} msg */
        async sendPrivate(e, msg) {
            return adapter.reply(e, msg, {})
        },

        /** @param {any} userId @param {any} msg */
        relpyPrivate(userId, msg) {
            const sink = currentSink
            if (!sink) return false
            collectPayload(adapter.toPlatformMessage(msg), sink)
            return true
        },

        /**
         * @param {any} target
         * @param {any} msg
         */
        async sendToChat(target, msg) {
            const sink = currentSink
            if (!sink) return false
            collectPayload(adapter.toPlatformMessage(msg), sink)
            return true
        },

        /** @param {any} e @param {any} userId */
        async pickMember() {
            return null
        },

        /** @param {any} e @param {any} sentMessage */
        async recall() {
            return false
        },

        /**
         * @param {any} e
         * @param {any[]} [msg]
         * @param {string} [dec]
         */
        async makeForwardMsg(e, msg = [], dec) {
            const sink = resolveSink(e)
            const parts = []
            if (dec) parts.push(dec)
            for (const item of asArray(msg)) {
                const segments = collectPayload(item, [])
                for (const segment of segments) {
                    if (segment.type === 'text' || segment.type === 'markdown') parts.push(segment.text)
                    else if (segment.type === 'image') parts.push('[图片]')
                }
            }
            const text = parts.join('\n')
            if (sink && text) sink.push({ type: 'text', text })
            return text
        },

        /** @param {number} ms */
        sleep(ms) {
            return new Promise(resolve => setTimeout(resolve, ms))
        },

        /**
         * @param {string} url
         * @param {string} file
         */
        async downFile(url, file) {
            const response = await fetch(url)
            if (!response.ok) throw new Error(`下载失败：HTTP ${response.status} ${url}`)
            const buffer = Buffer.from(await response.arrayBuffer())
            await fsp.mkdir(path.dirname(file), { recursive: true })
            await fsp.writeFile(file, buffer)
            return buffer
        },

        /** @param {string} dirname */
        mkdirs(dirname) {
            if (fs.existsSync(dirname)) return true
            fs.mkdirSync(dirname, { recursive: true })
            return true
        },

        /** @param {any} e @param {string} file @param {string} [filename] */
        async uploadFile(e, file, filename) {
            if (!fs.existsSync(file)) return false
            const sink = resolveSink(e)
            if (sink) {
                sink.push({
                    type: 'text',
                    text: `📎 附件：${filename || path.basename(file)}（${(fs.statSync(file).size / 1024 / 1024).toFixed(2)} MB）`,
                })
            }
            return { message_id: `dsh-file-${++messageCounter}` }
        },

        async restartBot() {
            return false
        },
    }

    activeAdapter = adapter
    return adapter
}

/**
 * 绑定一次调用的输出 sink，保证并发调用互不串台。
 * @param {any} e
 * @param {any[]} sink
 */
export function bindSink(e, sink) {
    Object.defineProperty(e, sinkSymbol, { value: sink, enumerable: false, configurable: true })
    currentSink = sink
    return e
}

/** @param {any[] | null} sink */
export function setCurrentSink(sink) {
    currentSink = sink
}

export { templateIdentity, pathToFileURL }
export default createDshAdapter
