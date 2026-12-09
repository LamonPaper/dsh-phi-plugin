import Config from '../components/Config.js';
import guessTips from './guessGame/guessTips.js';
import guessLetter from './guessGame/guessLetter.js';
import guessIll from './guessGame/guessIll.js';
import { forceClearGroup as clearLetterState } from './guessGame/guessLetter.js';
import { forceClearGroup as clearIllState } from './guessGame/guessIll.js';
import frib19 from './guessGame/frib19.js';
import getBanGroup from '../model/user/getBanGroup.js';
import phiPluginBase from '../components/baseClass.js';
import logger from '../components/Logger.js';
import { sendMessage } from '../model/render/message.js';
import { guessGameMessages } from '../model/render/messages.js';

/**
 * 各游戏及其自身支持的参数，按游戏分组写在这里：
 * - 提示猜曲 / tipgame：无参数
 * - 开字母 / ltr：后续内容直接吞掉（由字母游戏自己解析）
 * - 猜曲绘 / guess：-l 指定干扰难度
 * - 弗一把 / fib：难度与定数下限，可与游戏名连写（如 IN 14+、14.1、fib14.3）
 * 每个游戏名都放在独立捕获组里，start 取第一个命中的捕获组作为游戏名，
 * 参数只作用于所属游戏，不会互相串味。
 */
let games = [
    '(提示猜曲|tipgame)',
    '(ltr|letter|开字母).*',
    '(guess|猜曲绘)(?:\\s*\\-[lL]\\s*\\d+)?',
    '(弗一把|(?:[Ff][Rr][Ii][Bb][Ee][Rr][Gg])|(?:[Ff][Ii][Bb])|(?:[Ff][Rr][Ii]))(?:\\s*(?:(?:[Ee][Zz]|[Hh][Dd]|[Ii][Nn]|[Aa][Tt])(?:\\s*\\d+(?:\\.\\d+)?\\s*\\+?)?|\\d+(?:\\.\\d+)?\\s*\\+?))?',
].join('|')

/**@import {botEvent} from '../components/baseClass.js' */

/**
 * @typedef {Record<string, {gameType: string}>} GameList
 */

/**
 * 进行中的游戏列表
 * @type {GameList}
 */
let gameList = {}

/**
 * 调试用：记录 start 每次看到的群与游戏表，排查「明明没游戏却说有游戏」。
 * @type {{at: string, msg: string, group: string, keys: string[]}[]}
 */
const startTrace = []

/** 模块实例标记：用来确认桥接拿到的类和真正在分发的是不是同一份模块。 */
const GAMES_TAG = Math.random().toString(36).slice(2, 10)

/**
 * 某个群当前是否有进行中的猜曲游戏。
 * DSH 桥接用它判断「这条普通消息要不要转发给插件」——猜曲的答案是不带命令头的。
 * @param {string|number} groupId
 * @returns {boolean}
 */
export function hasActiveGame(groupId) {
    return Boolean(groupId && gameList[groupId])
}

/**
 * 当前进行中的游戏类型（没有则返回空串）。
 * @param {string|number} groupId
 * @returns {string}
 */
export function activeGameType(groupId) {
    return gameList[groupId]?.gameType ?? ''
}

/**
 * 调试用：列出当前所有进行中的游戏（键 + 类型）。
 * @returns {Record<string, string>}
 */
export function debugGames() {
    /** @type {Record<string, string>} */
    const out = {}
    for (const [key, value] of Object.entries(gameList)) out[key] = value?.gameType ?? '?'
    return out
}

export class phiGames extends phiPluginBase {
    constructor() {
        super({
            name: 'phi-games',
            dsc: 'phi-plugin 猜曲游戏',
            event: 'message',
            priority: 1000,
            rule: [
                {
                    reg: `^[#/](${Config.getUserCfg('config', 'cmdhead')})(\\s*)(?:${games})$`,
                    fnc: 'start'
                },
                {
                    reg: `^.*$`,
                    fnc: 'guess',
                    log: false
                },
                {
                    reg: `^[#/](出|开|翻|揭|看|翻开|打开|揭开|open)(\\s*)[a-zA-Z\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF\d\S]$`,
                    fnc: 'reveal'
                },
                {
                    reg: `^[#/](${Config.getUserCfg('config', 'cmdhead')})(\\s*)(tip|提示)$`,
                    fnc: 'getTip'
                },
                {
                    reg: `^[#/](${Config.getUserCfg('config', 'cmdhead')})(\\s*)(ans|答案|结束)$`,
                    fnc: 'ans'
                }
            ]
        })
    }

    /**
     * 当前群有没有进行中的游戏（供 DSH 桥接判断「这条普通消息是不是猜曲答案」）。
     * 必须挂在实例上：桥接那边拿到的是 runtime 载入的同一个实例，闭包里的 gameList 才是真的。
     * @param {botEvent} e
     * @returns {string} 游戏类型，没有进行中的游戏时为空串
     */
    activeGameTypeOf(e) {
        return gameList[e?.group_id]?.gameType ?? ''
    }

    /** 调试用：最近若干次 start 看到的游戏表快照。 */
    debugTrace() {
        return startTrace.slice()
    }

    /** 调试用：本模块实例的标记。 */
    debugTag() {
        return GAMES_TAG
    }

    /** 调试用：把当前实例闭包里的游戏列表原样吐出来。 */
    debugGameList() {
        /** @type {Record<string, string>} */
        const out = {}
        for (const [key, value] of Object.entries(gameList)) out[key] = value?.gameType ?? '?'
        return out
    }

