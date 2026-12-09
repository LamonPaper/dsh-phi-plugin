import Config from '../../components/Config.js'
import { UserCredentials } from '../user/userCredentials.js';
import Save from "../save/Save.js";
import logger from "../../components/Logger.js";
import { canUseApi } from '../user/apiPermission.js';
import platform from "../../components/platform/index.js";
import { sendMessages } from "./messages.js";
import { sendMessage } from './message.js'

/**
 * 云存档同步是有代价的：每次查分都要把完整历史推给 API、再拉回增量，
 * 活跃账号的历史条目很多时单这条链路就要一两秒，连着查几次会明显觉得慢。
 * 这里给同一用户一个很短的缓存窗口（默认 20 秒）：
 * 连续查询（b19 → rks → score）共享一次同步，打完歌过 20 秒再查就能看到新成绩。
 */
const apiSaveCache = new Map()
const API_SAVE_CACHE_MS = 20 * 1000

/** @param {string} key */
function readApiSaveCache(key) {
    const hit = apiSaveCache.get(key)
    if (!hit) return null
    if (Date.now() - hit.at > API_SAVE_CACHE_MS) {
        apiSaveCache.delete(key)
        return null
    }
    return hit.value
}

/** @param {string} key @param {any} value */
function writeApiSaveCache(key, value) {
    if (apiSaveCache.size > 500) {
        for (const [k, v] of apiSaveCache) if (Date.now() - v.at > API_SAVE_CACHE_MS) apiSaveCache.delete(k)
    }
    apiSaveCache.set(key, { at: Date.now(), value })
}

class send {

    /**
     * 普通回复，统一经过平台接口。
     * @param {*} e
     * @param {*} msg
     * @param {boolean} [quote=false]
     * @param {{}} [data={}]
     */
    static async reply(e, msg, quote = false, data = {}) {
        e = platform.wrapEvent(e)
        return platform.reply(e, msg, { quote, ...data })
    }

    /**
     * 私聊省略@
     * @param {*} e 
     * @param {*} msg 
     * @param {boolean} [quote=false] 是否引用回复
     * @param {{}} [data={}] recallMsg等
     */
    static async send_with_At(e, msg, quote = false, data = {}) {
        e = platform.wrapEvent(e)
        return platform.sendWithAt(e, msg, quote, data)
    }

    /**
     * 检查存档部分
     * @param {*} e 
     * @param {Number} [ver] 存档版本
     * @param {boolean} [send=true] 是否发送提示
     * @returns {Promise<{save: Save, history: import("../save/saveHistory.js").default}|false>} 存档、历史或失败
     */
    static async getsave_result(e, ver = undefined, send = true) {

        let user_save = null
        const credentials = UserCredentials.fromEvent(e)
        let sessionToken = await credentials.getSessionToken()
        const allowApi = await canUseApi(e)
        if (allowApi) {
            const cacheKey = `${e?.user_id ?? e?.userId ?? ''}:${sessionToken ?? ''}`
            const cached = readApiSaveCache(cacheKey)
            if (cached) {
                if (ver && (!cached.save.Recordver || cached.save.Recordver < ver)) {
                    if (send) await sendMessage(e, sendMessages.needUpdate(), { at: true })
                    return false
                }
                return { save: cached.save, history: cached.history }
            }
            try {
                user_save = await credentials.getUpdatedSaveFromApi()
                if (user_save) {
                    writeApiSaveCache(cacheKey, user_save)
                    if (ver && (!user_save.save.Recordver || user_save.save.Recordver < ver)) {
                        if (send) await sendMessage(e, sendMessages.needUpdate(), { at: true })
                        return false
                    }
                    return { save: user_save.save, history: user_save.history }
                }
            } catch (/**@type {any} */ err) {
                logger.warn(`[phi-plugin] getUpdatedSaveFromApi `, err)
            }
        }

        if (!sessionToken) {
            if (send) {
                await sendMessage(e, sendMessages.needSessionToken(), { at: true })
            }
            return false
        }

        user_save = await credentials.getUpdatedSaveFromLocal(sessionToken)


        if (!user_save || (ver && (!user_save.save.Recordver || user_save.save.Recordver < ver))) {
            if (send) {
                await sendMessage(e, sendMessages.needUpdate(), { at: true })
            }
            return false
        }

        return { save: user_save.save, history: user_save.history }
    }

    /**
     * 转发到私聊
     * @param {any} e 消息数组e
     * @param {any} msg 发送内容
     */
    static async pick_send(e, msg) {
        try {
            e = platform.wrapEvent(e)
            await platform.sendPrivate(e, msg)
            await platform.sleep(500)
        } catch (err) {
            logger.error(err)
            await sendMessage(e, sendMessages.forwardFailed, { at: true })
        }
    }

}

export default send