    /**
     * 开始游戏
     * @param {botEvent} e 
     * @returns 
     */
    async start(e) {
        startTrace.push({
            at: new Date().toISOString(),
            msg: String(e?.msg ?? ''),
            group: String(e?.group_id ?? ''),
            keys: Object.keys(gameList),
            entry: gameList[String(e?.group_id ?? '')] ? JSON.stringify(gameList[String(e?.group_id ?? '')]) : 'NONE',
        })
        if (startTrace.length > 20) startTrace.shift()
        const head = Config.getUserCfg('config', 'cmdhead')
        /** games 中每个游戏名都是独立捕获组，取第一个命中的捕获组即为本次游戏名 */
        const matched = String(e.msg ?? '').match(new RegExp(`^[#/](${head})(\\s*)(?:${games})$`))
        const msg = matched?.slice(3).find(value => value !== undefined) ?? ''
        if (!e.group_id) {
            sendMessage(e, guessGameMessages.start.groupOnly, { at: true })
            return false
        }
        if (gameList[e.group_id]) {
            sendMessage(e, guessGameMessages.start.otherGameRunning(), { at: true })
            return false
        }
        if (!msg) {
            return false
        }
        /** 弗一把的英文别名大小写不敏感 */
        const gameName = msg.toLowerCase()
        switch (gameName) {
            case "tipgame":
            case "提示猜曲": {

                if (await getBanGroup.get(e, 'tipgame')) {
                    sendMessage(e, guessGameMessages.start.banned, { at: true })
                    return false
                }

                return await guessTips.start(e, gameList)
            }
            case "guess":
            case "猜曲绘": {

                if (await getBanGroup.get(e, 'guessgame')) {
                    sendMessage(e, guessGameMessages.start.banned, { at: true })
                    return false
                }

                return await guessIll.start(e, gameList)
            }
            case "弗一把":
            case "friberg":
            case "fib":
            case "fri": {

                if (await getBanGroup.get(e, 'fribgame')) {
                    sendMessage(e, guessGameMessages.start.banned, { at: true })
                    return false
                }

                return await frib19.start(e, gameList)
            }
            default: {
                if (gameName.startsWith("ltr") || gameName.startsWith("letter") || gameName.startsWith("开字母")) {

                    if (await getBanGroup.get(e, 'ltrgame')) {
                        sendMessage(e, guessGameMessages.start.banned, { at: true })
                        return false
                    }

                    return await guessLetter.start(e, gameList)
                }
                return false
            }
        }
    }


    /**
     * 翻开字母
     * @param {botEvent} e 
     * @returns 
     */
    async reveal(e) {
        if (!e.isGroup || !e.group_id) {
            sendMessage(e, guessGameMessages.reveal.groupOnly, { at: true })
            return false
        }
        switch (gameList[e.group_id]?.gameType) {
            case "guessLetter": {
                return await guessLetter.reveal(e, gameList)
            }
            default: {
                return false
            }
        }
    }


    /**
     * 猜测
     * @param {botEvent} e 
     * @returns 
     */
    async guess(e) {
        /**过滤特殊消息 */
        if (!e.msg) {
            return false;
        }
        if (!e.group_id) {
            return false
        }
        switch (gameList[e.group_id]?.gameType) {
            case "guessTips": {
                logger.info(`[phi-games][guess][tips] ${e.msg}`)
                return await guessTips.guess(e, gameList)
            }
            case "guessLetter": {
                logger.info(`[phi-games][guess][letter] ${e.msg}`)
                return await guessLetter.guess(e, gameList)
            }
            case "guessIll": {
                logger.info(`[phi-games][guess][ill] ${e.msg}`)
                return await guessIll.guess(e, gameList)
            }
            case "frib19": {
                logger.info(`[phi-games][guess][frib] ${e.msg}`)
                return await frib19.guess(e, gameList)
            }
            default: {
                return false
            }
        }
    }


    /**
     * 获取提示
     * @param {botEvent} e 
     * @returns 
     */
    async getTip(e) {
        if (!e.group_id) {
            return false
        }
        switch (gameList[e.group_id]?.gameType) {
            case "guessTips": {
                return await guessTips.getTip(e, gameList)
            }
            case "guessLetter": {
                return await guessLetter.getTip(e, gameList)
            }
            default: {
                return false
            }
        }
    }


    /**
     * 结束游戏
     * @param {botEvent} e 
     * @returns 
     */
    async ans(e) {
        if (!e.group_id) {
            return false
        }
        switch (gameList[e.group_id]?.gameType) {
            case "guessTips": {
                return await guessTips.ans(e, gameList)
            }
            case "guessLetter": {
                return await guessLetter.ans(e, gameList)
            }
            case "guessIll": {
                return await guessIll.ans(e, gameList)
            }
            case "frib19": {
                return await frib19.ans(e, gameList)
            }
            default: {
                // 兜底清理：有时上游只删了 gameList，游戏自己的答案表还留着，
                // 那个群就会一直提示「请不要重复发起」。ans 顺便把残留状态一起清掉。
                const cleared = [clearIllState(e.group_id), clearLetterState(e.group_id)].filter(Boolean).length
                if (cleared > 0) logger.warn(`[phi guess] 已清理 ${cleared} 份残留的游戏状态：${e.group_id}`)
                sendMessage(e, guessGameMessages.ans.noneRunning)
                return false
            }
        }
    }
}
