"use strict";

var HUB = "/mnt/android/sdcard/Download/Operit/bridge_hub/";
var CFG_PATH = HUB + "rt_config.json";
var DEFAULT_CFG = { accounts: [ { name: "wx-1", channel: "wechat", enabled: true, chatId: "" }, { name: "pub-1", channel: "public", enabled: true, port: 8789, token: "", chatId: "" } ] };

var state = { running: false, gen: 0, seen: [], logLines: [], accounts: [], received: 0, replied: 0, seeds: {}, cfgOverride: null, retry: [], wxExpired: {}, msgs: {} };
var chatQueues = {};
var CHANNEL = "bridge_hub.service";
var __ipcReady = false;
function ensureIpc() {
    if (__ipcReady) return true;
    try { ToolPkg.ipc.on(CHANNEL, handleRequest); __ipcReady = true; return true; } catch (eIp) { return false; }
}
var __UI = null, __UI_ERR = "";
try { __UI = require("./ui/bridge_settings/index.ui.js"); }
catch (eU) { __UI_ERR = String(eU && eU.message ? eU.message : eU); try { console.log("[bridge] ui require failed: " + __UI_ERR); } catch (e2) {} }
var __UI_KIND = (__UI === null) ? "null" : (typeof __UI);
var __UI_KEYS = (__UI && typeof __UI === "object") ? Object.keys(__UI).join(",") : "";
var __UI_HAS_DEFAULT = !!(__UI && __UI.default);
function __pickScreen() {
    if (!__UI) return null;
    if (__UI.default) return __UI.default;
    if (__UI.Screen) return __UI.Screen;
    if (typeof __UI === "function") return __UI;
    return null;
}
// 注册成功必须落 __ipcReady，否则下面的重试定时器永远不知道该停。
try { ensureIpc(); } catch (e) { try { console.log("[bridge] ipc " + errText(e)); } catch (e2) {} }

function errText(e) { return String(e && e.message ? e.message : e); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
// [fix] 拼 shell 命令前统一单引号转义：账号名/回收站目录名来自 UI 输入，
// 含空格或单引号会让命令拆错，理论上还能注入。
function shq(s) {
    return "'" + String(s === null || s === undefined ? "" : s).replace(/'/g, "'" + String.fromCharCode(92, 39) + "'") + "'";
}

// ===== 公共小工具：同一件事只说一遍 =====
// 账号目录：所有状态文件都在 accounts/<账号名>/ 下，以前手拼了几十遍
function apDir(name) { return HUB + "accounts/" + name + "/"; }
function ap(name, file) { return apDir(name) + (file || ""); }
// 宿主 VFS 只认 /mnt/android/sdcard，界面里贴的却是 /storage/emulated/0。
// 第二个替换必须锚在开头，否则会把刚生成的 /mnt/android/sdcard 里的 /sdcard/ 再换一次，
// 变成 /mnt/android/mnt/android/sdcard/…，出站文件当年就是这么一直 MISS 的。
function __vp(p) {
    return String(p === null || p === undefined ? "" : p)
        .replace("/storage/emulated/0", "/mnt/android/sdcard")
        .replace(/^\/sdcard\//, "/mnt/android/sdcard/");
}
function __vpBack(p) {
    return String(p === null || p === undefined ? "" : p).replace("/mnt/android/sdcard", "/storage/emulated/0");
}

// 角色卡 / 角色组绑定：平台在「新建对话」时用 input 注入，结构是
//   {"com.operit.character_cards": {version:1, selection:"card:<id>" | "group:<id>"}}
// 这是官方 qqbot 的同款做法（它也是这么绑卡的），照搬一份省得每个通道各写一套。
// 没绑就返回 null，createNew 不带 input，行为跟以前完全一致。
function __charInput(name) {
    var c = liveCfg(name);
    // liveCfg 走的是内存里的配置快照；插件刚启动、配置还没加载时会拿到 null。
    // 那种情况下静默不绑卡，事后完全看不出原因，所以留一行日志。
    if (!c) { void rlog("CHAR_CFG_MISS " + name); return null; }
    var sel = String(c.charSel || "").trim();
    if (!sel) return null;
    var o = {};
    o["com.operit.character_cards"] = { version: 1, selection: sel };
    return o;
}
async function __newChat(name) {
    var opt = { setAsCurrentChat: false };
    var inp = __charInput(name);
    if (inp) opt.input = inp;
    try {
        return await Tools.Chat.createNew(opt);
    } catch (e) {
        // 角色卡插件被停用、卡被删了，带 input 会直接建不出对话。
        // 这时退回「不绑卡」再试一次：宁可这一轮没身份，也不能让一条失效的
        // 角色卡把整个账号堵死（三个通道都靠这个函数建对话）。
        if (!inp) throw e;
        await rlog("CHAR_INPUT_FAIL " + name + " " + errText(e));
        return await Tools.Chat.createNew({ setAsCurrentChat: false });
    }
}
// [fix] 平台 agentStatus 实际返回的是 {isIdle, isProcessing, state:"processing"}，
// 旧代码查的 executing / running / isExecuting 三个字段根本不存在，
// 于是永远判「不忙」——这就是 9 秒后掐掉正在生成那一轮的直接原因。
// 这里统一成一个判定函数，新旧字段都认。
function __isBusy(st) {
    if (!st) return false;
    if (st.executing || st.running || st.isExecuting) return true;
    if (st.isProcessing) return true;
    if (st.isIdle === false) return true;
    var sc = String(st.state || "");
    return sc === "processing" || sc === "executing" || sc === "running";
}

// 平台有两种返回结构，成败字段位置不一样：
//   Files.write → FileApplyResultData { operation: FileOperationData, ... }，成败在 r.operation.successful
//   Files.move / deleteFile / mkdir / copy → FileOperationData { operation: string, successful: bool }，成败在 r.successful
// 失败时可能既不抛异常、也不生效，只凭「没抛异常」判定成功会静默丢配置。
function __opOk(r) {
    try {
        if (typeof r.successful === "boolean") return r.successful;
        if (r && r.operation && typeof r.operation.successful === "boolean") return r.operation.successful;
    } catch (e) { }
    return true;
}
async function writeFile(p, c) {
    var txt = String(c);
    try {
        var r1 = await Tools.Files.write(p, txt);
        if (__opOk(r1)) { state.io = "Files.write"; return true; }
        state.ioErr = String((r1 && r1.operation && r1.operation.details) || "write failed");
    } catch (e) { state.ioErr = errText(e); }
    try {
        var r2 = await Tools.Files.write(p, txt, false);
        if (__opOk(r2)) { state.io = "Files.write(retry)"; return true; }
        state.ioErr = String((r2 && r2.operation && r2.operation.details) || "write failed");
    } catch (e2) { state.ioErr = errText(e2); }
    return false;
}
// 读一个「还没生成」的文件（首次运行的各种 *.json）是正常现象，不是 IO 故障。
// 原来一律记进 state.ioErr，而它从来不清，状态页就长期挂一个早就恢复了的假红灯。
function __ioErrSet(e) {
    var m = String(errText(e) || "");
    if (/does not exist|not exist|no such file|ENOENT/i.test(m)) return;
    state.ioErr = m;
}
async function readFile(p) {
    try {
        var r = await Tools.Files.read(p);
        if (r && typeof r.content === "string") { state.io = "Files.read"; state.ioErr = ""; return r.content; }
        if (typeof r === "string") { state.ioErr = ""; return r; }
    } catch (e) { __ioErrSet(e); }
    try {
        var r2 = await Tools.Files.read({ path: p, environment: "android" });
        if (r2 && typeof r2.content === "string") { state.io = "Files.read(env)"; state.ioErr = ""; return r2.content; }
    } catch (e2) { __ioErrSet(e2); }
    return "";
}
var SEEN_PATH = HUB + "rt_seen.json";
// [fix] 内存里 state.seen 最多保留 1024 条，但原先只持久化最后 500 条，
// 重启后丢失 524 条去重记录，可能造成旧消息被重复处理。改为与内存上限一致。
var SEEN_KEEP = 1024;
// Tools.Files.exists 返回的是 { path, exists, isDirectory, size } 对象，不是布尔值。
// 直接拿它当条件判断永远为真，会让「目录还在不在」「删除成没成功」全部判错，统一走这里。
async function fsExists(p) {
    var r = await Tools.Files.exists(p);
    if (r && typeof r === "object") {
        if (typeof r.exists === "boolean") return r.exists;
        return true;
    }
    return !!r;
}
async function saveSeen() {
    try { var arr = state.seen.slice(-SEEN_KEEP); await writeFile(SEEN_PATH, JSON.stringify(arr)); } catch (e) {}
}
async function loadSeen() {
    try {
        var txt = await readFile(SEEN_PATH);
        if (!txt) return;
        var arr = JSON.parse(txt);
        if (Array.isArray(arr)) { state.seen = arr.slice(-SEEN_KEEP); await rlog("SEEN_LOAD " + state.seen.length); }
    } catch (e) {}
}

// 「这条消息处理过了吗 / 记下它处理过了」：全插件只留这两个入口。
// 原来「push + 超上限 shift + 异步落盘」这三句在微信、飞书、QQ 里手写了 13 遍，
// 判重又写了 4 遍 —— 改一次缓冲策略要改 17 个地方，漏一个就是重复回复。
function __seenHas(key) {
    return !!key && state.seen.indexOf(key) !== -1;
}
function __markSeen(key) {
    if (!key) return;
    state.seen.push(key);
    while (state.seen.length > SEEN_KEEP) state.seen.shift();
    void saveSeen();
}
// [fix] 日志改为缓冲批量写。原先每条日志都要先读一次 rt.log 再整体写回
// （300KB 时单条就是 600KB IO，整体 O(n^2)），而且依赖 Tools.Files.append 是否存在。
// 现在攒最多 800ms 一次写入，并按累计字节轮转体积。
var __logBuf = [];
var __logTimer = null;
var __logBusy = false;
var __logBytes = 0;
async function __flushLog() {
    if (__logBusy) return;
    if (!__logBuf.length) return;
    __logBusy = true;
    var chunk = __logBuf.join("");
    __logBuf = [];
    try {
        var appended = false;
        try {
            if (typeof Tools.Files.append === "function") {
                await Tools.Files.append(HUB + "rt.log", chunk);
                appended = true;
                state.io = "Files.append";
            }
        } catch (eA) { appended = false; }
        if (!appended) {
            var old = await readFile(HUB + "rt.log");
            if (old.length > 300000) old = old.slice(-150000);
            await writeFile(HUB + "rt.log", old + chunk);
        }
        __logBytes += chunk.length;
        if (__logBytes > 150000) {
            __logBytes = 0;
            try {
                var cur = await readFile(HUB + "rt.log");
                if (cur.length > 300000) await writeFile(HUB + "rt.log", cur.slice(-150000));
            } catch (eT) { }
        }
    } catch (eL) { } finally {
        __logBusy = false;
        // 正在写的时候又攒了新日志：这里必须再排一次。原来直接 return，
        // 之后如果一直没新日志，缓冲里最后几条就永远不落盘了。
        if (__logBuf.length && !__logTimer) {
            try { __logTimer = setTimeout(function () { __logTimer = null; void __flushLog(); }, 300); } catch (eR2) { }
        }
    }
}
function rlog(msg) {
    var line = new Date().toISOString().slice(11, 19) + " " + msg;
    try { state.logLines.push(line); if (state.logLines.length > 400) state.logLines.shift(); } catch (e) { }
    try { __logBuf.push(line + String.fromCharCode(10)); } catch (eB) { }
    if (!__logTimer) {
        try { __logTimer = setTimeout(function () { __logTimer = null; void __flushLog(); }, 800); }
        catch (eS) { void __flushLog(); }
    }
    return Promise.resolve();
}
// 通道元数据：type（account.json 里的类型）、chan（内部 channel 名）、
// name（界面中文名）、prefix（新建账号时的名字前缀）。
// 加一个通道只改这张表 —— 之前同一件事散在 9 个地方，加飞书时漏了 typeLabel，靠补丁才补上。
var CHANNELS = {
    qq: {
        type: "qq", chan: "qq", name: "QQ", prefix: "qq", port: false, mark: "QQ",
        hint: "需要 QQ 开放平台的 AppID + AppSecret，用 WebSocket 长连接收消息"
    },
    wechat: {
        type: "wechat", chan: "wechat", name: "微信", prefix: "wx", port: false, mark: "微",
        hint: "扫码登录后自动长轮询，已有凭证可以直接导入"
    },
    feishu: {
        type: "feishu", chan: "feishu", name: "飞书", prefix: "fs", port: false, mark: "飞",
        hint: "需要企业自建应用的 AppID + AppSecret，事件订阅选「长连接」"
    },
    public: {
        type: "public", chan: "http", name: "公开接口", prefix: "pub", port: true, mark: "API",
        hint: "本机监听一个端口，给外部程序走 OpenAI 兼容协议调用"
    }
};
function CH_OF_TYPE(t) { return CHANNELS[String(t || "")] || CHANNELS.wechat; }
function CH_OF_CHAN(c) {
    var key = String(c || "");
    for (var k in CHANNELS) {
        if (Object.prototype.hasOwnProperty.call(CHANNELS, k) && CHANNELS[k].chan === key) return CHANNELS[k];
    }
    return CHANNELS.wechat;
}
function __chanType(chan) { return CH_OF_CHAN(chan).type; }
var PLOG = HUB + "rt_plugin.log";
async function loadJson(p, def) { try { var t = await readFile(p); if (!t) return def; return JSON.parse(t); } catch (e) { return def; } }

function normalize(cfg) {
    if (cfg && Array.isArray(cfg.accounts)) return cfg;
    var out = { accounts: [] };
    if (cfg && cfg.wechat && cfg.wechat.enabled !== false) out.accounts.push({ name: (cfg.wechat.account || "wx-1"), channel: "wechat", enabled: true, chatId: "" });
    if (cfg && cfg.public && cfg.public.enabled) out.accounts.push({ name: "pub-1", channel: "public", enabled: true, port: cfg.public.port || 8789, token: cfg.public.token || "", chatId: cfg.public.chatId || "" });
    if (!out.accounts.length) out = JSON.parse(JSON.stringify(DEFAULT_CFG));
    return out;
}


async function ask(chatId, text, atts) {
    var hard = Number((state.cfg && state.cfg.aiTimeoutMs) || 600000);
    var _att = (atts && atts.length) ? atts : [];
    var req = { kind: "submit", chatId: chatId, runtime: "main",
        input: { text: text, attachments: _att, replyToMessageTimestamp: null },
        turn: { kind: "execute" }, notifyReply: false };
    var t0 = Date.now();
    var done = false;
    var result = null;
    // [fix] 记录注入前的消息条数，后面只认「这条之后」的 AI 消息，
    // 避免把上一轮的旧回复当成本轮结果重复发出去。
    var _baseN = 0;
    try {
        var _bm = await Tools.Chat.getMessages(chatId, { order: "asc" });
        _baseN = (_bm && _bm.messages) ? _bm.messages.length : 0;
    } catch (eB0) { _baseN = 0; }
    Tools.Chat.sendMessage(req).then(function (r) { done = true; result = r; })
        .catch(function (e) { done = true; result = { __err: errText(e) }; });
    var idleN = 0;
    var hardHit = false;
    var dbText = "";
    var dbLen = -1;
    var dbStable = 0;
    while (!done) {
        await sleep(3000);
        if (done) break;
        var el = Date.now() - t0;
        var busy = true;
        var st = null;
        try {
            st = await Tools.Chat.agentStatus(chatId);
            busy = __isBusy(st);
        } catch (e) { busy = true; }
        if (busy) {
            idleN = 0;
        } else {
            idleN++;
            if (idleN === 3) {
                await rlog("ASK_IDLE_OBSERVED " + chatId + " ms=" + el + " st=" + JSON.stringify(st || {}).slice(0, 160));
            }
        }
        // [fix] 平台有时整轮结束也不 resolve sendMessage（ask 会一直挂着，
        // 于是这条回复根本不会发给 QQ）。这里同时盯数据库：只要本轮之后的 AI
        // 正文已经出现、长度两次一致且平台不忙，就当这一轮完成，直接用库里的正文。
        try {
            var _txt = await __lastAiText(chatId, _baseN);
            if (_txt) {
                if (_txt.length === dbLen) dbStable++; else { dbStable = 0; dbLen = _txt.length; }
                if (dbStable >= 1 && !busy) {
                    dbText = _txt;
                    await rlog("ASK_DB_READY " + chatId + " len=" + _txt.length + " ms=" + el);
                    break;
                }
            } else { dbLen = -1; dbStable = 0; }
        } catch (eD) { }
        if (el > hard) {
            hardHit = true;
            await rlog("ASK_HARD_TIMEOUT " + chatId + " ms=" + el + " st=" + JSON.stringify(st || {}).slice(0, 160));
            break;
        }
    }
    // 从库里读到正文就不用 cancel，也不用再等 Promise
    if (!done && dbText) {
        await rlog("ASK_FROM_DB " + chatId + " len=" + dbText.length + " ms=" + (Date.now() - t0));
        return dbText;
    }
    if (!done && hardHit) {
        await rlog("ASK_CANCEL_BEGIN " + chatId + " ms=" + (Date.now() - t0));
        try { await Tools.Chat.cancel(chatId); } catch (e) { await rlog("ASK_CANCEL_ERR " + chatId + " " + errText(e)); }
        await rlog("ASK_CANCEL_DONE " + chatId + " ms=" + (Date.now() - t0));
        var waitN = 0;
        while (!done && waitN < 20) { await sleep(1000); waitN++; }
        // [fix] cancel 之后必须等平台真的空闲再放行，否则队列里的下一条消息注入
        // 会再次抢占还没停下来的这一轮，症状仍然是「思考有、正文空」。
        var idleWait = 0;
        while (idleWait < 30) {
            var stI = null;
            try { stI = await Tools.Chat.agentStatus(chatId); } catch (eI) { break; }
            var bI = __isBusy(stI);
            if (!bI) break;
            await sleep(1000);
            idleWait++;
        }
        if (idleWait >= 30) await rlog("ASK_STILL_BUSY " + chatId);
    }
    await rlog("ASK_SETTLE " + chatId + " done=" + done + " hard=" + hardHit + " ms=" + (Date.now() - t0));
    if (result && result.__err) throw new Error(result.__err);
    if (result === null || result === undefined) return "";
    return __pickText(result);
}

// [fix] 从对话里取回「最后一条用户消息之后」的 AI 正文。
// 用于失败重试：不再把同一条消息重新注入对话（那会产生重复的用户气泡、
// 还可能抢占上一轮），只把已经生成好的正文读回来。
async function __lastAiText(chatId, fromIdx) {
    if (!chatId) return "";
    try {
        var r = await Tools.Chat.getMessages(chatId, { order: "asc" });
        var arr = (r && r.messages) || [];
        var _start = Number(fromIdx || 0);
        if (_start < 0) _start = 0;
        for (var i = arr.length - 1; i >= _start; i--) {
            var m = arr[i] || {};
            var sd = String(m.sender || "");
            if (sd === "user") break;
            if (sd === "ai" || sd === "assistant") {
                return String(m.content || "").trim();
            }
        }
    } catch (e) { await rlog("LASTAI_ERR " + chatId + " " + errText(e)); }
    return "";
}
async function __recoverReply(chatId, tries) {
    var n = Number(tries || 3);
    for (var i = 0; i < n; i++) {
        var t = await __lastAiText(chatId);
        if (t) return t;
        if (i < n - 1) await sleep(2000);
    }
    return "";
}

// ===== 未送达回复补偿（启动时回头补发） =====
// 场景：插件/App 在「AI 已经生成完、还没发到 QQ」的这段时间被重启或被杀，
// 于是对话里有正文、手机上却收不到。这里在启动后扫一遍最近对话，
// 把「最后一条 AI 正文、且台账里没记过已发」的补发出去。
var SENT_PATH = HUB + "sent_state.json";
async function __sentLoad() { return await readJsonSafe(SENT_PATH, {}); }
// [fix] 原来用消息 timestamp 判断「发没发过」，但平台返回的 timestamp 并不可靠
// （实测台账里会是好几天前的值），导致刚漏掉的回复被判成「已发」而跳过。
// 改成给正文算一个内容指纹：内容相同就认为已发过，内容不同就补发。
function __hashText(t) {
    var s2 = String(t === null || t === undefined ? "" : t);
    var probe = s2.length > 400 ? (s2.slice(0, 200) + "|" + s2.slice(-200)) : s2;
    var h = 0;
    for (var i = 0; i < probe.length; i++) {
        h = ((h << 5) - h + probe.charCodeAt(i)) | 0;
    }
    return String(h) + ":" + String(s2.length);
}
async function __sentMarkHash(name, hash, len) {
    try {
        var d = await readJsonSafe(SENT_PATH, {});
        d[name] = { lastHash: String(hash || ""), len: Number(len || 0), at: Date.now() };
        await writeJson(SENT_PATH, d);
    } catch (e) { }
}
function __tsMs(v) {
    var t = Number(v || 0);
    if (!t) return 0;
    return t < 1e12 ? Math.round(t * 1000) : Math.round(t);
}
async function __peerSave(name, obj) {
    try { await writeJson(ap(name, "last_peer.json"), obj); } catch (e) { }
}
// ===== 出站文件（微信 iLink） =====
// 照官方 wechat 插件的流程：本地读二进制 → AES-ECB 加密 → getuploadurl 拿上传地址
// → 密文 POST 到 CDN（响应头 x-encrypted-param 就是对方的下载凭证）→ sendmessage 带 file_item。
// 普通音频一律当文件发；原生语音要 silk，不做。
function __wxB64(s2) {
    var al = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    var out = "";
    for (var i = 0; i < s2.length; i += 3) {
        var a = s2.charCodeAt(i), b = s2.charCodeAt(i + 1), c = s2.charCodeAt(i + 2);
        var bits = (a << 16) | ((b || 0) << 8) | (c || 0);
        out += al[(bits >>> 18) & 63] + al[(bits >>> 12) & 63];
        out += (i + 1 < s2.length) ? al[(bits >>> 6) & 63] : "=";
        out += (i + 2 < s2.length) ? al[bits & 63] : "=";
    }
    return out;
}
function __b64Len(x) {
    var n = String(x || "").length;
    if (!n) return 0;
    var pad = (x.charAt(n - 1) === "=") ? ((n > 1 && x.charAt(n - 2) === "=") ? 2 : 1) : 0;
    return Math.max(0, Math.floor(n * 3 / 4) - pad);
}
// 扩展名 → 种类只判定一次。QQ 那边要数字枚举、微信这边要字面量，
// 所以判扩展名的表放一份，各通道自己的返回值映射留在各自函数里。
function __extKind(n) {
    var x = String(n || "").toLowerCase();
    if (/\.(jpg|jpeg|png|gif|webp|bmp)$/.test(x)) return "image";
    if (/\.(mp4|mov|m4v)$/.test(x)) return "video";
    if (/\.(silk|amr)$/.test(x)) return "voice";
    return "file";
}
// 微信的 sendmessage 只认 image / video / file 三种，语音不单独走这里。
function __wxKindOf(n) {
    var k = __extKind(n);
    return (k === "image" || k === "video") ? k : "file";
}
// [fix] 出站文件别再拿 Tools.Files.info().size 当「文件在不在」的判据。
// 实测 info 的返回形状不稳定（{size} / {details:{size}} / {operation:{details:{size}}} 都出现过），
// 取不到就直接被判成 QQ_FILE_MISS，文件明明在也发不出去。改成「能读出字节才算存在」：
// readBinary 拿到 base64，长度就是大小，一步到位；info 只当补充。
async function __fileB64(vp) {
    try {
        if (!Tools.Files || typeof Tools.Files.readBinary !== "function") return { ok: false, why: "平台没有 readBinary" };
        var bin = await Tools.Files.readBinary(vp);
        var b64 = String((bin && (bin.contentBase64 || bin.base64)) || "");
        if (!b64) return { ok: false, why: "readBinary 返回空" };
        return { ok: true, b64: b64, size: Math.floor(b64.length * 3 / 4) };
    } catch (e) { return { ok: false, why: errText(e) }; }
}
async function __fileSize(vp) {
    // 平台 info() 的返回形状换过好几次：{size} / {details:{size}} /
    // {operation:{details:{size}}} / {data:{size}}。与其每坏一次补一个分支，
    // 直接在返回对象里找第一个数字型的 size（限深度和节点数，别在大对象里空转）。
    function pick(o, depth, budget) {
        if (!o || typeof o !== "object" || depth > 4) return 0;
        budget.n++;
        if (budget.n > 60) return 0;
        var n = Number(o.size);
        if (n > 0) return n;
        for (var k in o) {
            if (!Object.prototype.hasOwnProperty.call(o, k) || k === "size") continue;
            var v = pick(o[k], depth + 1, budget);
            if (v > 0) return v;
        }
        return 0;
    }
    try {
        var info = await Tools.Files.info(vp);
        return pick(info, 0, { n: 0 });
    } catch (e) { }
    return 0;
}
async function __wxSendFile(a, to, ctx, path) {
    var fn = String(path || "").split("/").pop() || "file";
    try {
        if (typeof CryptoJS === "undefined" || !CryptoJS || !CryptoJS.binary) { await rlog("WX_FILE_NO_CRYPTO " + a.name); return false; }
        if (!Tools.Files || typeof Tools.Files.readBinary !== "function") { await rlog("WX_FILE_NO_READBIN " + a.name); return false; }
        var vp = __vp(path);
        var rdW = await __fileB64(vp);
        if (!rdW.ok) { await rlog("WX_FILE_READ_FAIL " + a.name + " " + fn + " " + rdW.why); return false; }
        var sz = rdW.size;
        if (sz > 26214400) { await rlog("WX_FILE_TOOBIG " + a.name + " " + sz); return false; }
        var b64 = rdW.b64;
        var kind = __wxKindOf(fn);
        var key = CryptoJS.binary.randomHex(16);
        var enc = CryptoJS.binary.encryptAesEcb(b64, key);
        var md5 = CryptoJS.binary.md5(b64);
        var filekey = "operit-" + CryptoJS.binary.randomHex(16);
        var mtype = (kind === "image") ? 1 : ((kind === "video") ? 2 : 3);
        var up = await wxPost(a, "/ilink/bot/getuploadurl", {
            filekey: filekey, media_type: mtype, to_user_id: to,
            rawsize: sz, rawfilemd5: md5, filesize: __b64Len(enc),
            no_need_thumb: true, aeskey: key
        }, 30);
        var upUrl = String((up && up.upload_full_url) || "");
        if (!upUrl) {
            var upParam = String((up && up.upload_param) || "");
            if (!upParam) { await rlog("WX_FILE_NO_UPLOAD_URL " + a.name + " " + JSON.stringify(up || {}).slice(0, 120)); return false; }
            upUrl = "https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=" + encodeURIComponent(upParam) + "&filekey=" + encodeURIComponent(filekey);
        }
        // 这一步必须发原始字节：Tools.Net.http 的 body 是字符串，放不了二进制，所以走 OkHttp。
        if (typeof OkHttp === "undefined" || !OkHttp) { await rlog("WX_FILE_NO_OKHTTP " + a.name); return false; }
        var client = OkHttp.newBuilder().connectTimeout(15000).readTimeout(60000).writeTimeout(60000)
            .followRedirects(false).retryOnConnectionFailure(false).build();
        var resp = await client.newRequest().url(upUrl).method("POST")
            .header("Content-Type", "application/octet-stream").body(enc, "base64").build().execute();
        var raw = (resp && resp.raw) || {};
        if (Number(raw.statusCode) !== 200) { await rlog("WX_FILE_CDN_HTTP " + a.name + " " + String(raw.statusCode)); return false; }
        var param = "";
        try {
            var hs = raw.headers || {};
            var ks = Object.keys(hs);
            for (var hi = 0; hi < ks.length; hi++) {
                if (String(ks[hi]).toLowerCase() === "x-encrypted-param") param = String(hs[ks[hi]] || "");
            }
        } catch (eH) { }
        if (!param) { await rlog("WX_FILE_NO_PARAM " + a.name); return false; }
        var media = { encrypt_query_param: param, aes_key: __wxB64(key), encrypt_type: 1 };
        var item;
        if (kind === "image") item = { type: 2, image_item: { media: media, mid_size: __b64Len(enc) } };
        else if (kind === "video") item = { type: 5, video_item: { media: media, video_size: __b64Len(enc) } };
        else item = { type: 4, file_item: { media: media, file_name: fn, len: String(sz) } };
        var msg = { to_user_id: to, client_id: "rt-" + Date.now() + "-" + Math.floor(Math.random() * 1000),
            message_type: 2, message_state: 2, item_list: [item] };
        if (ctx) msg.context_token = ctx;
        var r = await wxPost(a, "/ilink/bot/sendmessage", { msg: msg }, 30);
        await rlog("WX_FILE_SENT " + a.name + " " + fn + " " + sz + " kind=" + kind + " r=" + JSON.stringify(r || {}).slice(0, 60));
        return true;
    } catch (e) {
        await rlog("WX_FILE_ERR " + a.name + " " + fn + " " + errText(e));
        return false;
    }
}
// ===== 出站文件（QQ 富媒体） =====
// 为什么不在 JS 里自己传：Tools.Files.read 是文本接口，读二进制会坏，
// 必须由 Python 那边读原始字节、转 base64、调 /files 上传。
// 所以这里只写一个 job 文件，等 media_worker 写 done，和附件下载同一套轮询。
var QQ_UP_MAX = 4194304;   // 原始字节上限，base64 后约 5.6MB，实测 3.1MB 能过
var __ofSeq = 0;
function __qqFileType(n) {
    var k = __extKind(n);
    if (k === "image") return 1;
    if (k === "video") return 2;
    if (k === "voice") return 3;
    return 4;   // 普通文件
}
async function __qqSendFile(name, runtime, scene, to, path, msgId, seq) {
    var fn = String(path || "").split("/").pop() || "file";
    var real = String(path || "");
    try {
        // [fix] 第二个 replace 必须锚在开头：不带 ^ 时，它会把第一个 replace 刚生成的
        // "/mnt/android/sdcard/..." 里的 "/sdcard/" 再替换一次，变成
        // "/mnt/android/mnt/android/sdcard/..."，宿主报 Unknown VFS root，
        // 表现就是「文件明明在，却一直是 QQ_FILE_MISS」。
        var vp = __vp(real);
        // 先摸大小（拿不到也不致命），超过上限就别把几 MB 读进内存
        var sz0 = await __fileSize(vp);
        if (sz0 > QQ_UP_MAX) { await rlog("QQ_FILE_TOOBIG " + name + " " + fn + " " + sz0); return false; }
        // 能读出字节 = 文件真的在；顺带把 base64 拿到了，省一次 IO
        var rd = await __fileB64(vp);
        var sz = rd.ok ? rd.size : sz0;
        if (!sz) { await rlog("QQ_FILE_MISS " + name + " " + fn + " " + (rd.why || "size=0")); return false; }
        if (sz > QQ_UP_MAX) { await rlog("QQ_FILE_TOOBIG " + name + " " + fn + " " + sz); return false; }
        // 主路径：宿主能读二进制就直接传（官方 QQ 插件用的就是 Tools.Files.readBinary）。
        // 少了 job 文件轮询那一圈，也不会因为 worker 没起来而整个发不出去。
        try {
            if (rd.ok && runtime) {
                var b64 = rd.b64;
                if (b64) {
                    var tk2 = await qqTokenOf(runtime);
                    var fpath = (scene === "c2c")
                        ? ("/v2/users/" + encodeURIComponent(to) + "/files")
                        : ("/v2/groups/" + encodeURIComponent(to) + "/files");
                    var upj = await qqHttp("POST", "https://api.sgroup.qq.com" + fpath, tk2, {
                        file_type: __qqFileType(fn), file_name: fn, file_data: b64, srv_send_msg: false
                    }, 180);
                    var fi2 = String((upj && upj.file_info) || "");
                    if (!fi2) throw new Error("no file_info " + JSON.stringify(upj || {}).slice(0, 80));
                    var sp = { msg_type: 7, media: { file_info: fi2 }, msg_seq: Number(seq || 1) };
                    if (msgId) sp.msg_id = msgId;
                    var r2 = null;
                    try {
                        r2 = await qqHttp("POST", "https://api.sgroup.qq.com" + fpath.replace("/files", "/messages"), tk2, sp, 60);
                    } catch (eM3) {
                        // 和文字一样：msg_id 过期就摘掉重发，别让文件发不出去。
                        if (sp.msg_id && errText(eM3).indexOf("40034024") >= 0) {
                            delete sp.msg_id;
                            await rlog("QQ_FILE_MSGID_EXPIRED " + name + " " + fn);
                            r2 = await qqHttp("POST", "https://api.sgroup.qq.com" + fpath.replace("/files", "/messages"), tk2, sp, 60);
                        } else throw eM3;
                    }
                    await rlog("QQ_FILE_SENT " + name + " " + fn + " " + sz + " direct mid=" + String((r2 && r2.id) || "-").slice(0, 8));
                    return true;
                }
            }
        } catch (eD2) {
            // 直传失败不直接判死：继续走 worker，那边至少还有一次机会。
            await rlog("QQ_FILE_DIRECT_ERR " + name + " " + errText(eD2));
        }
        try { await Tools.Files.mkdir(MEDIA_DIR); } catch (eM) { }
        var tag = "of" + Date.now() + "_" + (++__ofSeq);
        var payload = {
            action: "send", account: name, scene: scene, to: String(to || ""),
            path: __vpBack(real),
            name: fn, file_type: __qqFileType(fn), msg_id: String(msgId || ""), seq: Number(seq || 1)
        };
        await writeFile(MEDIA_DIR + "job_" + tag + ".json", JSON.stringify(payload));
        for (var w = 0; w < 240; w++) {
            await sleep(250);
            var rj = "";
            try { rj = await readFile(MEDIA_DIR + "done_" + tag + ".json"); } catch (eR) { }
            if (!rj) continue;
            try { await Tools.Files.deleteFile(MEDIA_DIR + "done_" + tag + ".json"); } catch (eD) { }
            var jd = null;
            try { jd = JSON.parse(rj); } catch (eP) { }
            if (jd && jd.ok) {
                await rlog("QQ_FILE_SENT " + name + " " + fn + " " + String(jd.bytes || "?") + " mid=" + String(jd.msgId || "-").slice(0, 8));
                return true;
            }
            await rlog("QQ_FILE_ERR " + name + " " + fn + " " + String((jd && (jd.err || jd.error)) || "?").slice(0, 100));
            return false;
        }
        await rlog("QQ_FILE_TIMEOUT " + name + " " + fn);
        return false;
    } catch (e) {
        await rlog("QQ_FILE_EX " + name + " " + fn + " " + errText(e));
        return false;
    }
}
// [fix] 统一投递出口。原实现有两个发送方（正常回复 / 启动补偿），
// 台账又是在「发完之后」才写，于是两边都能通过检查 → 用户收到两条一样的消息。
// 现在改为「发送前先预占指纹」：谁先占到谁发，后来者看到指纹相同直接跳过。
async function __deliverOnce(name, channel, runtime, peer, text) {
    var body = __cleanText(String(text || "")).trim();
    // [[file:/绝对路径]] 表示「把这个文件也发过去」，标记本身不进正文。
    // 三个通道都能发，只是落地方式不同（QQ 直传 / 微信加密上传 / 飞书 upload）。
    var _ofiles = [];
    if (body.indexOf("[[file:") >= 0) {
        body = body.replace(/\[\[file:([^\]]+)\]\]/g, function (m0, p0) {
            if (p0 && String(p0).trim()) _ofiles.push(String(p0).trim());
            return "";
        }).trim();
    }
    if (!body && !_ofiles.length) return false;
    // [fix] 指纹必须带上「本轮用户消息 ID」。只用正文的话，用户两次发同一句话、
    // AI 两次回同样内容（比如都回「好」），第二条会被判成已发而永远发不出去。
    // 带上 turnKey 后：同一轮内正常路径与补偿算出的指纹一致（能去重），
    // 不同轮即使正文一样，指纹也不同（不会误杀）。
    var turnKey = String((peer && peer.msgId) || "");
    var h = __hashText(body + "|" + turnKey);
    var led = await __sentLoad();
    var prev = String((led[name] && led[name].lastHash) || "");
    if (prev && prev === h) {
        await rlog("DEDUP_SKIP " + name + " len=" + body.length);
        return true;          // 已经发过同内容，视为成功，不再重复发
    }
    await __sentMarkHash(name, h, body.length);   // 先预占，再发
    var ok = false;
    try {
        if (channel === "qq") {
            if (!runtime || !runtime.appId) throw new Error("no qq runtime");
            var scene = (peer && peer.scene) || "c2c";
            var to = scene === "c2c" ? String((peer && peer.from) || "") : String((peer && peer.group) || "");
            if (!to) throw new Error("no peer");
            var apiPath = scene === "c2c"
                ? ("/v2/users/" + encodeURIComponent(to) + "/messages")
                : ("/v2/groups/" + encodeURIComponent(to) + "/messages");
            // [fix] 文件和文字必须共用同一个 msg_seq 序列。
            // 原来文字用 1..N、文件又从 1 开始，同一条 msg_id 下两边序号撞车：
            // 轻则文件被当成重复请求丢掉，重则直接报「msg_id 无效或越权」（实测 msg_seq 只认 1~5）。
            var _seqBase = 0;
            // 只有正文非空才走文字发送：只发文件的轮次不该再发一条空消息。
            if (body) {
                var tk = await qqTokenOf(runtime);
                var parts = await __splitFor(runtime && runtime.cfg, name, body, QQ_TEXT_LIMIT);
                if (parts.length > 1) await rlog("QQ_SPLIT " + name + " parts=" + parts.length + " len=" + body.length);
                for (var i = 0; i < parts.length; i++) {
                    if (i) await sleep(300);
                    // [fix] 普通回复必须带 msg_id 走「被动回复」，否则可能被判为主动消息拒收；
                    // 启动补偿时那个 msg_id 早已过期，所以只在有新鲜 msgId 时才带。
                    var _payload = { content: parts[i], msg_type: 0, msg_seq: i + 1 };
                    var _useMsgId = !(peer && peer.fresh === false);
                    // 同一条 msg_id 最多回 5 条，第 6 段起就不带 msg_id，免得整段被拒。
                    if (peer && peer.msgId && _useMsgId && (i + 1) <= 5) _payload.msg_id = peer.msgId;
                    // [fix] msg_id 只有 5 分钟有效期。一轮对话做得久一点就过期，
                    // 此时被动回复会被拒（40034024），整条回复直接丢掉、用户那边一片安静。
                    // 现在遇到这个错就把 msg_id 摘掉改走主动消息，宁可少一次「回复引用」也不能失联。
                    try {
                        await qqHttp("POST", "https://api.sgroup.qq.com" + apiPath, tk, _payload);
                    } catch (eMsg) {
                        var _em = errText(eMsg);
                        if (_payload.msg_id && _em.indexOf("40034024") >= 0) {
                            delete _payload.msg_id;
                            await rlog("QQ_MSGID_EXPIRED " + name + " seq=" + (i + 1) + " 改发主动消息");
                            await qqHttp("POST", "https://api.sgroup.qq.com" + apiPath, tk, _payload);
                        } else throw eMsg;
                    }
                }
                _seqBase = parts.length;
                ok = true;
            }
            // 文件排在文字后面：先让话到，再传文件。
            for (var _fi = 0; _fi < _ofiles.length; _fi++) {
                var _seqN = _seqBase + _fi + 1;
                var _fmid = (_seqN <= 5 && !(peer && peer.fresh === false) && peer && peer.msgId) ? String(peer.msgId) : "";
                if (await __qqSendFile(name, runtime, scene, to, _ofiles[_fi], _fmid, _seqN)) ok = true;
            }
        } else if (channel === "wechat") {
            if (!runtime) throw new Error("no wx runtime");
            var f2 = String((peer && peer.from) || "");
            if (!f2) throw new Error("no peer");
            if (body) { await wxReply(runtime, f2, String((peer && peer.ctx) || ""), body); ok = true; }
            for (var _wf = 0; _wf < _ofiles.length; _wf++) {
                if (await __wxSendFile(runtime, f2, String((peer && peer.ctx) || ""), _ofiles[_wf])) ok = true;
            }
        } else if (channel === "feishu") {
            // 飞书回复走 reply 接口，用的是「这条消息的 message_id」，不吃主动消息额度。
            // 补偿发送时 chat 字段还在，就退回按 chat_id 主动发。
            if (!runtime) throw new Error("no fs runtime");
            var _fsScene = String((peer && peer.scene) || "c2c");
            var _fsMid = String((peer && peer.msgId) || "");
            var _fsChat = String((peer && peer.chat) || "");
            if (!_fsMid && !_fsChat) throw new Error("no peer");
            if (body) {
                var _fsParts = await __splitFor(runtime && runtime.cfg, name, body, FS_TEXT_LIMIT);
                if (_fsParts.length > 1) await rlog("FS_SPLIT " + name + " parts=" + _fsParts.length + " len=" + body.length);
                for (var _fp = 0; _fp < _fsParts.length; _fp++) {
                    if (_fp) await sleep(200);
                    await fsReplyText(runtime, _fp === 0 ? _fsMid : "", _fsChat, _fsParts[_fp], _fsScene);
                }
                ok = true;
            }
            for (var _ff = 0; _ff < _ofiles.length; _ff++) {
                if (await __fsSendFile(runtime, _ofiles[_ff], _fsMid, _fsChat, _fsScene)) ok = true;
            }
        } else {
            // [fix] 未知通道原来会「指纹已经预占、但一条都没发、也不撤占」，
            // 这条回复以后就永远不会再补发。抛出去让 catch 把预占撤掉。
            throw new Error("unknown channel: " + channel);
        }
    } catch (e) {
        // 发送失败要把预占撤掉，否则这条永远不会再补
        try {
            var d2 = await __sentLoad();
            if (d2[name] && String(d2[name].lastHash || "") === h) { d2[name].lastHash = ""; await writeJson(SENT_PATH, d2); }
        } catch (e2) { }
        await rlog("DELIVER_ERR " + name + " " + errText(e));
        throw e;
    }
    // [fix] 一条都没发出去（典型：这一轮只有 [[file:...]]、文件没发成）时也得撤掉预占。
    // 原来只在抛异常时撤，返回 false 的路径指纹就永远占着 —— 补偿扫描看到同指纹
    // 直接 DEDUP_SKIP，这条回复再也补不回来。
    if (!ok) {
        try {
            var d3 = await __sentLoad();
            if (d3[name] && String(d3[name].lastHash || "") === h) { d3[name].lastHash = ""; await writeJson(SENT_PATH, d3); }
        } catch (e3) { }
        await rlog("DELIVER_NONE " + name + " len=" + body.length + " files=" + _ofiles.length);
    }
    return ok;
}

// [cleanup] 原来这里还有一套 __deliverText，和 __deliverOnce 重复（也不带去重预占）。
// 两套发送实现并存迟早改错一边，已删除，统一走 __deliverOnce。
// [fix] 补偿扫描原本没有「时间基准」：启动时看到最后一条 AI 正文就当成未送达发出去，
// 于是把好几天前的旧回复又发了一遍（用户收到「古早消息」就是这个原因）。
// 这里在 restore 时记下每个对话当前的消息条数作为基线，只补「基线之后新增」的消息。
var __sweepBase = {};
// 补偿扫描要按「这条消息属于哪个对话」去查：群聊是账号主对话，私聊是该发送者自己的对话。
async function __chatOfPeer(name, ch, rt, peer) {
    var main = (state.chatFix && state.chatFix[name]) || (rt && rt.chatId) || "";
    if (ch === "qq" && peer) {
        if (String(peer.scene || "") === "c2c" && peer.from) {
            var cid = await __c2cGet(name, String(peer.from));
            if (cid) return cid;
        } else if (peer.group) {
            var gid = await __qgGet(name, String(peer.group));
            if (gid) return gid;
        }
    }
    // 飞书每条消息都落在自己的分会话里（fs_chats.json：scene:key → chatId），
    // 主对话通常根本没建过。补偿扫描要是拿 main 去读，只会得到 Chat does not exist ——
    // 这也是飞书长期没参与补偿的原因之一。
    if (ch === "feishu" && peer) {
        var _fsc = String(peer.scene || "c2c");
        var _fk = (_fsc === "c2c") ? String(peer.from || "") : String(peer.chat || "");
        if (_fk) {
            var _fm = await __fsChatLoad(name);
            var _fe = _fm[_fsc + ":" + _fk];
            if (_fe && _fe.chatId) return String(_fe.chatId);
        }
    }
    if (main) return main;
    var ce = liveCfg(name) || {};
    return String(ce.chatId || "");
}
// [fix] onlyMissing=true 时只补「还没记过」的账号，用于通道启动后再补一次
// （那时 runtime.chatId 可能是 rebind 出来的新 ID，比 cfg.chatId 更准）。
async function __sweepCaptureBase(onlyMissing) {
    try {
        for (var i = 0; i < state.accounts.length; i++) {
            var a = state.accounts[i] || {};
            var cfg = a.cfg || {};
            var name = cfg.name || "";
            var ch = cfg.channel || "wechat";
            // 飞书以前整条通道不参与补偿（对话散在 fs_chats 里，主对话当基线读不到），
            // 现在一起算进来。
            if (ch !== "qq" && ch !== "wechat" && ch !== "feishu") continue;
            // 主对话 + 这个账号下所有私聊对话，各自记一条基线
            var ids = [];
            var mainId = (state.chatFix && state.chatFix[name]) || (a.runtime && a.runtime.chatId) || cfg.chatId || "";
            if (mainId) ids.push(mainId);
            if (ch === "qq") {
                var cm = await __c2cLoad(name);
                for (var kk in cm) {
                    if (!Object.prototype.hasOwnProperty.call(cm, kk)) continue;
                    if (cm[kk] && cm[kk].chatId) ids.push(String(cm[kk].chatId));
                }
                var gm = await __qgLoad(name);
                for (var kg in gm) {
                    if (!Object.prototype.hasOwnProperty.call(gm, kg)) continue;
                    if (gm[kg] && gm[kg].chatId) ids.push(String(gm[kg].chatId));
                }
            }
            if (ch === "feishu") {
                var _fsm = await __fsChatLoad(name);
                for (var kf in _fsm) {
                    if (!Object.prototype.hasOwnProperty.call(_fsm, kf)) continue;
                    if (_fsm[kf] && _fsm[kf].chatId) ids.push(String(_fsm[kf].chatId));
                }
            }
            for (var ii = 0; ii < ids.length; ii++) {
                var cid0 = ids[ii];
                var bkey = name + "|" + cid0;
                if (onlyMissing && __sweepBase[bkey] !== undefined) continue;
                try {
                    var r0 = await Tools.Chat.getMessages(cid0, { order: "asc" });
                    __sweepBase[bkey] = ((r0 && r0.messages) || []).length;
                } catch (e0) { }
            }
        }
    } catch (e) { }
}

async function __sweepOne(acc, gen) {
    try {
        var cfg = (acc && acc.cfg) || {};
        var name = cfg.name || "";
        var ch = cfg.channel || "wechat";
        if (ch !== "qq" && ch !== "wechat" && ch !== "feishu") return;
        var rt = acc.runtime;
        if (!rt) return;
        // 最后一条对端消息从哪来，就去哪个对话里找这轮的回复：私聊各自一个对话。
        var _peerJ = await readJsonSafe(ap(name, "last_peer.json"), {});
        var chatId = await __chatOfPeer(name, ch, rt, _peerJ);
        if (!chatId) return;
        var r = await Tools.Chat.getMessages(chatId, { order: "asc" });
        var arr = (r && r.messages) || [];
        var aiIdx = -1, aiTs = 0, aiTxt = "";
        for (var i = arr.length - 1; i >= 0; i--) {
            var m = arr[i] || {};
            var sd = String(m.sender || "");
            if (sd === "ai" || sd === "assistant") {
                aiIdx = i; aiTs = __tsMs(m.timestamp); aiTxt = String(m.content || "").trim();
                break;
            }
            if (sd === "user") break;   // 最后一条是用户消息 => 这轮根本没生成正文
        }
        if (aiIdx < 0 || !aiTxt) return;
        // [fix] 只补「本次启动之后新增」的消息。基线没拿到就整轮跳过（宁可不补，也不发旧消息）。
        var _base = __sweepBase[name + "|" + chatId];
        if (_base === undefined || _base === null) { await rlog("SWEEP_NOBASE " + name); return; }
        if (aiIdx < Number(_base)) {
            // 这条 AI 正文在本次启动之前就已经在对话里了。正常情况下那是「上一轮早就发过」，
            // 但也可能是「生成完、没送到 QQ」的漏发（典型：生成途中被重启/安装打断）。
            // 台账对不上就说明后者，记一行方便定位；这里**不补发**——
            // 被动回复的 msg_id 只有 5 分钟有效期，而且很容易把几天前的旧消息重发一遍。
            try {
                var _h0 = __hashText(__cleanText(aiTxt).trim() + "|" + String((_peerJ && _peerJ.msgId) || ""));
                var _l0 = await __sentLoad();
                var _p0 = String((_l0[name] && _l0[name].lastHash) || "");
                if (!_p0 || _p0 !== _h0) await rlog("SWEEP_UNSENT " + name + " chat=" + String(chatId).slice(0, 8) + " len=" + aiTxt.length);
            } catch (eSU) { }
            return;
        }
        // [fix] 扫描时若这一轮还在生成，库里的正文可能只写了一半，
        // 直接发出去就是半截话。先确认平台不忙再补发。
        // [fix] 启动那一刻如果这一轮还在生成，直接跳过就永久错过了。
        // 改成耐心等它空下来（最多约 2 分钟），整体仍然只算「这一次启动检查」。
        var _waitN = 0;
        while (_waitN < 24) {
            var stS = null;
            try { stS = await Tools.Chat.agentStatus(chatId); } catch (eSB) { return; }
            if (!__isBusy(stS)) break;
            if (_waitN === 0) await rlog("SWEEP_BUSY_WAIT " + name);
            await sleep(5000);
            _waitN++;
        }
        if (_waitN >= 24) { await rlog("SWEEP_BUSY_GIVEUP " + name); return; }
        var led = await __sentLoad();
        var _peerForHash = await readJsonSafe(ap(name, "last_peer.json"), {});
        var _turnKey = String((_peerForHash && _peerForHash.msgId) || "");
        var _h = __hashText(aiTxt + "|" + _turnKey);
        var prevH = String((led[name] && led[name].lastHash) || "");
        if (prevH && prevH === _h) return;                 // 同一轮同一内容 = 已经发过
        await rlog("SWEEP_SEND " + name + " ch=" + ch + " len=" + aiTxt.length + " mode=" + (prevH ? "diff" : "first"));
        var peer = _peerForHash || {};
        try {
            // 补偿是「过了一段时间才补发」，msg_id 已过期不能带给 QQ，
            // 但要留着算指纹（和正常路径对齐），所以用 fresh=false 标记。
            if (peer) peer.fresh = false;
            var ok = await __deliverOnce(name, ch, rt, peer, aiTxt);
            await rlog(ok ? ("SWEEP_OK " + name) : ("SWEEP_FAIL " + name));
            } catch (e) { await rlog("SWEEP_FAIL " + name + " " + errText(e)); }
    } catch (e) {
        var _em1 = errText(e);
        // [fix] 账号绑定的对话被删掉后，补偿扫描每次启动都会拿这个死 chatId 去读消息，
        // 抛「Chat does not exist」，日志里看着像故障。真实消息到达时 process() 会自动
        // 重新绑定，这里只要安静跳过即可，别让假错误盖住真问题。
        if (_em1.indexOf("does not exist") >= 0 || _em1.indexOf("not exist") >= 0) {
            await rlog("SWEEP_CHAT_GONE " + name + "（绑定对话已删除，等新消息到达时自动重绑）");
            return;
        }
        await rlog("SWEEP_ERR " + _em1);
    }
}
// [fix] 入站补偿：用户消息已经到了（last_peer 里有原文），但对话里最后一条还是
// 用户消息、且这条根本没被成功处理（seen 里没有），说明插件在处理前就挂了。
// 这里把这条重新注入一次，让模型补上回复。
// 去重靠两点：① seen 里有记录就直接跳过；② 只认「启动基线之后」的那条。
async function __sweepInbound(acc, gen) {
    try {
        var cfg = (acc && acc.cfg) || {};
        var name = cfg.name || "";
        var ch = cfg.channel || "wechat";
        if (ch !== "qq" && ch !== "wechat" && ch !== "feishu") return;
        var rt = acc.runtime;
        if (!rt) return;
        var peer = await readJsonSafe(ap(name, "last_peer.json"), {});
        var chatId = await __chatOfPeer(name, ch, rt, peer);
        if (!chatId) return;
        var pid = String((peer && peer.msgId) || "");
        var ptext = String((peer && peer.text) || "");
        var patts = (peer && peer.atts && peer.atts.length) ? peer.atts : [];
        // 只有附件没有文字的消息也要能补偿，否则重启用这张图就彻底丢了。
        if (!pid || (!ptext && !patts.length)) return;
        var key = name + "|" + pid;
        if (__seenHas(key)) { return; }        // 处理过（或已判定为空），不重复
        var r = await Tools.Chat.getMessages(chatId, { order: "asc" });
        var arr = (r && r.messages) || [];
        if (!arr.length) return;
        var lastIdx = arr.length - 1;
        var last = arr[lastIdx] || {};
        if (String(last.sender || "") !== "user") return;    // 最后一条不是用户消息，说明回复已在
        var _base = __sweepBase[name + "|" + chatId];
        if (_base === undefined || _base === null) return;
        if (lastIdx < Number(_base)) return;                 // 启动前就存在的旧消息，不动
        // 正在生成就不插手
        try {
            var stI2 = await Tools.Chat.agentStatus(chatId);
            if (__isBusy(stI2)) { await rlog("SWEEP_IN_BUSY " + name); return; }
        } catch (eB2) { return; }
        await rlog("SWEEP_INBOUND " + name + " msg=" + pid + " len=" + ptext.length + " atts=" + patts.length);
        var _satts = [];
        for (var _si = 0; _si < patts.length; _si++) {
            var _sp = String(patts[_si] || "");
            if (!_sp) continue;
            var _sa = await __mkAttach(_sp, _sp.substring(_sp.lastIndexOf("/") + 1), __mimeOf(_sp, ""), chatId);
            if (_sa) _satts.push(_sa);
        }
        // 补偿注入也要带来源场景，否则重启补发的那条标记里缺「群聊/私聊」。
        // 通道名要按真实通道传：飞书补发的消息如果按 wechat 注入，
        // 标记行会写成 [微信 fs-1]，模型看到的来源就是错的。
        await process(name, (ch === "qq") ? "qq" : ((ch === "feishu") ? "feishu" : "wechat"),
            String(peer.from || ""), pid, ptext, chatId, _satts, String((peer && peer.scene) || ""));
        await rlog("SWEEP_INBOUND_DONE " + name);
    } catch (e) {
        var _em2 = errText(e);
        if (_em2.indexOf("does not exist") >= 0 || _em2.indexOf("not exist") >= 0) {
            await rlog("SWEEP_IN_CHAT_GONE " + name);
            return;
        }
        await rlog("SWEEP_IN_ERR " + _em2);
    }
}

var __sweepRan = false;
async function __sweepAll(gen) {
    try {
        if (!state.running || gen !== state.gen) return;
        // [fix] 只在插件加载（软件重启）后跑一次，之后完全走正常流程
        if (__sweepRan) return;
        __sweepRan = true;
        for (var i = 0; i < state.accounts.length; i++) {
            try { await __sweepOne(state.accounts[i], gen); } catch (e) { }
            try { await __sweepInbound(state.accounts[i], gen); } catch (e2) { }
        }
        await rlog("SWEEP_DONE");
    } catch (e) { await rlog("SWEEP_ALL_ERR " + errText(e)); }
}


var MEDIA_DIR = HUB + "media/";
var HUB_PY = __vpBack(HUB);
var MEDIA_PY = HUB_PY + "media/";
var MEDIA_KEEP_N = 100;
var MEDIA_KEEP_MS = 7 * 86400000;
var __mediaCleanAt = 0;

var ATTACH_KEEP_DIRS = 20;
// 附件副本清理：每张图/每个文件都会在 getConfigDir()/incoming/<对话>/<时间戳>/ 下留一份，
// 以前只复制图片，现在所有类型都复制，不定期清会一直涨。
// 只按我们自己写的时间戳目录名判断，每个对话保留最近 20 份，其余整目录删掉。
async function __attachClean() {
    try {
        var root = ToolPkg.getConfigDir() + "/incoming";
        var lr = await Tools.Files.list(root);
        var arr = (lr && (lr.entries || lr.items || lr.list)) || (Array.isArray(lr) ? lr : []);
        var killed = 0;
        for (var i = 0; i < arr.length; i++) {
            var e = arr[i] || {};
            var nm = String(e.name || e.fileName || "");
            if (!nm || nm === "." || nm === "..") continue;
            var sub = root + "/" + nm;
            var lr2 = null;
            try { lr2 = await Tools.Files.list(sub); } catch (e1) { continue; }
            var a2 = (lr2 && (lr2.entries || lr2.items || lr2.list)) || (Array.isArray(lr2) ? lr2 : []);
            var stamps = [];
            for (var j = 0; j < a2.length; j++) {
                var n2 = String((a2[j] && (a2[j].name || a2[j].fileName)) || "");
                var mm2 = /^(\d+)/.exec(n2);
                var ts = mm2 ? Number(mm2[1]) : 0;
                if (!n2 || !ts) continue;
                stamps.push({ n: n2, t: ts });
            }
            if (stamps.length <= ATTACH_KEEP_DIRS) continue;
            stamps.sort(function (a, b) { return b.t - a.t; });
            for (var k = ATTACH_KEEP_DIRS; k < stamps.length; k++) {
                try { await Tools.Files.deleteFile(sub + "/" + stamps[k].n, true); killed++; } catch (e3) { }
            }
        }
        if (killed) await rlog("ATTACH_CLEAN " + killed);
    } catch (e) { }
}

async function __mediaClean() {
    try {
        var lr = await Tools.Files.list(MEDIA_DIR);
        var arr = (lr && (lr.entries || lr.items || lr.list)) || (Array.isArray(lr) ? lr : []);
        if (!arr.length) return;
        var files = [];
        var staleMark = 0;
        var now0 = Date.now();
        for (var i = 0; i < arr.length; i++) {
            var e = arr[i] || {};
            var nm = String(e.name || e.fileName || "");
            if (!nm || nm === "." || nm === "..") continue;
            var mt = Number(e.lastModified || e.mtime || e.modifiedTime || 0);
            if (mt && mt < 1e11) mt = mt * 1000;
            // 中间标记文件：job_ / done_ 且超 10 分钟的直接删掉
            if (/^(job_|done_)/.test(nm) && nm.slice(-5) === ".json") {
                if (!mt || (now0 - mt > 600000)) {
                    try { await Tools.Files.deleteFile(MEDIA_DIR + nm); staleMark++; } catch (eM) { }
                }
                continue;
            }
            files.push({ name: nm, mtime: mt || 0 });
        }
        if (staleMark) await rlog("MEDIA_MARK_CLEAN " + staleMark);
        files.sort(function (a, b) { return b.mtime - a.mtime; });
        var now = Date.now();
        var killed = 0;
        for (var k = 0; k < files.length; k++) {
            var f = files[k];
            var tooOld = f.mtime && (now - f.mtime > MEDIA_KEEP_MS);
            var tooMany = k >= MEDIA_KEEP_N;
            if (!tooOld && !tooMany) continue;
            try { await Tools.Files.deleteFile(MEDIA_DIR + f.name); killed++; } catch (eD) { }
        }
        if (killed) await rlog("MEDIA_CLEAN " + killed + " left=" + (files.length - killed));
    } catch (e) { }
}

var ATTACH_MAX = 20971520;
var __attSeq = 0;

// 统一附件入口：任何文件类型都走同一条通道，不再把内容拼进正文。
// 1. 先用 Tools.Files.copy 把文件放进插件配置目录的 incoming 下（沙盒）。
//    平台只认沙盒内路径；给真实磁盘路径会解析失败，还会卡住几分钟。
// 2. 复制成功后返回 attachments[] 的一项（content 必须留空）。
//    平台自己按类型处理：jpg/png/webp 做多模态注入（模型直接看到像素，5MB 也能过，平台内部会缩放）；
//    其余类型当普通文件附件，模型按需 read_file。
// 3. 千万不要把 base64 塞进 content：平台把它当正文文本算 token，1MB 文件约 100 万 token，必定 400。
// 超过 20MB 返回 null，由调用方退回纯文本提示。
async function __mkAttach(path, name, mime, chatId) {
    try {
        if (!path) return null;
        var vp = __vp(path);
        var sz = await __fileSize(vp);
        if (!sz) { await rlog("ATTACH_MISS " + String(name || "-")); return null; }
        var fn = String(name || "file");
        var mt = String(mime || "application/octet-stream");
        if (sz > ATTACH_MAX) { await rlog("ATTACH_BIG " + fn + " size=" + sz); return null; }
        var usePath = vp;
        var cpOk = false;
        try {
            var _root = ToolPkg.getConfigDir();
            var _dir = _root + "/incoming/" + String(chatId || "x") + "/" + String(Date.now()) + "_" + String(++__attSeq);
            var _mkd = await Tools.Files.mkdir(_dir, true);
            var _dst = _dir + "/" + fn.replace(/[^A-Za-z0-9._-]/g, "_");
            await Tools.Files.copy(vp, _dst);
            var _csz = await __fileSize(_dst);
            if (_csz >= sz) { usePath = _dst; cpOk = true; await rlog("ATTACH_CP_OK " + fn); }
            else await rlog("ATTACH_CP_FAIL " + fn + " got=" + _csz + " want=" + sz);
        } catch (eC) { await rlog("ATTACH_CP_ERR " + errText(eC)); }
        // [fix] 复制失败就不要硬塞原始路径：平台解析沙盒外路径会失败，
        // 还要卡住好几分钟（实测 2MB 那张卡了 4.5 分钟）。这里直接放弃，
        // 由调用方保留正文里的 [图片] 路径行，退回「让模型自己 read_file」的老路。
        if (!cpOk) { await rlog("ATTACH_NO_COPY " + fn); return null; }
        await rlog("ATTACH_ADD " + fn + " size=" + sz + " mime=" + mt);
        return { vfsPath: usePath, filePath: usePath, nodeId: null, fileName: fn, mimeType: mt, fileSize: sz, content: "" };
    } catch (e) { return null; }
}

// 只删掉「已经成功变成附件」的那些路径行，别的（比如复制失败的）保留在正文里，
// 否则那个文件在正文和附件里都不存在，模型完全看不到。
function __stripAttLines(text, srcPaths) {
    var set = {};
    if (srcPaths && srcPaths.length) {
        for (var i = 0; i < srcPaths.length; i++) {
            var p0 = String(srcPaths[i] || "");
            if (!p0) continue;
            set[p0] = 1;
            set[__vp(p0)] = 1;
            set[__vpBack(p0)] = 1;
        }
    }
    return String(text || "").split(String.fromCharCode(10)).filter(function (ln) {
        var m = /^\[(?:\u56fe\u7247|\u8bed\u97f3|\u89c6\u9891|\u6587\u4ef6|\u9644\u4ef6)\]\s+(\/\S+)$/.exec(ln);
        if (!m) return true;
        return !set[m[1]];
    }).join(String.fromCharCode(10)).trim();
}

var ATT_HOLD_MS = 5000;      // 附件先到时的默认等待窗口（对方补文字的时间）
var ATT_HOLD_EXTEND = 2000;  // 窗口内又来一条消息则顺延
var ATT_HOLD_MAX = 12000;    // 最长等待，避免对方一直打字把消息吊着
var __attPend = {};

// 等待时长可按账号配置：account.json / rt_config 里写 attachWaitMs（毫秒）。
// 没配就用 ATT_HOLD_MS；下限 1 秒、上限 30 秒，防止填出离谱的值。
function attWaitCfg(ce) {
    var v = 0;
    try { if (ce && ce.attachWaitMs) v = Number(ce.attachWaitMs); } catch (e) { v = 0; }
    if (!(v > 0)) return ATT_HOLD_MS;
    if (v < 1000) v = 1000;
    if (v > 30000) v = 30000;
    return v;
}
function __attWaitOf(a) {
    try { if (a && a.cfg) return attWaitCfg(a.cfg); } catch (e) { }
    try { if (state && state.cfg) return attWaitCfg(state.cfg); } catch (e2) { }
    return ATT_HOLD_MS;
}

// 附件和文字粘合：QQ/微信经常把图片和文字拆成两条发，
// 图片那条先到、文字后到，直接放行就会先跑一轮「只有一个空附件」。
// 这里把带附件的消息挂起 ATT_HOLD_MS，期间同一联系人发来的文字/附件都并进来，
// 再一次性交给 AI。返回 null 表示本条已并入挂起的那条，调用方直接结束即可。
async function __attHold(key, text, atts, baseMs) {
    var p = __attPend[key];
    var _base = (Number(baseMs) > 0) ? Number(baseMs) : ATT_HOLD_MS;
    var _ext = Math.min(ATT_HOLD_EXTEND, Math.round(_base / 2));
    var _cap = Math.max(_base, Math.min(ATT_HOLD_MAX, _base * 2));
    if (p) {
        if (text) p.text = p.text ? (p.text + String.fromCharCode(10) + text) : text;
        if (atts && atts.length) p.atts = p.atts.concat(atts);
        var nd = Date.now() + _ext;
        if (nd > p.start + _cap) nd = p.start + _cap;
        if (nd > p.deadline) p.deadline = nd;
        await rlog("ATT_MERGE " + key + " text=" + String(text || "").length + " atts=" + String((atts || []).length));
        return null;
    }
    p = __attPend[key] = { text: String(text || ""), atts: (atts || []).slice(), start: Date.now(), deadline: Date.now() + _base };
    await rlog("ATT_HOLD " + key + " text=" + p.text.length + " atts=" + p.atts.length);
    try {
        while (Date.now() < p.deadline) { await sleep(200); }
    } finally {
        // 不管正常等到还是中途抛错，都要把这个占位删掉，否则这个联系人以后的消息
        // 会一直并进一条永远不发送的挂起条目里。
        try { delete __attPend[key]; } catch (eP0) { }
    }
    await rlog("ATT_FLUSH " + key + " text=" + p.text.length + " atts=" + p.atts.length + " wait=" + (Date.now() - p.start));
    return { text: p.text, atts: p.atts };
}

function __mimeOf(path, kind) {
    var s = String(path || "").toLowerCase();
    var dot = s.lastIndexOf(".");
    var ext = dot >= 0 ? s.slice(dot) : "";
    var m = {
        ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
        ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
        ".mp4": "video/mp4", ".mov": "video/quicktime",
        ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
        ".amr": "audio/amr", ".silk": "audio/silk",
        ".pdf": "application/pdf", ".zip": "application/zip",
        ".txt": "text/plain", ".json": "application/json"
    };
    if (m[ext]) return m[ext];
    if (kind === "img") return "image/jpeg";
    if (kind === "video") return "video/mp4";
    if (kind === "voice") return "audio/amr";
    return "application/octet-stream";
}
function __maybeCleanMedia() {
    if (__mediaCleanAt && Date.now() - __mediaCleanAt < 1800000) return;
    __mediaCleanAt = Date.now();
    try { void __mediaClean(); } catch (e) { }
    try { void __attachClean(); } catch (eA) { }
}
function __splitLong(t, limit) {
    if (!t) return [];
    if (t.length <= limit) return [t];
    // 每段绝不超过 limit —— 这是平台的硬上限，超了就是 400，整条回复发不出去。
    // 原来切点会取到 half+200 那个范围内的分隔符，实测出过 1601 / 2001 / 40000 字符的段
    // （40000 是固定 40 次循环用完后把剩余整段直接 push 出去造成的）。
    // 现在：切点上限就是 limit；循环次数按文本长度算，长文不会被截尾。
    var out = [];
    var rest = t;
    var seps = ["\n\n", "\n", "。", "！", "？", "，", ".", "!", "?", ";"];
    var guard = Math.ceil(t.length / Math.max(1, limit * 0.3)) + 4;
    while (rest.length > limit && guard-- > 0) {
        var cap = Math.min(limit, Math.ceil(rest.length / 2));
        var cut = -1;
        for (var si = 0; si < seps.length; si++) {
            var sp = seps[si];
            var best = -1;
            var idx = rest.indexOf(sp);
            while (idx >= 0) {
                var pos = idx + sp.length;
                if (pos > cap) break;
                if (pos > limit * 0.3) best = pos;
                idx = rest.indexOf(sp, idx + 1);
            }
            if (best > 0) { cut = best; break; }
        }
        if (cut <= 0) cut = cap;
        // 别把 emoji 的代理对切成两半：切在两个代理码元中间会变成两个乱码方块。
        if (cut > 1) {
            var _hi = rest.charCodeAt(cut - 1), _lo = rest.charCodeAt(cut);
            if (_hi >= 55296 && _hi <= 56319 && _lo >= 56320 && _lo <= 57343) cut--;
        }
        var a = rest.slice(0, cut).replace(/\s+$/, "");
        if (!a) a = rest.slice(0, Math.min(limit, cap));
        out.push(a);
        rest = rest.slice(a.length).replace(/^\s+/, "");
        if (!rest) break;
    }
    if (rest) out.push(rest);
    return out;
}

// ===== Waifu 分句扩展 =====
// 账号打开「Waifu 切条」后，整段回复交给 Waifu 模式插件的公开 API 切成多条，
// 按它的句子边界逐条发送。任何一步失败（没装、没启用、没授权）都静默回退到
// 机械切分，绝不影响消息发出去。
var __waifuSeq = 0;
var __waifuBusy = {};
async function __waifuSegments(name, text) {
    if (typeof ToolPkg === "undefined" || !ToolPkg || typeof ToolPkg.callDependency !== "function") return null;
    var key = String(name || "acc");
    var waitN = 0;
    while (__waifuBusy[key] && waitN < 200) { waitN++; await sleep(100); }
    __waifuBusy[key] = true;
    var sid = "";
    try {
        var op = await ToolPkg.callDependency("com.operit.waifu", "session.open", { chatId: "bridge-" + key, profile: "default" });
        sid = (op && op.sessionId) || "";
        if (!sid) return null;
        __waifuSeq++;
        var segs = await ToolPkg.callDependency("com.operit.waifu", "session.feed", {
            sessionId: sid,
            messageTimestamp: Date.now() + __waifuSeq,
            snapshot: String(text || ""),
            final: true
        });
        var out = [];
        for (var i = 0; i < (segs || []).length; i++) {
            var sg = segs[i] || {};
            if (String(sg.kind || "") !== "text") continue;
            var tx = __cleanText(String(sg.text || ""));
            if (tx) out.push(tx);
        }
        return out.length ? out : null;
    } catch (e) {
        try { await rlog("WAIFU_SPLIT_ERR " + name + " " + errText(e)); } catch (e3) { }
        return null;
    } finally {
        if (sid) { try { await ToolPkg.callDependency("com.operit.waifu", "session.close", { sessionId: sid }); } catch (e2) { } }
        __waifuBusy[key] = false;
    }
}
async function __splitFor(cfg, name, text, limit) {
    if (cfg && cfg.waifuSplit) {
        var seg = await __waifuSegments(name, text);
        if (seg && seg.length) {
            var flat = [];
            for (var i = 0; i < seg.length; i++) {
                var ps = __splitLong(seg[i], limit);
                for (var j = 0; j < ps.length; j++) flat.push(ps[j]);
            }
            try { await rlog("WAIFU_SPLIT " + name + " seg=" + seg.length + " out=" + flat.length); } catch (e0) { }
            return flat;
        }
    }
    return __splitLong(text, limit);
}

function __cleanText(t) {
    if (typeof t !== "string") return "";
    var x = t;
    x = x.replace(/\u0000/g, "");
    x = x.replace(/[ \t]+$/gm, "");
    x = x.replace(/^[ \t]+/gm, "");
    x = x.replace(/\n{3,}/g, String.fromCharCode(10) + String.fromCharCode(10));
    x = x.replace(/^\s+/, "");
    x = x.replace(/\s+$/, "");
    return x;
}
function __pickText(r) {
    if (r === null || r === undefined) return "";
    if (typeof r === "string") return __cleanText(r);
    if (typeof r.aiResponse === "string" && r.aiResponse.length) return __cleanText(r.aiResponse);
    var keys = ["response", "reply", "text", "content", "output"];
    for (var i = 0; i < keys.length; i++) {
        if (typeof r[keys[i]] === "string" && r[keys[i]].length) return __cleanText(r[keys[i]]);
    }
    if (r.data) return __pickText(r.data);
    if (r.result) return __pickText(r.result);
    return "";
}

// [fix] 微信有两条独立的拉取通道（Python wxpoll.py 写 wx_inbox.jsonl
// + JS 的 wxLoopOnce 直接调 getupdates），同一条消息可能被两边同时送进来。
// 而 state.seen 是「处理成功后」才记，两边会同时通过检查 → 各跑一轮 → 两条回复。
// 这里加一个「在途」表：一开始处理就占位，后来者直接跳过；占位 5 分钟后自动过期，
// 失败了还能重来。
var __inflight = {};
function __inflightClean() {
    try {
        var now = Date.now();
        for (var k in __inflight) {
            if (now - Number(__inflight[k] || 0) > 300000) { try { delete __inflight[k]; } catch (e) { } }
        }
    } catch (e) { }
}
function __inflightTake(key) {
    if (!key) return true;
    if (__inflight[key]) return false;
    __inflight[key] = Date.now();
    return true;
}

function enqueue(chatId, task) {
    var prev = chatQueues[chatId] || Promise.resolve();
    var next = prev.then(function () { return task(); }, function () { return task(); });
    var tail = next.then(function () {}, function () {});
    chatQueues[chatId] = tail;
    // [fix] 队列尾巴用完就删掉，否则每个对话都会在 chatQueues 里留一条永不回收的 Promise。
    tail.then(function () { if (chatQueues[chatId] === tail) { try { delete chatQueues[chatId]; } catch (e) {} } });
    return next;
}

async function rebindChat(name, channel, from) {
    try {
        var cr = await __newChat(name);
        var nid = (cr && cr.chatId) || "";
        if (!nid) { await rlog("REBIND_NO_ID " + name); return ""; }
        var title = channel + " " + name + (from ? " " + String(from).slice(0, 12) : "");
        try { await Tools.Chat.updateTitle(nid, title); } catch (e0) { }
        await writeFile(ap(name, "binding.json"), JSON.stringify({ chatId: nid, chatTitle: title, enabled: true }, null, 2));
        try { await putCfg(name, { chatId: nid }); } catch (e1) { }
        state.chatFix = state.chatFix || {};
        state.chatFix[name] = nid;
        await rlog("CHAT_REBIND " + name + " " + nid);
        return nid;
    } catch (e) { await rlog("REBIND_ERR " + name + " " + errText(e)); return ""; }
}

// ── 会话映射：QQ 私聊 / QQ 群 同一套结构 ──
// 三处（私聊、群、飞书）的共同点：一个 key → 一个 Operit 对话，
// 存 accounts/<name>/<file>：{ "<key>": { chatId, title, at } }。
// 差别只有「文件名 / 标题怎么写 / 日志标签」，所以底层一份，上面各留一个薄封装，
// 调用点一个都不用改。之前这两套是复制出来的，改一处忘一处就是两边不一致。
// 群一律新建自己的对话，不认领账号默认对话 —— 默认对话留给微信/公开接口，
// 混着用就是「群消息落进别的上下文」的根源；私聊同理，按 openid 一人一个。
var __PEER = {
    c2c: {
        file: "c2c.json", tag: "C2C", keyTag: "from",
        title: function (name, k, nick) { return "QQ " + name + " 私聊 " + String(nick || k.slice(0, 8)); }
    },
    qg: {
        file: "group.json", tag: "QG", keyTag: "g",
        title: function (name, k) { return "QQ " + name + " 群 " + k.slice(0, 8); }
    }
};
var __peerMap = {}, __peerLoaded = {};
async function __peerLoad(which, name) {
    var ck = which + "|" + name;
    if (__peerLoaded[ck]) return __peerMap[ck] || {};
    var m = {};
    try { m = await readJsonSafe(ap(name, "") + __PEER[which].file, {}); } catch (e) { m = {}; }
    if (!m || typeof m !== "object" || Array.isArray(m)) m = {};
    __peerMap[ck] = m;
    __peerLoaded[ck] = true;
    return m;
}
async function __peerPersist(which, name) {
    try {
        await writeFile(ap(name, "") + __PEER[which].file,
            JSON.stringify(__peerMap[which + "|" + name] || {}, null, 1));
    } catch (e) { }
}
async function __peerGet(which, name, key) {
    var m = await __peerLoad(which, name);
    var e = m[String(key || "")];
    return (e && e.chatId) ? String(e.chatId) : "";
}
// 会话表里记的旧 chatId 还能不能用：能用就用，不能用就删掉让上层重建。
// QQ 私聊/群和飞书原来各写了一遍同样的 6 行，连变量名都只差一个字母。
async function __chatReuse(map, key) {
    var e = map[key];
    if (!e || !e.chatId) return "";
    var ok = false;
    try { ok = await ensureChatValid(e.chatId); } catch (eC) { ok = false; }
    if (ok) return String(e.chatId);
    delete map[key];
    return "";
}
// 取这个 key 的对话；没有就建一个并记住。对话被删掉时会自动重建。
async function __peerEnsure(which, name, key, nick) {
    var k = String(key || "");
    if (!k) return "";
    var cf = __PEER[which];
    var m = await __peerLoad(which, name);
    var _hit = await __chatReuse(m, k);
    if (_hit) return _hit;
    var cr = await __newChat(name);
    var nid = (cr && cr.chatId) || "";
    if (!nid) { await rlog(cf.tag + "_NO_CHAT " + name + " " + k); return ""; }
    var title = cf.title(name, k, nick);
    try { await Tools.Chat.updateTitle(nid, title); } catch (eT) { }
    m[k] = { chatId: nid, title: title, at: Date.now() };
    await __peerPersist(which, name);
    await rlog(cf.tag + "_CHAT_NEW " + name + " " + cf.keyTag + "=" + k + " chat=" + nid);
    return nid;
}
async function __peerList(which, name, keyField) {
    var m = await __peerLoad(which, name);
    var out = [];
    for (var k in m) {
        if (!Object.prototype.hasOwnProperty.call(m, k)) continue;
        var e = m[k] || {};
        if (!e.chatId) continue;
        var row = {};
        row[keyField] = k;
        row.chatId = String(e.chatId);
        row.title = String(e.title || "");
        row.at = Number(e.at || 0);
        out.push(row);
    }
    out.sort(function (x, y) { return (y.at || 0) - (x.at || 0); });
    return out;
}
async function __c2cLoad(name) { return __peerLoad("c2c", name); }
async function __c2cPersist(name) { return __peerPersist("c2c", name); }
async function __c2cGet(name, from) { return __peerGet("c2c", name, from); }
async function __c2cEnsure(name, from, nick) { return __peerEnsure("c2c", name, from, nick); }
async function __c2cList(name) { return __peerList("c2c", name, "from"); }
async function __qgLoad(name) { return __peerLoad("qg", name); }
async function __qgPersist(name) { return __peerPersist("qg", name); }
async function __qgGet(name, gid) { return __peerGet("qg", name, gid); }
async function __qgEnsure(name, gid) { return __peerEnsure("qg", name, gid); }
async function __qgList(name) { return __peerList("qg", name, "group"); }
// 这个对话现在被谁占着？返回 "c2c:<openid>" / "group:<gid>"，没被占返回 ""。
// selfKind/selfKey 是自己：允许「自己占自己」，不然每次都会把自己判成占用者。
// 用途只有一个——避免群消息落进某个私聊的对话里（反之亦然）。
async function __chatOwnerOf(name, chatId, selfKind, selfKey) {
    var cid = String(chatId || "");
    if (!cid) return "";
    var cm = await __c2cLoad(name);
    for (var k in cm) {
        if (!Object.prototype.hasOwnProperty.call(cm, k)) continue;
        if (!cm[k] || String(cm[k].chatId || "") !== cid) continue;
        if (selfKind === "c2c" && k === String(selfKey || "")) continue;
        return "c2c:" + k;
    }
    var gm = await __qgLoad(name);
    for (var g in gm) {
        if (!Object.prototype.hasOwnProperty.call(gm, g)) continue;
        if (!gm[g] || String(gm[g].chatId || "") !== cid) continue;
        if (selfKind === "group" && g === String(selfKey || "")) continue;
        return "group:" + g;
    }
    return "";
}
// ── 会话隐藏（界面上的「移除」）──
// 只是从会话列表里收起来，不删 QQ 账号、也不动已绑的对话。
// 这个会话下次真的发来消息（且过了白名单）时自动恢复显示。
// 存 accounts/<name>/hidden.json：{ "c2c:<openid>": <时间戳>, "group:<gid>": <时间戳> }
async function __hiddenLoad(name) {
    var m = {};
    try {
        var p = ap(name, "hidden.json");
        if (await fsExists(p)) m = await loadJson(p, {});
    } catch (e) { m = {}; }
    if (!m || typeof m !== "object" || Array.isArray(m)) m = {};
    return m;
}
async function __hiddenSave(name, m) {
    try { await writeFile(ap(name, "hidden.json"), JSON.stringify(m || {}, null, 1)); } catch (e) { }
}
async function __hideSession(name, key, on) {
    var m = await __hiddenLoad(name);
    if (on) m[key] = Date.now(); else delete m[key];
    await __hiddenSave(name, m);
    await rlog((on ? "SESSION_HIDE " : "SESSION_SHOW ") + name + " " + key);
    return m;
}
async function __unhide(name, key) {
    var m = await __hiddenLoad(name);
    if (!m || !Object.prototype.hasOwnProperty.call(m, key)) return false;
    delete m[key];
    await __hiddenSave(name, m);
    await rlog("SESSION_UNHIDE " + name + " " + key);
    return true;
}
// 账号已经见过的群：成员记录里的 gid ∪ group.json 里配过的 gid。
// 界面靠它列出「有哪几个群可以绑对话」，否则没配过的群在界面上根本看不见。
async function __qqGroupsOf(name) {
    var out = [];
    var seen = {};
    var gm = await __qgLoad(name);
    for (var k in gm) {
        if (!Object.prototype.hasOwnProperty.call(gm, k)) continue;
        var e = gm[k] || {};
        if (!k) continue;
        seen[k] = 1;
        out.push({ group: k, chatId: String(e.chatId || ""), title: String(e.title || ""), at: Number(e.at || 0) });
    }
    var ms = await __qqMembersOf(name);
    for (var i = 0; i < ms.length; i++) {
        var g = String((ms[i] && ms[i].gid) || "");
        if (!g || seen[g]) continue;
        seen[g] = 1;
        out.push({ group: g, chatId: "", title: "", at: Number((ms[i] && ms[i].at) || 0) });
    }
    out.sort(function (x, y) { return (y.at || 0) - (x.at || 0); });
    return out;
}

// 界面用的「会话列表」：一个账号见过的所有群 + 所有能私聊他的人，混在一起按类型标注。
// 每项的绑定键就是 kind + key：群是 group_openid，私聊是 openid。
async function __qqSessionsOf(name) {
    var out = [];
    var seen = {};
    var ce = liveCfg(name) || {};
    var al = Array.isArray(ce.qqAllow) ? ce.qqAllow : [];
    var inAllow = function (id, role) {
        for (var i = 0; i < al.length; i++) {
            var it = String(al[i] || "").trim();
            if (!it) continue;
            if (it === "role:owner" && role === "owner") return true;
            if (it === "role:admin" && (role === "owner" || role === "admin" || role === "administrator")) return true;
            var wid = (it.indexOf("id:") === 0) ? it.slice(3) : it;
            if (wid === id) return true;
        }
        return false;
    };
    var gm = await __qgLoad(name);
    for (var g in gm) {
        if (!Object.prototype.hasOwnProperty.call(gm, g)) continue;
        if (!g) continue;
        var ge = gm[g] || {};
        seen["g:" + g] = 1;
        out.push({ kind: "group", key: g, nick: "", role: "", allowed: true, chatId: String(ge.chatId || ""), title: String(ge.title || ""), at: Number(ge.at || 0) });
    }
    var ms = await __qqMembersOf(name);
    var memBy = {};
    for (var i = 0; i < ms.length; i++) {
        var m = ms[i] || {};
        if (m.bot) continue;                       // 机器人自己不算会话
        var mid = String(m.id || "");
        if (!mid) continue;
        // 同一个人可能在多个群、也可能私聊过，各存一条记录；展示时取最近的那条
        if (!memBy[mid] || Number(m.at || 0) > Number((memBy[mid] || {}).at || 0)) memBy[mid] = m;
        var gid2 = String(m.gid || "");
        if (gid2 && !seen["g:" + gid2]) {
            seen["g:" + gid2] = 1;
            out.push({ kind: "group", key: gid2, nick: "", role: "", allowed: true, chatId: "", title: "", at: Number(m.at || 0) });
        }
    }
    var cm = await __c2cLoad(name);
    for (var k in cm) {
        if (!Object.prototype.hasOwnProperty.call(cm, k)) continue;
        if (!k) continue;
        var ce2 = cm[k] || {};
        seen["c:" + k] = 1;
        var mm = memBy[k] || {};
        out.push({
            kind: "c2c", key: k, nick: String(mm.nick || ""), role: String(mm.role || ""),
            allowed: inAllow(k, String(mm.role || "")),
            chatId: String(ce2.chatId || ""), title: String(ce2.title || ""), at: Number(ce2.at || 0)
        });
    }
    // 群成员也算潜在私聊对象：先列出来，才能给他预先绑一个对话（没绑过就是空的）
    for (var j = 0; j < ms.length; j++) {
        var m2 = ms[j] || {};
        if (m2.bot) continue;
        var id2 = String(m2.id || "");
        if (!id2 || seen["c:" + id2]) continue;
        seen["c:" + id2] = 1;
        out.push({
            kind: "c2c", key: id2, nick: String(m2.nick || ""), role: String(m2.role || ""),
            allowed: inAllow(id2, String(m2.role || "")),
            chatId: "", title: "", at: Number(m2.at || 0)
        });
    }
    // 界面上点过「移除」的会话先从列表里收起来；等它下次发消息（过白名单）再自动回来
    var hd = await __hiddenLoad(name);
    out = out.filter(function (x) {
        if (!hd) return true;
        var hk = (x.kind === "group" ? "group:" : "c2c:") + String(x.key);
        return !Object.prototype.hasOwnProperty.call(hd, hk);
    });
    out.sort(function (x, y) {
        if (x.kind !== y.kind) return (x.kind === "group") ? -1 : 1;
        return (y.at || 0) - (x.at || 0);
    });
    return out;
}

function chLabel(channel) { return CH_OF_CHAN(channel).name; }

// 组装注入正文末尾的那一行标记；返回空串表示这一轮不加标记。
// 规则：主开关 chanTag 关掉 → 什么都不加；否则按四个勾选项拼 [通道 账号 群聊]，
// 最后接自定义后缀。后缀支持 {chan} {acc} {scene} {id} 四个占位符。
// 把四段全关、只填后缀，得到的就是完全自定义的一行（等于把默认标记整个换掉）。
function __tagLineOf(name, channel, from, scene, cfg) {
    var c = cfg || {};
    if (c.chanTag === false) return "";
    var chName = (channel === "selftest") ? "自检" : chLabel(channel);
    var sceneLabel = (scene === "c2c") ? "私聊" : ((scene === "group") ? "群聊" : "");
    var bits = [];
    if (c.tagChan !== false) bits.push(chName);
    if (c.tagAcc !== false) bits.push(String(name || ""));
    if (c.tagScene !== false && sceneLabel) bits.push(sceneLabel);
    // 这一段是「发消息的人」的 ID，不是机器人自己的 appId —— 自检没有真实来源，跳过。
    if (c.tagId === true && channel !== "selftest") {
        var tid = String(from || "");
        if (tid) bits.push(tid);
    }
    var line = bits.length ? ("[" + bits.join(" ") + "]") : "";
    var sfx = String(c.tagSuffix || "").trim();
    if (sfx) {
        sfx = sfx
            .replace(/\{chan\}/g, chName)
            .replace(/\{acc\}/g, String(name || ""))
            .replace(/\{scene\}/g, sceneLabel || "")
            .replace(/\{id\}/g, String(from || ""));
        line = line ? (line + " " + sfx) : sfx;
    }
    return line;
}
async function ensureChatValid(chatId) {
    if (!chatId) return false;
    var now = Date.now();
    state.chatCheck = state.chatCheck || {};
    var c = state.chatCheck[chatId];
    if (c && (now - c.at) < 30000) return c.ok;
    var ok = true;
    try {
        var lr = await Tools.Chat.listChats();
        var arr = (lr && (lr.chats || lr.items || lr.list)) || (Array.isArray(lr) ? lr : []);
        if (arr && arr.length >= 0) {
            ok = false;
            for (var i = 0; i < arr.length; i++) {
                var cid = String(arr[i].chatId || arr[i].id || "");
                if (cid === String(chatId)) { ok = true; break; }
            }
        }
    } catch (e) { ok = true; }
    state.chatCheck[chatId] = { at: now, ok: ok };
    return ok;
}

// scene: "group" 群聊 / "c2c" 私聊 / "" 未知（比如自检、微信暂未区分）
// 只用于标记里那一段文字，不影响消息路由。
async function process(name, channel, from, id, text, chatId, atts, scene) {
    if (chatId) {
        var _okChat = await ensureChatValid(chatId);
        if (!_okChat) {
            await rlog("CHAT_GONE " + name + " " + chatId);
            // 按来源重建「那一个」对话；不能一律 rebindChat，否则群聊/私聊对话被删后
            // 会把账号主对话换掉，下一次消息又会新建一个孤儿对话。
            chatId = (await __rebuildChat(name, channel, chatId, from, scene)) || "";
        }
    }
    if (chatId) {
        // [fix] 原来最多等 15 秒，仍然忙就直接 return ""，上层把它当成「没拿到回复」，
        // 这条消息就被丢掉、也永远不会补回。改成「尽量等久，但绝不静默丢弃」：
        // 最多等 5 分钟；就算还忙也继续往下走 enqueue（宁可晚到，也不要没回）。
        var _stillBusy = false;
        try {
            for (var _bw = 0; _bw < 120; _bw++) {
                var stb = await Tools.Chat.agentStatus(chatId);
                var _b = __isBusy(stb);
                _stillBusy = _b;
                if (!_b) break;
                if (_bw === 20 || _bw === 60) await rlog("CHAT_BUSY_WAIT " + name + " n=" + _bw + " st=" + JSON.stringify(stb || {}).slice(0, 120));
                await sleep(2500);
            }
        } catch (e) { }
        if (_stillBusy) await rlog("CHAT_BUSY_PROCEED " + name + " " + chatId);
    }
    if (!chatId) {
        try {
            var cr = await __newChat(name);
            chatId = (cr && cr.chatId) || "";
            if (chatId) {
                try { await Tools.Chat.updateTitle(chatId, channel + " " + name + " " + (from || "")); } catch (e0) { }
                await writeFile(ap(name, "binding.json"), JSON.stringify({ chatId: chatId, chatTitle: channel + " " + name, enabled: true }, null, 2));
                try { await putCfg(name, { channel: channel, chatId: chatId }); } catch (e1) { }
                await rlog("CHAT_CREATED " + name + " " + chatId);
            }
        } catch (e) {
            await rlog("CREATE_CHAT_SKIP " + name + " " + errText(e));
        }
    }
    if (!chatId) { await rlog("NO_BINDING " + name + " 未绑定对话，消息丢弃"); return ""; }
    return enqueue(chatId, async function () {
        var t0 = Date.now();
        await rlog("ASK_START " + name + " q=" + t0);
        var _ch = (channel === "selftest") ? "自检" : chLabel(channel);
        var _body = __cleanText(text);
        // 把多模态标签从正文里抽出来，放在整条消息的最末尾。
        // 平台只在 attachment 标签后面没有其他内容时才注入图像像素。
        var _tags = [];
        _body = String(_body || "").replace(/<attachment[^>]*>[\s\S]*?<\/attachment>/g, function (m0) {
            _tags.push(m0);
            return "";
        }).trim();
        var _nAtt = (atts && atts.length) ? atts.length : 0;
        if (!_body && !_tags.length && !_nAtt) { await rlog("ASK_EMPTY " + name + " " + id); return "__EMPTY__"; }
        // [fix] 只有附件、没有文字时也要放行。原先这里只看正文，QQ 只发一张图
        // 就会被判成空消息直接丢掉（ASK_EMPTY），图和这一轮都不会到模型那里。
        if (!_body && !_tags.length) _body = "（只发了附件，没有文字）";
        // 通道标记：默认带上，模型能分清消息是从哪个通道、哪个账号、群聊还是私聊来的。
        // 主开关 chanTag 关掉就整行都不加；打开后每一段还能单独关。
        // 抽成独立函数只为一件事：自定义后缀的拼接规则要能单独测。
        var _tcfg = {};
        try { _tcfg = liveCfg(name) || {}; } catch (eTG) { _tcfg = {}; }
        var _tagLine = __tagLineOf(name, channel, from, scene, _tcfg);
        // 发文件不再靠这句提示词注入：已经有 bridge_send_file 工具，工具描述里写清了能力，
        // 模型判断该发文件时自己会调。（[[file:路径]] 的解析还留着当兜底，不再对外宣传。）
        // [fix] 标记紧贴正文的下一行。原来中间是 \n\n，渲染出来会多顶一行空白，
        // 正文和 [QQ qq-1] 之间看着空空的。
        var _tailPart = _tagLine + (_tags.length ? (String.fromCharCode(10) + _tags.join(String.fromCharCode(10))) : "");
        var payload = _body ? (_body + (_tailPart ? (String.fromCharCode(10) + _tailPart) : "")) : _tailPart;
        try {
            var acc = await ask(chatId, payload, atts);
            await rlog("ASK " + name + " msg=" + id + " ms=" + (Date.now() - t0) + " len=" + acc.length);
            if (acc) state.replied++;
            return acc || null;
        } catch (e) {
            var em = errText(e);
            await rlog("ASK_ERR " + name + " " + em);
            if (em.indexOf("does not exist") >= 0) {
                var nid = await __rebuildChat(name, channel, chatId, from, scene);
                if (nid) {
                    try {
                        var acc2 = await ask(nid, payload, atts);
                        await rlog("ASK_REBIND_OK " + name + " len=" + acc2.length);
                        if (acc2) state.replied++;
                        return acc2 || null;
                    } catch (e2) { await rlog("ASK_REBIND_ERR " + name + " " + errText(e2)); }
                }
            }
            return "";
        }
    });
}

// ============ 微信账号 ============
function wxHeaders(a) {
    var h = { "Content-Type": "application/json", "User-Agent": "operit-bridge-rt/1.7" };
    if (a.token) { h["Authorization"] = "Bearer " + a.token; h["AuthorizationType"] = "ilink_bot_token"; }
    return h;
}
var WX_CH_VER = "2.0.0";
async function wxPost(a, path, body, rt) {
    // 官方做法：base_info 由统一请求函数补，调用点不再各写一遍。
    // 只补 iLink 接口 —— "/sendmessage" 是「公开接口」通道自己的协议，不加私货。
    var src = body || {}, b = {};
    for (var k in src) if (Object.prototype.hasOwnProperty.call(src, k)) b[k] = src[k];
    if (String(path).indexOf("/ilink/bot/") === 0) {
        b.base_info = { channel_version: WX_CH_VER, bot_agent: "Operit/" + WX_CH_VER };
    }
    var r = await Tools.Net.http({ url: a.baseUrl + path, method: "POST", headers: wxHeaders(a),
        body: JSON.stringify(b), connect_timeout: 20, read_timeout: rt || 40, responseType: "text", follow_redirects: false });
    if (!r || r.statusCode < 200 || r.statusCode >= 300) throw new Error("HTTP " + (r && r.statusCode) + ": " + String(r && r.content).slice(0, 160));
    return JSON.parse(r.content);
}
function pickText(m) {
    // [fix] 原先只读 item_list[0]，文本若在第二个及以后的 item 里就取不到，会被当成无正文。
    try {
        var il = m.item_list || [];
        for (var i = 0; i < il.length; i++) {
            var it = il[i];
            if (it && it.text_item && typeof it.text_item.text === "string" && it.text_item.text) return it.text_item.text;
        }
    } catch (e) { }
    return m.text || m.content || "";
}
function pickId(m) { if (m.msg_id) return m.msg_id; try { var it = (m.item_list || [])[0]; if (it && it.msg_id) return it.msg_id; } catch (e) {} return String(m.message_id || ""); }

var __typingLive = {};
var __typingStart = {};
var WX_TEXT_LIMIT = 1500;
var QQ_TEXT_LIMIT = 1500;
var TYPING_MIN_MS = 3000;
async function wxTypingKeep(a, userId, ctxToken) {
    if (!a || !userId) return;
    var key = a.name + "|" + userId;
    if (__typingLive[key]) return;
    __typingLive[key] = true;
    __typingStart[key] = Date.now();
    try {
        await writeFile(HUB + "typing/" + a.name + ".json", JSON.stringify({ at: Date.now(), user: userId }));
    } catch (e) { await rlog("TYPING_MARK_ERR " + a.name + " " + errText(e)); }
}
async function wxTypingStop(a, userId) {
    if (!a || !userId) return;
    var key = a.name + "|" + userId;
    var _st = __typingStart[key] || 0;
    var _left = TYPING_MIN_MS - (Date.now() - _st);
    if (_st && _left > 0) { await sleep(_left); }
    delete __typingStart[key];
    __typingLive[key] = false;
    try { await Tools.Files.deleteFile(HUB + "typing/" + a.name + ".json"); } catch (e) { }
    await rlog("WX_TYPING_KEEP " + a.name + " done");
}

async function wxReply(a, to, ctx, text) {
    text = __cleanText(text);
    if (!text) { await rlog("REPLY_EMPTY " + a.name); return; }
    if (a.cfg && a.cfg.channel === "http") {
        var r0 = await wxPost(a, "/sendmessage", { to: to, text: text, reply_to: String(ctx || "") }, 30);
        await rlog("HTTP_REPLY " + a.name + " " + JSON.stringify(r0 || {}).slice(0, 100));
        return;
    }
    var parts = await __splitFor(a && a.cfg, a.name, text, WX_TEXT_LIMIT);
    if (parts.length > 1) { await rlog("WX_SPLIT " + a.name + " parts=" + parts.length + " len=" + text.length); }
    for (var pi = 0; pi < parts.length; pi++) {
        if (pi > 0) { await sleep(300); }
        var msg = { to_user_id: to, client_id: "rt-" + Date.now() + "-" + Math.floor(Math.random() * 1000),
            message_type: 2, message_state: 2, item_list: [{ type: 1, text_item: { text: parts[pi] } }] };
        if (ctx) msg.context_token = ctx;
        var r = await wxPost(a, "/ilink/bot/sendmessage", { msg: msg }, 30);
        await rlog("WX_REPLY " + a.name + " " + (r && r.errcode === 0 ? "ok" : JSON.stringify(r).slice(0, 100)));
    }
}

async function __wxMedia(a, m, msgId) {
    try {
        var items = m.item_list || [];
        var jobs = [];
        for (var i = 0; i < items.length; i++) {
            var it = items[i] || {};
            var t = it.type;
            var node = null, kind = "", fname = "";
            if (t === 2 && it.image_item) { node = it.image_item; kind = "img"; }
            else if (t === 3 && it.voice_item) { node = it.voice_item; kind = "voice"; }
            else if (t === 4 && it.file_item) { node = it.file_item; kind = "file"; fname = String(node.file_name || ""); }
            else if (t === 5 && it.video_item) { node = it.video_item; kind = "video"; }
            if (!node) continue;
            var media = node.media || {};
            var url = media.full_url || "";
            if (!url) continue;
            // 微信的 aes_key 在 media 层，且是 base64（解出来是 32 位 hex 字符串）。
            // 下载脚本只认长度为 32 的 hex 字符串，所以这里先解码成 hex 再传。
            // 之前写成 node.aeskey / node.aes_key 取不到值，导致密文被原样存盘、
            // 头部认不出格式、文件名没有扩展名，最终被当成图片处理。
            var key = "";
            var rawKey = String(media.aes_key || media.aeskey || node.aeskey || node.aes_key || "").trim();
            if (rawKey) {
                if (/^[0-9a-fA-F]{32}$/.test(rawKey)) {
                    key = rawKey.toLowerCase();
                } else {
                    try {
                        var dec = "";
                        var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
                        var s = rawKey.replace(/[^A-Za-z0-9+/]/g, "");
                        var buf = 0, bits = 0;
                        for (var bi = 0; bi < s.length; bi++) {
                            buf = (buf << 6) | B64.indexOf(s.charAt(bi));
                            bits += 6;
                            if (bits >= 8) {
                                bits -= 8;
                                var by = (buf >> bits) & 0xff;
                                if (by >= 0x20 && by < 0x7f) dec += String.fromCharCode(by);
                            }
                        }
                        if (/^[0-9a-fA-F]{32}$/.test(dec)) key = dec.toLowerCase();
                    } catch (eK) { }
                }
            }
            if (!key) await rlog("WX_NO_AESKEY " + a.name + " " + String(fname || kind));
            jobs.push({ url: url, key: key, kind: kind, name: fname });
        }
        if (!jobs.length) return "";
        var tag = String(msgId).replace(/[^a-zA-Z0-9]/g, "").slice(-20) + "_" + Date.now();
        var outs = [];
        for (var k = 0; k < jobs.length; k++) {
            var job = jobs[k];
            var jobTag = tag + "_" + k;
            var outPath = MEDIA_PY + job.kind + "_wx_" + jobTag;
            // 微信的 file_item 带原始文件名，直接把扩展名带上，避免下载后无从判断格式
            if (job.kind === "file" && job.name) {
                var _dot = String(job.name).lastIndexOf(".");
                if (_dot > 0) {
                    var _extn = String(job.name).slice(_dot).replace(/[^A-Za-z0-9.]/g, "");
                    if (_extn && _extn.length <= 10) outPath += _extn;
                }
            }
            var payload = { url: job.url, key: job.key, out: outPath, kind: job.kind, name: job.name };
            try { await Tools.Files.mkdir(MEDIA_DIR); } catch (e0) { }
            await writeFile(MEDIA_DIR + "job_" + jobTag + ".json", JSON.stringify(payload));
            var got = "";
            for (var w = 0; w < 240; w++) {
                await sleep(250);
                try {
                    var rj = await readFile(MEDIA_DIR + "done_" + jobTag + ".json");
                    if (rj) {
                        var jd = JSON.parse(rj);
                        try { await Tools.Files.deleteFile(MEDIA_DIR + "done_" + jobTag + ".json"); } catch (eD) { }
                        if (jd && jd.ok) got = __vp(jd.path || "");
                        else await rlog("WX_MEDIA_FAIL " + a.name + " " + job.kind + " " + String(jd && jd.err));
                        break;
                    }
                } catch (eR) { }
            }
            if (got) outs.push({ kind: job.kind, path: got, name: job.name });
        }
        if (!outs.length) { await rlog("WX_MEDIA_EMPTY " + a.name + " jobs=" + jobs.length); return ""; }
        await rlog("WX_MEDIA " + a.name + " n=" + outs.length);
        return outs;
    } catch (e) {
        await rlog("WX_MEDIA_ERR " + errText(e));
        return "";
    }
}

async function wxHandle(a, gen, m) {
    var _isHttp = !!(a.cfg && a.cfg.channel === "http");
    var id = _isHttp ? (m.id || m.msg_id || "") : pickId(m);
    var text = _isHttp ? (m.text || "") : pickText(m);
    var from = _isHttp ? (m.from || m.from_user_id || "") : (m.from_user_id || m.from || "");
    var _hasImg = false;
    if (!_isHttp) { var _il = m.item_list || []; for (var _ii = 0; _ii < _il.length; _ii++) { var _t2 = _il[_ii] && _il[_ii].type; if (_t2 === 2 || _t2 === 3 || _t2 === 4 || _t2 === 5) { _hasImg = true; break; } } }
    if (!id || (!text && !_hasImg)) return;
    if (_hasImg) {
        var _mds = await __wxMedia(a, m, id);
        if (_mds && _mds.length) {
            var _lines = [];
            for (var _mi = 0; _mi < _mds.length; _mi++) {
                var _mk = _mds[_mi].kind;
                var _ml = (_mk === "img") ? "[图片] " : ((_mk === "voice") ? "[语音] " : ((_mk === "video") ? "[视频] " : ((_mk === "file") ? "[文件] " : "[附件] ")));
                _lines.push(_ml + _mds[_mi].path);
            }
            var _blk = _lines.join(String.fromCharCode(10));
            text = text ? (text + String.fromCharCode(10) + _blk) : _blk;
        } else {
            text = text ? (text + String.fromCharCode(10) + "[附件下载失败]") : "[附件下载失败]";
        }
    }
    var key = a.name + "|" + id;
    if (__seenHas(key)) return;
    __inflightClean();
    if (!__inflightTake(key)) { await rlog("DUP_INFLIGHT " + a.name + " " + id); return; }
    state.received++;
    await rlog("RECV [" + (a.cfg && a.cfg.channel) + "] " + a.name + " " + from + ": " + String(text).slice(0, 500));
    try { pushEvent(a.name, id, from, text); } catch (e0) {}
    if (!_isHttp) { void wxTypingKeep(a, from, m.context_token || ""); }
    var _wxAtts = [];
    var _wxSrc = [];
    if (_isHttp && text) {
        try {
            var _pl = String(text).split(String.fromCharCode(10));
            for (var _pk = 0; _pk < _pl.length; _pk++) {
                var _pm = _pl[_pk].match(/^\[(?:图片|语音|视频|文件|附件)\]\s+(\/\S+)$/);
                if (!_pm) continue;
                var _pp = _pm[1];
                var _pn = _pp.substring(_pp.lastIndexOf("/") + 1);
                var _pa = await __mkAttach(_pp, _pn, __mimeOf(_pp, ""), (state.chatFix && state.chatFix[a.name]) || a.chatId);
                if (_pa) { _wxAtts.push(_pa); _wxSrc.push(_pp); }
            }
        } catch (eP) { }
    }
    if (_mds && _mds.length) {
        for (var _aj = 0; _aj < _mds.length; _aj++) {
            var _ao = await __mkAttach(_mds[_aj].path, _mds[_aj].name || ("wx_" + _mds[_aj].kind), __mimeOf(_mds[_aj].path, _mds[_aj].kind), (state.chatFix && state.chatFix[a.name]) || a.chatId);
            if (_ao) { _wxAtts.push(_ao); _wxSrc.push(_mds[_aj].path); }
        }
    }
    if (_wxAtts.length) text = __stripAttLines(text, _wxSrc);
    var _wkey = a.name + "|" + from;
    if (!_isHttp && (__attPend[_wkey] || (_wxAtts.length && !String(text || "").trim()))) {
        var _wheld = await __attHold(_wkey, text, _wxAtts, __attWaitOf(a));
        if (!_wheld) {
            __markSeen(key);
            // 这里不要关「正在输入」：那条挂起的消息还在等，关掉对方会看到输入状态忽然消失。
            return;
        }
        text = _wheld.text; _wxAtts = _wheld.atts;
    }
    try { await __peerSave(a.name, { from: from, ctx: (m && m.context_token) || "", msgId: id, at: Date.now(), text: String(text || "").slice(0, 4000), atts: _wxSrc.slice(0, 4) }); } catch (eP) { }
    var acc = await process(a.name, _isHttp ? "http" : "wechat", from, id, text, (state.chatFix && state.chatFix[a.name]) || a.chatId, _wxAtts);
    if (acc === "__EMPTY__") { __markSeen(key); if (!_isHttp) { void wxTypingStop(a, from); } return; }
    if (!acc) {
        if (!_isHttp) { void wxTypingStop(a, from); }
        // [fix] 原来失败会 push 到 state.retry 里重新走 wxHandle，等于把同一条消息
        // 再注入一遍：对话里出现两条一样的用户气泡，还会抢占上一轮；
        // 而且这个队列只被 wxLoopOnce 消费，没开微信账号时永远不排空。
        // 现在改为只从对话里取回已经生成的正文，取不到就落 seen 丢弃。
        var _cid = (state.chatFix && state.chatFix[a.name]) || a.chatId;
        acc = await __recoverReply(_cid, 3);
        if (acc) {
            await rlog("RECOVER " + a.name + " " + id + " len=" + acc.length);
        } else {
            __markSeen(key);
            if (state.retryN && state.retryN[key]) delete state.retryN[key];
            await rlog("DROP " + a.name + " " + id);
            return;
        }
    }
    // [fix] 必须先判代次再落 seen。原来顺序反了：插件重启（gen 变了）时这一轮作废，
    // 但 key 已经写进 seen，于是这条消息被当成「已处理」，补偿也不会再看它，
    // 回复就永远发不出去了 —— 这正是「重启后这条没回音」的成因之一。
    if (gen !== state.gen) { if (!_isHttp) { void wxTypingStop(a, from); } return; }
    __markSeen(key);
    if (state.retryN && state.retryN[key]) delete state.retryN[key];
    if (!_isHttp) { await wxTypingStop(a, from); }
    // [fix] peer 必须带本轮的消息 ID：__deliverOnce 用它算「这一轮」的指纹。
    // 不带的话 turnKey 恒为空 —— 用户两次问同一句、AI 两次回同一句（比如都回「在」），
    // 第二条会被判成「已发过」直接跳过（DEDUP_SKIP），对方什么也收不到。
    // 顺带对齐补偿链路：last_peer.json 里存的 msgId 就是它，两边指纹才会一致。
    try { await __deliverOnce(a.name, "wechat", a, { from: from, msgId: id, ctx: (_isHttp ? id : (m.context_token || "")) }, acc); }
    catch (e) { await rlog("SEND_ERR " + a.name + " " + errText(e)); }
}

async function startWechat(acc, gen) {
    var cfg = acc.cfg, a = { name: cfg.name, cfg: cfg, token: "", baseUrl: "https://ilinkai.weixin.qq.com", chatId: cfg.chatId || "", syncBuf: "", running: false };
    var seed = state.seeds[cfg.name] || {};
    if (!seed.account) { try { seed.account = await readFile(ap(cfg.name, "account.json")); } catch (e) {} }
    if (!seed.binding) { try { seed.binding = await readFile(ap(cfg.name, "binding.json")); } catch (e) {} }
    if (!seed.sync) { try { seed.sync = await readFile(ap(cfg.name, "sync_buf.txt")); } catch (e) {} }
    var info = {}; try { info = JSON.parse(seed.account || "{}"); } catch (e) {}
    var bind = {}; try { bind = JSON.parse(seed.binding || "{}"); } catch (e) {}
    a.token = info.wechatToken || info.token || info.accessToken || "";
    a.baseUrl = info.baseUrl || a.baseUrl;
    if (!a.chatId) a.chatId = bind.chatId || "";
    a.syncBuf = String(seed.sync || "").trim();
    if (!a.token) { await rlog("WX_SKIP_NO_TOKEN " + cfg.name); return; }
    a.running = true;
    acc.runtime = a;
    state.wxRuntime = state.wxRuntime || {};
    state.wxRuntime[cfg.name] = a;
    await rlog("WX_START " + cfg.name + " chat=" + (a.chatId || "-") + " tokenLen=" + a.token.length);
    await markRun(cfg.name, true);
    void ensureWxPoll();
    // [fix] 之前把 Python 的 wxpoll.py 停掉、改成「只保留 JS 轮询」时，只写了停的那一半，
    // 忘了启动 __wxTick —— 结果微信通道白天黑夜都没有任何东西在拉 getupdates，
    // accounts/wx-1/sync_buf.txt 一直停在 6 天前，日志里 WX_POLL 一条都没有，
    // 表现就是「微信发消息一点反应都没有」。__wxTick 原来只在公开接口的 startHttp 里调用过。
    void __wxTick(a, gen);
}

// ============ 通用接口账号 ============

// [v1.7] HTTP 渠道：外部程序充当“腾讍”，字段完全兼容 iLink
// ============ QQ 通道（官方 Bot API + Gateway WS） ============
async function qqHttp(method, url, token, bodyObj, timeout) {
    var headers = { "Content-Type": "application/json" };
    if (token) headers["Authorization"] = "QQBot " + token;
    var opt = { url: url, method: method, headers: headers, connect_timeout: 10, read_timeout: timeout || 15, responseType: "text" };
    if (bodyObj !== null && bodyObj !== undefined) opt.body = JSON.stringify(bodyObj);
    var r = await Tools.Net.http(opt);
    var code = r && r.statusCode;
    var txt = String((r && r.content) || "");
    if (!(code >= 200 && code < 300)) throw new Error("HTTP " + code + " " + txt.slice(0, 120));
    if (!txt.trim()) return {};
    return JSON.parse(txt);
}
async function qqTokenOf(a) {
    var now = Date.now();
    if (a.qqToken && a.qqTokenExp && now < a.qqTokenExp - 60000) return a.qqToken;
    var j = await qqHttp("POST", "https://bots.qq.com/app/getAppAccessToken", "", { appId: a.appId, clientSecret: a.appSecret });
    if (!j || !j.access_token) throw new Error("取 token 失败: " + JSON.stringify(j).slice(0, 120));
    a.qqToken = j.access_token;
    a.qqTokenExp = now + (Number(j.expires_in || 7200) * 1000);
    return a.qqToken;
}
// 存活的 QQ 运行时。重连时 startQQ 会拿到一个临时 acc，新建的 runtime 不在
// state.accounts 里，只按 state.accounts 清理会漏掉它，旧连接就再也关不掉。
var __qqLive = [];
// 每个账号只允许存在一条连接：name → 当前那一条。
// 没有这张表的时候，改配置重启、断线重连各自都能建一条新连接，
// 而旧连接只要没被真正关掉就还活着。平台把同一条群消息推给每一条连接，
// 各自按自己启动那一刻的配置快照判断，于是出现「开关明明开了，另一个连接照旧放行」。
var __qqCur = {};
// 实例序号，只用来让日志分得清是哪条连接在说话。
var __qqRid = 0;
// 账号当前的最新配置。runtime 里的 a.cfg 是启动那一刻的快照，改完配置重启过程中
// 它可能已经过期；凡是判断开关，都以这里查到的为准，避免按旧值干活。
function liveCfg(name) {
    var cfg = state.cfg || state.cfgOverride;
    if (!cfg || !cfg.accounts) return null;
    for (var i = 0; i < cfg.accounts.length; i++) {
        if (cfg.accounts[i] && cfg.accounts[i].name === name) return cfg.accounts[i];
    }
    return null;
}
async function startQQ(acc, gen) {
    var cfg = acc.cfg;
    var aj = await readJsonSafe(ap(cfg.name, "account.json"), {});
    var a = {
        rid: ++__qqRid,
        name: cfg.name, cfg: cfg, chatId: cfg.chatId || aj.chatId || "",
        appId: String(cfg.appId || aj.appId || ""), appSecret: String(cfg.appSecret || aj.appSecret || ""),
        running: true, ws: null, seq: null, hb: 0, nextHb: 0, awaitingAck: true, sessionId: "", qqToken: "", qqTokenExp: 0
    };
    acc.runtime = a;
    // [fix] 同账号只留一条连接。先把上一次的实例关掉再开新的，
    // 否则平台上会有两条以上连接同时收同一条消息，开关就只在一部分连接上生效。
    try {
        var _old = __qqCur[cfg.name];
        if (_old && _old !== a) {
            try { await qqStop(_old); } catch (eO) { }
            await rlog("QQ_KILL_OLD " + cfg.name + " #" + (_old.rid || "?"));
        }
    } catch (eO2) { }
    __qqCur[cfg.name] = a;
    // [fix] 重连时传进来的是临时对象 {cfg:...}，新 runtime 只挂在它身上，
    // state.accounts[i].runtime 仍然指向那个已经 stopped 的旧对象。
    // 外部（补偿扫描、状态快照、发送）拿到旧对象时，ws 已是 null，容易判错状态。
    try {
        for (var _ri = 0; _ri < state.accounts.length; _ri++) {
            var _ra = state.accounts[_ri];
            if (_ra && _ra !== acc && _ra.cfg && _ra.cfg.name === cfg.name) _ra.runtime = a;
        }
    } catch (eRs) { }
    __qqLive.push(a);
    if (__qqLive.length > 16) {
        var _keep = [];
        for (var _qi2 = 0; _qi2 < __qqLive.length; _qi2++) { if (__qqLive[_qi2] && __qqLive[_qi2].ws) _keep.push(__qqLive[_qi2]); }
        __qqLive = _keep;
    }
    if (!a.appId || !a.appSecret) { a.running = false; await rlog("QQ_SKIP_NO_CRED " + cfg.name); return; }
    try {
        var tok = await qqTokenOf(a);
        var gw = await qqHttp("GET", "https://api.sgroup.qq.com/gateway/bot", tok, null);
        if (!gw || !gw.url) throw new Error("gateway 为空: " + JSON.stringify(gw).slice(0, 100));
        var sep = String(gw.url).indexOf("?") < 0 ? "?" : "&";
        var r = await Promise.race([
            Tools.Net.webSocket({ op: "open", url: gw.url + sep + "v=1&encoding=json", connect_timeout_seconds: 20 }),
            new Promise(function (res, rej) { setTimeout(function () { rej(new Error("WS_OPEN_TIMEOUT")); }, 15000); })
        ]);
        if (!r || r.op !== "open") throw new Error("ws 打开失败");
        a.ws = r.handle;
        // 开 ws 这段时间里可能已经有新实例接手了。自己就不再往下走，
        // 否则会留下一条没人读的连接：平台照样把消息推给它，等于白占一条。
        if (__qqCur[cfg.name] !== a) { try { await qqStop(a); } catch (eQ5) { } return; }
        await rlog("QQ_START " + cfg.name + " #" + a.rid + " chat=" + (a.chatId || "-"));
        await markRun(cfg.name, true);
        state.qqRetry = 0;
        void qqTick(a, gen);
    } catch (e) {
        a.running = false;
        // 建立失败就别在登记表里占着位置，否则会挡住后面正常重连的机会。
        try { if (a.name && __qqCur[a.name] === a) delete __qqCur[a.name]; } catch (eQ0) { }
        await rlog("QQ_START_ERR " + cfg.name + " #" + (a.rid || "?") + " " + errText(e));
        if (state.running && gen === state.gen) {
            state.qqRetry = (state.qqRetry || 0) + 1;
            if (state.qqRetry <= 3) {
                await sleep(8000);
                if (state.running && gen === state.gen && !__qqCur[cfg.name]) {
                    // 重试用当前配置：失败这 8 秒里开关可能刚被改过。
                    var _cfT = liveCfg(cfg.name) || cfg;
                    try { await startQQ({ cfg: _cfT }, gen); } catch (eQ2) { }
                }
            }
        }
    }
}
async function qqSend(a, obj) {
    if (!a.ws) throw new Error("no ws");
    await Tools.Net.webSocket({ op: "send", handle: a.ws, text: JSON.stringify(obj) });
}
// 下载附件时会卡在等待循环里几十秒到一分钟，这段时间 qqTick 不再循环，
// 心跳也发不出去 —— 网关判定掉线就会断开重连（现象：发一张图之后连接就断一次，
// 顺带把图片那条消息的回复也弄丢）。等待期间顺手把心跳补上。
async function __qqHbPump(a) {
    try {
        if (!a || !a.ws || !(a.hb > 0)) return;
        if (Date.now() < a.nextHb) return;
        if (!a.awaitingAck) return;
        await qqSend(a, { op: 1, d: a.seq });
        a.awaitingAck = false;
        a.nextHb = Date.now() + a.hb;
    } catch (e) { }
}
// 两条长连接（QQ / 飞书）的收尾是同一件事：标记停、关 socket、从存活表摘掉、
// 再从「当前登记」里删掉自己。合成一份，免得多一处要同步。
async function __wsStop(a, live, cur) {
    if (!a) return;
    a.running = false;
    if (a.ws) { try { await Tools.Net.webSocket({ op: "close", handle: a.ws }); } catch (e) {} a.ws = null; }
    try { var _k = live.indexOf(a); if (_k >= 0) live.splice(_k, 1); } catch (e0) { }
    // 只有自己还是登记在册的那条，才把登记清掉；否则会把后来新建的连接一起抹掉。
    try { if (a.name && cur[a.name] === a) delete cur[a.name]; } catch (e1) { }
}
async function qqStop(a) { return __wsStop(a, __qqLive, __qqCur); }
async function qqTick(a, gen) {
    // 只有当前登记的实例可以继续读事件。旧实例（配置切换、重连替换掉的）在这里
    // 自然终止：不读、不处理、也不再触发重连，避免多条连接各按各的配置干活。
    if (__qqCur[a.name] !== a) return;
    if (!(state.running && a.running && gen === state.gen && a.ws)) return;
    try {
        var r = await Tools.Net.webSocket({ op: "read", handle: a.ws });
        var evs = (r && r.events) || [];
        var _fatal = null;
        for (var i = 0; i < evs.length; i++) {
            var ev = evs[i];
            if (ev.type === "message") {
                var f = null; try { f = JSON.parse(ev.text); } catch (e) { continue; }
                try { await qqFrame(a, gen, f); }
                catch (eF) {
                    var _fm = errText(eF);
                    // op7 / op9 是「这条连接该重连了」，不是这条消息有问题。
                    // 记下来，先把同一批里剩下的消息处理完再断开：
                    // 原来直接抛出去，一批两条消息时后一条就被整批丢掉。
                    if (_fm.indexOf("QQ_OP") === 0) { _fatal = eF; continue; }
                    await rlog("QQ_FRAME_ERR " + a.name + " #" + (a.rid || "?") + " " + _fm);
                }
            }
            else if (ev.type === "closed") throw new Error("连接被关闭");
            else if (ev.type === "error") throw new Error(ev.message || "ws error");
        }
        if (_fatal) throw _fatal;
        var now = Date.now();
        if (a.hb > 0 && now >= a.nextHb) {
            if (!a.awaitingAck) throw new Error("心跳无 ACK");
            await qqSend(a, { op: 1, d: a.seq });
            a.awaitingAck = false; a.nextHb = now + a.hb;
        }
    } catch (e) {
        await rlog("QQ_TICK_ERR " + a.name + " #" + (a.rid || "?") + " " + errText(e));
        // 先记住「断线的是不是当前那条」。被替换掉的旧实例断线不该再拉起新连接，
        // 否则它会把刚接手的那条顶掉，来回互踢。
        var _mine = (__qqCur[a.name] === a);
        await qqStop(a);
        if (_mine && state.running && gen === state.gen) {
            await sleep(5000);
            if (state.running && gen === state.gen && !__qqCur[a.name]) {
                await rlog("QQ_RECONNECT " + a.name);
                // 重连要用当前配置，不能用断线前那份快照：
                // 断线期间很可能刚改过开关，拿旧快照重连等于把改动回滚了。
                var _cfR = liveCfg(a.name) || a.cfg;
                try { await startQQ({ cfg: _cfR }, gen); } catch (eRc) { await rlog("QQ_RECONNECT_ERR " + a.name + " " + errText(eRc)); }
            }
        }
        return;
    }
    setTimeout(function () { void qqTick(a, gen); }, 120);
}
// ============ 飞书通道（自建应用 + 官方长连接） ============
// 协议照官方 feishu_bot 包实现：pbbp2 帧走二进制 WebSocket，不需要公网回调地址。
// 和 QQ 的差别只有三处：帧是二进制（base64 进出）、每条事件要回 ACK、群聊 @ 判断看 mentions。
var FS_ROOT = "https://open.feishu.cn";
var FS_TEXT_LIMIT = 3000;
var FS_UP_MAX = 25 * 1024 * 1024;
var FS_IMG_MAX = 10 * 1024 * 1024;
var __fsB64A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function __fsB64Enc(bytes) {
    var out = "", n = bytes.length;
    for (var i = 0; i < n; i += 3) {
        var b0 = bytes[i], b1 = (i + 1 < n) ? bytes[i + 1] : 0, b2 = (i + 2 < n) ? bytes[i + 2] : 0;
        var v = (b0 << 16) | (b1 << 8) | b2;
        out += __fsB64A.charAt((v >>> 18) & 63) + __fsB64A.charAt((v >>> 12) & 63)
            + ((i + 1 < n) ? __fsB64A.charAt((v >>> 6) & 63) : "=")
            + ((i + 2 < n) ? __fsB64A.charAt(v & 63) : "=");
    }
    return out;
}
function __fsB64Dec(s) {
    s = String(s || "").replace(/[\r\n\t ]/g, "");
    if (!s || s.length % 4 !== 0) throw new Error("FS_B64_BAD len=" + s.length);
    var pad = (s.slice(-2) === "==") ? 2 : ((s.slice(-1) === "=") ? 1 : 0);
    var total = Math.floor(s.length / 4) * 3 - pad;
    var out = [], len = s.length;
    for (var i = 0; i < len; i += 4) {
        var a = __fsB64A.indexOf(s.charAt(i)), b = __fsB64A.indexOf(s.charAt(i + 1));
        var c = __fsB64A.indexOf(s.charAt(i + 2)), d = __fsB64A.indexOf(s.charAt(i + 3));
        if (a < 0 || b < 0) throw new Error("FS_B64_CHAR");
        if (c < 0) c = 0;
        if (d < 0) d = 0;
        var v = (a << 18) | (b << 12) | (c << 6) | d;
        if (out.length < total) out.push((v >>> 16) & 255);
        if (out.length < total) out.push((v >>> 8) & 255);
        if (out.length < total) out.push(v & 255);
    }
    return out;
}
function __fsUtf8Enc(str) {
    var enc = encodeURIComponent(String(str)), out = [];
    for (var i = 0; i < enc.length; i++) {
        if (enc.charAt(i) === "%") { out.push(parseInt(enc.slice(i + 1, i + 3), 16)); i += 2; }
        else out.push(enc.charCodeAt(i) & 255);
    }
    return out;
}
function __fsUtf8Dec(bytes) {
    var esc = "";
    for (var i = 0; i < bytes.length; i++) {
        var h = bytes[i].toString(16);
        esc += "%" + (h.length < 2 ? "0" + h : h);
    }
    try { return decodeURIComponent(esc); } catch (e) { return ""; }
}
function __fsVarintPush(out, n) {
    var v = Math.floor(Number(n) || 0);
    if (v < 0) v = 0;
    while (v >= 128) { out.push((v & 127) | 128); v = Math.floor(v / 128); }
    out.push(v & 127);
}
function __fsVarintRead(b, pos) {
    var result = 0, mul = 1, c = 0, guard = 0;
    do {
        if (pos.i >= b.length) throw new Error("FS_TRUNC_VARINT");
        c = b[pos.i++];
        result += (c & 127) * mul;
        mul *= 128;
        if (++guard > 10) throw new Error("FS_VARINT_TOO_LONG");
    } while (c & 128);
    return result;
}
// 帧字段：1=seq 2=log 3=service 4=method 5=headers(1=key,2=value) 8=payload 9=extra
function __fsReadFrame(b64) {
    var b = __fsB64Dec(b64), pos = { i: 0 };
    var f = { seq: 0, log: 0, service: 0, method: 0, headers: {}, payload: [], extra: [] };
    while (pos.i < b.length) {
        var tag = __fsVarintRead(b, pos), field = Math.floor(tag / 8), wire = tag & 7;
        if (wire === 0) {
            var v = __fsVarintRead(b, pos);
            if (field === 1) f.seq = v;
            else if (field === 2) f.log = v;
            else if (field === 3) f.service = v;
            else if (field === 4) f.method = v;
        } else if (wire === 2) {
            var size = __fsVarintRead(b, pos);
            if (size > b.length - pos.i) throw new Error("FS_TRUNC_FIELD");
            var sub = b.slice(pos.i, pos.i + size);
            pos.i += size;
            if (field === 5) {
                var hp = { i: 0 }, hk = "", hv = "";
                while (hp.i < sub.length) {
                    var t2 = __fsVarintRead(sub, hp), f2 = Math.floor(t2 / 8), w2 = t2 & 7;
                    if (w2 === 1) { hp.i += 8; continue; }
                    if (w2 === 5) { hp.i += 4; continue; }
                    if (w2 !== 2) { if (w2 === 0) __fsVarintRead(sub, hp); continue; }
                    var l2 = __fsVarintRead(sub, hp);
                    if (l2 > sub.length - hp.i) throw new Error("FS_TRUNC_HEADER");
                    var sv = sub.slice(hp.i, hp.i + l2);
                    hp.i += l2;
                    if (f2 === 1) hk = __fsUtf8Dec(sv);
                    else if (f2 === 2) hv = __fsUtf8Dec(sv);
                }
                if (hk) f.headers[hk] = hv;
            } else if (field === 8) f.payload = sub;
            else if (field === 9) f.extra.push(sub);
        } else if (wire === 1) pos.i += 8;
        else if (wire === 5) pos.i += 4;
        else throw new Error("FS_BAD_WIRE " + wire);
    }
    return f;
}
function __fsWriteFrame(f) {
    var out = [];
    __fsVarintPush(out, 8); __fsVarintPush(out, f.seq || 0);
    __fsVarintPush(out, 16); __fsVarintPush(out, f.log || 0);
    __fsVarintPush(out, 24); __fsVarintPush(out, f.service || 0);
    __fsVarintPush(out, 32); __fsVarintPush(out, f.method || 0);
    var hd = f.headers || {};
    for (var k in hd) {
        if (!Object.prototype.hasOwnProperty.call(hd, k)) continue;
        var inner = [], kb = __fsUtf8Enc(k), vb = __fsUtf8Enc(String(hd[k] === undefined || hd[k] === null ? "" : hd[k]));
        __fsVarintPush(inner, 10); __fsVarintPush(inner, kb.length);
        for (var i = 0; i < kb.length; i++) inner.push(kb[i]);
        __fsVarintPush(inner, 18); __fsVarintPush(inner, vb.length);
        for (var j = 0; j < vb.length; j++) inner.push(vb[j]);
        __fsVarintPush(out, 42); __fsVarintPush(out, inner.length);
        for (var m = 0; m < inner.length; m++) out.push(inner[m]);
    }
    var pl = f.payload || [];
    if (pl.length) {
        __fsVarintPush(out, 66); __fsVarintPush(out, pl.length);
        for (var n = 0; n < pl.length; n++) out.push(pl[n]);
    }
    var ex = f.extra || [];
    for (var e = 0; e < ex.length; e++) {
        var eb = ex[e] || [];
        __fsVarintPush(out, 74); __fsVarintPush(out, eb.length);
        for (var q = 0; q < eb.length; q++) out.push(eb[q]);
    }
    return __fsB64Enc(out);
}
// 大事件会被服务端拆成多片，按 headers.sum/seq/message_id 拼回去
function __fsJoin(a, f) {
    var total = Number(f.headers.sum === undefined ? 1 : f.headers.sum);
    var index = Number(f.headers.seq === undefined ? 0 : f.headers.seq);
    if (!(total >= 1)) total = 1;
    if (total > 32) throw new Error("FS_FRAG_TOO_MANY");
    if (!(index >= 0 && index < total)) throw new Error("FS_FRAG_BAD_INDEX");
    if (total === 1) return f.payload;
    var id = String(f.headers.message_id || "");
    if (!id) throw new Error("FS_FRAG_NO_ID");
    if (!a.frag) { a.frag = {}; a.fragAt = {}; }
    var now = Date.now();
    for (var k in a.fragAt) {
        if (Object.prototype.hasOwnProperty.call(a.fragAt, k) && a.fragAt[k] < now) { delete a.fragAt[k]; delete a.frag[k]; }
    }
    var cur = a.frag[id];
    if (cur && cur.total !== total) { delete a.frag[id]; delete a.fragAt[id]; cur = null; }
    if (!cur) {
        var cnt = 0;
        for (var kk in a.frag) if (Object.prototype.hasOwnProperty.call(a.frag, kk)) cnt++;
        if (cnt >= 32) throw new Error("FS_FRAG_CACHE_FULL");
        cur = { parts: {}, total: total, n: 0, size: 0 };
        a.frag[id] = cur;
    }
    a.fragAt[id] = now + 15000;
    if (!cur.parts[index]) cur.n++;
    cur.parts[index] = f.payload;
    var size = 0;
    for (var p in cur.parts) if (Object.prototype.hasOwnProperty.call(cur.parts, p)) size += cur.parts[p].length;
    cur.size = size;
    if (size > 1024 * 1024) { delete a.frag[id]; delete a.fragAt[id]; throw new Error("FS_FRAG_TOO_BIG"); }
    if (cur.n !== total) return null;
    var merged = [];
    for (var i = 0; i < total; i++) {
        var part = cur.parts[i] || [];
        for (var j = 0; j < part.length; j++) merged.push(part[j]);
    }
    delete a.frag[id]; delete a.fragAt[id];
    return merged;
}

// ---------- HTTP ----------
async function fsHttp(method, path, token, body, timeout) {
    var url = (path.indexOf("http") === 0) ? path : (FS_ROOT + path);
    var headers = { "Content-Type": "application/json", locale: "zh" };
    if (token) headers["Authorization"] = "Bearer " + token;
    var opt = { url: url, method: method, headers: headers, connect_timeout: 15, read_timeout: timeout || 20, responseType: "text", follow_redirects: false };
    if (body !== null && body !== undefined) opt.body = JSON.stringify(body);
    var r = await Tools.Net.http(opt);
    var code = Number((r && r.statusCode) || 0);
    var txt = String((r && r.content) || "");
    if (!(code >= 200 && code < 300)) throw new Error("飞书 HTTP " + code + " " + txt.slice(0, 160));
    var j = null;
    try { j = txt.trim() ? JSON.parse(txt) : {}; } catch (eJ) { throw new Error("飞书返回非 JSON: " + txt.slice(0, 120)); }
    if (j && j.code !== undefined && Number(j.code) !== 0) throw new Error("飞书接口 " + j.code + ": " + String(j.msg || "").slice(0, 160));
    return j;
}
async function fsToken(a) {
    var now = Date.now();
    if (a.fsToken && a.fsTokenExp && now < a.fsTokenExp - 60000) return a.fsToken;
    var j = await fsHttp("POST", "/open-apis/auth/v3/tenant_access_token/internal", "", { app_id: a.appId, app_secret: a.appSecret });
    var t = String(j.tenant_access_token || ""), sec = Number(j.expire || 0);
    if (!t || !(sec > 0)) throw new Error("飞书没给 tenant_access_token");
    a.fsToken = t;
    a.fsTokenExp = now + Math.max(0, sec - 60) * 1000;
    return t;
}
async function fsEndpoint(a) {
    var j = await fsHttp("POST", "/callback/ws/endpoint", "", { AppID: a.appId, AppSecret: a.appSecret });
    var d = (j && j.data) || {};
    var url = String(d.URL || "");
    if (!/^wss:\/\/[a-z\d.\-]+(?::\d+)?\//i.test(url)) throw new Error("飞书没给安全的长连接地址");
    var m = /[?&]service_id=(\d+)/.exec(url);
    var pi = Number(((d.ClientConfig || {}).PingInterval) || 0);
    var interval = (pi > 0) ? (Math.min(120, Math.max(5, pi)) * 1000) : 30000;
    return { url: url, service: m ? Number(m[1]) : 0, interval: interval };
}
// 机器人自己的 open_id：群里判断「有没有 @ 我」要用它
async function fsBotId(a) {
    if (a.botOpenId) return a.botOpenId;
    var tk = await fsToken(a);
    var j = await fsHttp("GET", "/open-apis/bot/v3/info", tk, null);
    var id = String(((j && j.bot) || {}).open_id || "");
    if (!id) throw new Error("飞书没返回机器人身份");
    a.botOpenId = id;
    return id;
}


// ---------- 连接 ----------
var __fsLive = [];
var __fsCur = {};
var __fsRid = 0;

async function fsSend(a, frame) {
    if (!a.ws) throw new Error("no fs ws");
    var b64 = __fsWriteFrame(frame);
    if (a.bin) await Tools.Net.webSocket({ op: "send_binary", handle: a.ws, base64: b64 });
    else await Tools.Net.webSocket({ op: "send", handle: a.ws, text: b64 });
}
async function fsStop(a) { return __wsStop(a, __fsLive, __fsCur); }
async function startFeishu(acc, gen) {
    var cfg = (acc && acc.cfg) || {};
    var aj = await readJsonSafe(ap(cfg.name, "account.json"), {});
    var a = {
        rid: ++__fsRid, name: cfg.name, cfg: cfg,
        chatId: cfg.chatId || aj.chatId || "",
        appId: String(cfg.appId || aj.appId || ""),
        appSecret: String(cfg.appSecret || aj.appSecret || ""),
        running: true, ws: null, bin: true, opened: false,
        service: 0, interval: 30000, nextPing: 0, last: 0,
        fsToken: "", fsTokenExp: 0, botOpenId: "", frag: null, fragAt: null, errN: 0
    };
    acc.runtime = a;
    // 同账号只留一条连接：旧连接不关掉的话，平台会把同一条事件推给两条，各自按自己的配置快照干活。
    try {
        var _old = __fsCur[cfg.name];
        if (_old && _old !== a) {
            try { await fsStop(_old); } catch (eO) { }
            await rlog("FS_KILL_OLD " + cfg.name + " #" + (_old.rid || "?"));
        }
    } catch (eO2) { }
    __fsCur[cfg.name] = a;
    try {
        for (var _ri = 0; _ri < state.accounts.length; _ri++) {
            var _ra = state.accounts[_ri];
            if (_ra && _ra !== acc && _ra.cfg && _ra.cfg.name === cfg.name) _ra.runtime = a;
        }
    } catch (eRs) { }
    __fsLive.push(a);
    if (__fsLive.length > 16) {
        var _keep = [];
        for (var _qi = 0; _qi < __fsLive.length; _qi++) if (__fsLive[_qi] && __fsLive[_qi].ws) _keep.push(__fsLive[_qi]);
        __fsLive = _keep;
    }
    if (!a.appId || !a.appSecret) { a.running = false; await rlog("FS_SKIP_NO_CRED " + cfg.name); return; }
    try {
        var ep = await fsEndpoint(a);
        a.service = ep.service;
        a.interval = ep.interval;
        var r = null;
        // 飞书帧是二进制。宿主支持二进制长连接就用 open_binary，否则退回文本帧（内容仍是 base64）。
        try {
            r = await Tools.Net.webSocket({ op: "open_binary", url: ep.url, connect_timeout_seconds: 20 });
        } catch (eB) {
            await rlog("FS_BIN_OPEN_ERR " + cfg.name + " " + errText(eB));
            r = null;
        }
        if (r && r.op !== "open" && r.op !== "open_binary") {
            await rlog("FS_BIN_OPEN_BAD " + cfg.name + " op=" + String(r.op || "?"));
            r = null;
        }
        if (r) a.bin = true;
        else {
            r = await Promise.race([
                Tools.Net.webSocket({ op: "open", url: ep.url, connect_timeout_seconds: 20 }),
                new Promise(function (res, rej) { setTimeout(function () { rej(new Error("FS_WS_OPEN_TIMEOUT")); }, 18000); })
            ]);
            if (!r || r.op !== "open") throw new Error("飞书长连接打不开: " + JSON.stringify(r || {}).slice(0, 120));
            a.bin = false;
            await rlog("FS_WS_TEXT_MODE " + cfg.name);
        }
        a.ws = r.handle;
        a.opened = false;
        a.last = Date.now();
        a.nextPing = Date.now() + a.interval;
        if (__fsCur[cfg.name] !== a) { try { await fsStop(a); } catch (eQ) { } return; }
        await rlog("FS_START " + cfg.name + " #" + a.rid + " svc=" + a.service + " ping=" + Math.round(a.interval / 1000) + "s bin=" + (a.bin ? 1 : 0));
        await markRun(cfg.name, true);
        void fsTick(a, gen);
    } catch (e) {
        a.running = false;
        try { if (a.name && __fsCur[a.name] === a) delete __fsCur[a.name]; } catch (eF) { }
        await rlog("FS_START_ERR " + cfg.name + " #" + (a.rid || "?") + " " + errText(e));
        if (state.running && gen === state.gen) {
            state.fsRetry = (state.fsRetry || 0) + 1;
            if (state.fsRetry <= 3) {
                await sleep(8000);
                if (state.running && gen === state.gen && !__fsCur[cfg.name]) {
                    var _cfT = liveCfg(cfg.name) || cfg;
                    try { await startFeishu({ cfg: _cfT }, gen); } catch (eF2) { }
                }
            }
        }
    }
}
async function fsTick(a, gen) {
    if (__fsCur[a.name] !== a) return;
    if (!(state.running && a.running && gen === state.gen && a.ws)) return;
    try {
        var r = await Tools.Net.webSocket({ op: "read", handle: a.ws });
        var evs = (r && r.events) || [];
        var _fatal = null;
        for (var i = 0; i < evs.length; i++) {
            var ev = evs[i];
            if (ev.type === "opened") { a.opened = true; a.last = Date.now(); await markRun(a.name, true); }
            else if (ev.type === "binary") {
                a.last = Date.now();
                try { await fsFrame(a, gen, String(ev.base64 || "")); }
                catch (eF) {
                    var _fm = errText(eF);
                    if (_fm.indexOf("FS_FRAME_FATAL") === 0) { _fatal = eF; continue; }
                    await rlog("FS_FRAME_ERR " + a.name + " #" + (a.rid || "?") + " " + _fm);
                }
            }
            else if (ev.type === "message") {
                // 文本模式：平台把帧当作文本推过来，内容还是 base64。
                a.last = Date.now();
                try { await fsFrame(a, gen, String(ev.text || "")); }
                catch (eF2) { await rlog("FS_FRAME_ERR " + a.name + " #" + (a.rid || "?") + " " + errText(eF2)); }
            }
            else if (ev.type === "closed") throw new Error("飞书长连接已断开");
            else if (ev.type === "error") throw new Error(ev.message || "fs ws error");
        }
        if (_fatal) throw _fatal;
        var now = Date.now();
        if (a.opened && now - a.last > (2 * a.interval + 5000)) throw new Error("飞书心跳超时");
        if (!a.opened && now - a.last > 15000) throw new Error("飞书长连接未就绪");
        if (a.opened && now >= a.nextPing) {
            await fsSend(a, { service: a.service, seq: 0, log: 0, method: 0, headers: { type: "ping" }, payload: [] });
            a.nextPing = now + a.interval;
        }
    } catch (e) {
        await rlog("FS_TICK_ERR " + a.name + " #" + (a.rid || "?") + " " + errText(e));
        var _mine = (__fsCur[a.name] === a);
        await fsStop(a);
        if (_mine && state.running && gen === state.gen) {
            await sleep(5000);
            if (state.running && gen === state.gen && !__fsCur[a.name]) {
                await rlog("FS_RECONNECT " + a.name);
                var _cfR = liveCfg(a.name) || a.cfg;
                try { await startFeishu({ cfg: _cfR }, gen); } catch (eRc) { await rlog("FS_RECONNECT_ERR " + a.name + " " + errText(eRc)); }
            }
        }
        return;
    }
    setTimeout(function () { void fsTick(a, gen); }, 200);
}
async function fsFrame(a, gen, base64) {
    if (!base64) return;
    var f = __fsReadFrame(base64);
    // pong 会带服务端想要的 PingInterval，按它调心跳节奏
    if (f.method === 0 && f.headers.type === "pong") {
        if (f.payload && f.payload.length) {
            try {
                var d = JSON.parse(__fsUtf8Dec(f.payload));
                var pi = Number((d && d.PingInterval) || 0);
                if (pi > 0) a.interval = Math.min(120, Math.max(5, pi)) * 1000;
            } catch (eP) { }
        }
        return;
    }
    if (f.method !== 1 || f.headers.type !== "event") return;
    var pay = __fsJoin(a, f);
    if (!pay || !pay.length) return;
    var begin = Date.now(), code = 200;
    try {
        var body = JSON.parse(__fsUtf8Dec(pay));
        await fsEvent(a, gen, body);
    } catch (e) {
        code = 500;
        await rlog("FS_EVT_ERR " + a.name + " " + errText(e));
    }
    // 这个 ACK 必须回：不回飞书会一直重推同一条事件。
    var hd = {};
    for (var k in f.headers) if (Object.prototype.hasOwnProperty.call(f.headers, k)) hd[k] = f.headers[k];
    hd.biz_rt = String(Date.now() - begin);
    try {
        await fsSend(a, {
            service: f.service, seq: f.seq, log: f.log, method: f.method, headers: hd,
            payload: __fsUtf8Enc(JSON.stringify({ code: code })), extra: f.extra
        });
    } catch (eA) { await rlog("FS_ACK_ERR " + a.name + " " + errText(eA)); }
}

// ---------- 入站 ----------
function fsLines(content, type, res) {
    var out = [];
    if (!content || typeof content !== "object") return out;
    if (typeof content.text === "string") out.push(content.text);
    if (type === "post") {
        var post = Array.isArray(content.content) ? content : null;
        if (!post) {
            for (var k in content) {
                if (Object.prototype.hasOwnProperty.call(content, k) && content[k] && typeof content[k] === "object" && Array.isArray(content[k].content)) { post = content[k]; break; }
            }
        }
        if (post) {
            if (typeof post.title === "string" && post.title) out.push(post.title);
            var rows = Array.isArray(post.content) ? post.content.slice(0, 100) : [];
            for (var i = 0; i < rows.length; i++) {
                var row = rows[i];
                if (!Array.isArray(row)) continue;
                var line = "";
                for (var j = 0; j < row.length; j++) {
                    var el = row[j];
                    if (!el || typeof el !== "object") continue;
                    if (typeof el.text === "string") line += el.text;
                    if (el.tag === "img" && el.image_key && res.length < 10) res.push({ key: String(el.image_key), kind: "image", name: "image.jpg" });
                    if (el.tag === "media" && el.file_key && res.length < 10) res.push({ key: String(el.file_key), kind: "video", name: String(el.file_name || "video.mp4") });
                }
                if (line) out.push(line);
            }
        }
    }
    return out;
}
async function fsEvent(a, gen, body) {
    var hd = (body && body.header) || {};
    if (String(hd.event_type || "") !== "im.message.receive_v1") return;
    if (hd.app_id && String(hd.app_id) !== a.appId) return;
    var ev = (body && body.event) || {};
    var sender = ev.sender || {};
    if (String(sender.sender_type || "") !== "user") return;
    var msg = ev.message || {};
    var chatType = String(msg.chat_type || "");
    var scene = (chatType === "p2p") ? "c2c" : ((chatType === "group") ? "group" : "");
    if (!scene) return;
    var id = String(msg.message_id || "");
    if (!id) return;
    var from = String(((sender.sender_id || {}).open_id) || "");
    if (!from) return;
    var chatId0 = String(msg.chat_id || "");
    var type = String(msg.message_type || "");
    var content = {};
    try { content = JSON.parse(String(msg.content || "{}")); } catch (eC) { content = {}; }
    // 同一套白名单/闸门开关，读写法和 QQ 完全一致：飞书这边 ID 换成 open_id。
    var lc = liveCfg(a.name) || a.cfg || {};
    var res = [];
    function put(key, kind, name, fallback) {
        if (typeof key !== "string" || !key) return;
        if (res.length >= 10) return;
        for (var i = 0; i < res.length; i++) if (res[i].key === key) return;
        res.push({ key: key, kind: kind, name: (typeof name === "string" && name) ? name : fallback });
    }
    if (type === "image") put(content.image_key, "image", null, "image.jpg");
    if (type === "audio") put(content.file_key, "audio", null, "voice.opus");
    if (type === "media") put(content.file_key, "video", content.file_name, "video.mp4");
    if (type === "file") put(content.file_key, "file", content.file_name, "attachment");
    if (type === "sticker") put(content.file_key, "file", null, "sticker");
    var lines = fsLines(content, type, res);
    var text = lines.join(String.fromCharCode(10)).trim();
    if (lc.qqAllowOn === true) {
        var al = Array.isArray(lc.qqAllow) ? lc.qqAllow : [];
        if (!al.length) { await rlog("FS_DENY_EMPTY " + a.name + " from=" + from + " 名单为空，丢弃"); return; }
        var okA = false;
        for (var wi = 0; wi < al.length; wi++) {
            var it = String(al[wi] || "").trim();
            if (!it || it.indexOf("role:") === 0) continue;   // 飞书事件不带群角色，role 条目不参与
            var wid = (it.indexOf("id:") === 0) ? it.slice(3) : it;
            if (wid === from) { okA = true; break; }
        }
        if (!okA) { await rlog("FS_DENY " + a.name + " from=" + from + " len=" + text.length); return; }
    }
    if (scene === "group") {
        var atOnly = (lc.qqAtOnly === undefined) ? true : !!lc.qqAtOnly;
        var atMe = false;
        try {
            var bid = await fsBotId(a);
            var ms = Array.isArray(msg.mentions) ? msg.mentions : [];
            for (var mi = 0; mi < ms.length; mi++) {
                var mo = ms[mi] || {};
                var mid = String(((mo.id || {}).open_id) || "");
                if (mid && mid === bid) { atMe = true; break; }
            }
        } catch (eB) { await rlog("FS_BOT_ID_ERR " + a.name + " " + errText(eB)); }
        // 平台只推 @ 的消息时（群聊权限只给了 group_at_msg），来的一定是 @。
        if (String(hd.event_type || "") === "im.message.receive_v1" && type === "text" && text.indexOf("@_all") >= 0) atMe = atMe || false;
        if (atOnly && !atMe) {
            await rlog("FS_GROUP_SKIP " + a.name + " 未@ from=" + from + " len=" + text.length);
            return;
        }
        await rlog((atMe ? "FS_GROUP_AT " : "FS_GROUP_ALL ") + a.name + " from=" + from + " chat=" + chatId0.slice(-6));
    }
    var key = a.name + "|" + id;
    if (__seenHas(key)) return;
    __inflightClean();
    if (!__inflightTake(key)) { await rlog("FS_DUP_INFLIGHT " + a.name + " " + id); return; }
    if (!text && !res.length) return;
    // @_user_1 这类占位符去掉，不然会原样出现在正文里
    var mks = Array.isArray(msg.mentions) ? msg.mentions : [];
    for (var mk = 0; mk < mks.length; mk++) {
        var mkey = String((mks[mk] || {}).key || "");
        if (mkey && text.indexOf(mkey) >= 0) text = text.split(mkey).join("");
    }
    text = text.trim();
    state.received++;
    var atts = [], srcs = [], miss = [];
    for (var ri = 0; ri < res.length; ri++) {
        var r0 = res[ri];
        try {
            var got = await fsMedia(a, id, r0);
            if (got) {
                var ao = await __mkAttach(got.path, got.name, got.mime, chatId0);
                if (ao) { atts.push(ao); srcs.push(got.path); }
                else miss.push(r0.name);
            } else miss.push(r0.name);
        } catch (eM) { await rlog("FS_MEDIA_ERR " + a.name + " " + r0.name + " " + errText(eM)); miss.push(r0.name); }
    }
    if (miss.length) text = text ? (text + String.fromCharCode(10) + "[" + miss.length + " 个附件不可用]") : ("[" + miss.length + " 个附件不可用]");
    if (!text && !atts.length) text = "[飞书 " + type + " 消息]";
    await rlog("FS_RECV " + a.name + " " + id + " from=" + from + " scene=" + scene + " type=" + type + " atts=" + res.length + " len=" + text.length);
    try { pushEvent(a.name, id, from, text); } catch (e0) { }
    var chatFor = await __fsChatEnsure(a.name, scene, scene === "c2c" ? from : chatId0, scene === "c2c" ? from.slice(0, 8) : chatId0.slice(-6));
    if (!chatFor) { await rlog("FS_NO_CHAT " + a.name + " scene=" + scene); return; }
    if (atts.length) text = __stripAttLines(text, srcs);
    var pkey = a.name + "|" + from;
    if (__attPend[pkey] || (atts.length && !String(text || "").trim())) {
        var held = await __attHold(pkey, text, atts, __attWaitOf(a));
        if (!held) { __markSeen(key); return; }
        text = held.text; atts = held.atts;
    }
    // 记住最近一次对端：飞书没有「msg_id 5 分钟过期」的限制，重启后仍能原样 reply。
    try { await __peerSave(a.name, { scene: scene, from: from, group: "", chat: chatId0, msgId: id, at: Date.now(), text: String(text || "").slice(0, 4000), atts: srcs.slice(0, 4) }); } catch (ePS) { }
    var acc = "";
    try { acc = await process(a.name, "feishu", from, id, text, chatFor, atts, scene); }
    catch (eP) { await rlog("FS_PROC_ERR " + a.name + " " + errText(eP)); return; }
    if (!acc) {
        // 进程中途被打断的情况：从对话里把已经生成的正文取回来，取不到就落 seen 丢弃。
        acc = await __recoverReply(chatFor, 3);
        if (acc) await rlog("FS_RECOVER " + a.name + " " + id + " len=" + acc.length);
        else {
            __markSeen(key);
            await rlog("FS_DROP " + a.name + " " + id);
            return;
        }
    }
    if (acc === "__EMPTY__") { __markSeen(key); return; }
    __markSeen(key);
    state.replied++;
    try {
        var ftxt = __cleanText(acc);
        if (!ftxt) { await rlog("FS_REPLY_EMPTY " + a.name); return; }
        await __deliverOnce(a.name, "feishu", a, { scene: scene, from: from, chat: chatId0, msgId: id }, ftxt);
        await rlog("FS_REPLY " + a.name + " " + id + " len=" + ftxt.length);
    } catch (eD) { await rlog("FS_REPLY_ERR " + a.name + " " + errText(eD)); }
}
// 附件存进插件配置目录（宿主只认沙盒内路径），再由 __mkAttach 复制出去给模型看
async function fsMedia(a, messageId, r) {
    var tk = await fsToken(a);
    var kind = (r.kind === "image") ? "image" : "file";
    var url = FS_ROOT + "/open-apis/im/v1/messages/" + encodeURIComponent(messageId) + "/resources/" + encodeURIComponent(r.key) + "?type=" + kind;
    var resp = await Tools.Net.http({
        url: url, method: "GET", headers: { "Authorization": "Bearer " + tk },
        responseType: "arraybuffer", follow_redirects: false, connect_timeout: 15, read_timeout: 45
    });
    var code = Number((resp && resp.statusCode) || 0);
    var b64 = String((resp && resp.contentBase64) || "");
    if (code !== 200 || !b64) throw new Error("飞书下载 HTTP " + code);
    var limit = (r.kind === "image") ? FS_IMG_MAX : FS_UP_MAX;
    if (Math.floor(b64.length * 3 / 4) > limit + 2) throw new Error("飞书附件超过上限");
    var dir = ToolPkg.getConfigDir() + "/incoming/feishu";
    var mk = await Tools.Files.mkdir(dir, true);
    var name = String(r.name || "file");
    var ext = "";
    var dot = name.lastIndexOf(".");
    if (dot > 0) ext = name.slice(dot + 1).toLowerCase();
    // [cleanup] 这里原来写 `__fsB64A.length`（恒为 64，明显是想拿个唯一后缀），
    // 结果每个文件名里都白挂一个 "64"。唯一性由 __attSeq 保证，去掉它。
    var path = dir + "/" + messageId + "_" + (++__attSeq) + (ext ? ("." + ext) : "");
    var wr = await Tools.Files.writeBinary(path, b64);
    if (!wr || wr.successful === false) throw new Error("写附件失败");
    return { path: path, name: name, mime: __mimeOf(path, r.kind) };
}

// ---------- 出站 ----------
function fsUuid() {
    try { return CryptoJS.binary.randomHex(16); } catch (e) { }
    var s = "";
    for (var i = 0; i < 32; i++) s += "0123456789abcdef".charAt(Math.floor(Math.random() * 16));
    return s;
}
async function fsReplyMsg(a, messageId, msgType, content, thread) {
    var tk = await fsToken(a);
    var body = { msg_type: msgType, content: content, uuid: fsUuid() };
    if (thread) body.reply_in_thread = true;
    return await fsHttp("POST", "/open-apis/im/v1/messages/" + encodeURIComponent(messageId) + "/reply", tk, body, 30);
}
async function fsSendChat(a, chatId, msgType, content) {
    var tk = await fsToken(a);
    var body = { receive_id: String(chatId || ""), msg_type: msgType, content: content, uuid: fsUuid() };
    return await fsHttp("POST", "/open-apis/im/v1/messages?receive_id_type=chat_id", tk, body, 30);
}
async function fsReplyText(a, messageId, chatId, text, scene) {
    var t = String(text || "");
    if (!t) return false;
    var chars = null;
    try { chars = (typeof Array.from === "function") ? Array.from(t) : null; } catch (eA) { chars = null; }
    if (!chars) chars = t.split("");
    for (var i = 0; i < chars.length; i += FS_TEXT_LIMIT) {
        var part = chars.slice(i, i + FS_TEXT_LIMIT).join("");
        var content = JSON.stringify({ text: part });
        if (messageId) await fsReplyMsg(a, messageId, "text", content, scene === "group");
        else await fsSendChat(a, chatId, "text", content);
        if (i + FS_TEXT_LIMIT < chars.length) await sleep(200);
    }
    return true;
}
// 上传用的路径必须在沙盒内：外部存储先复制一份进来，复制失败就退回原始映射路径
async function __fsSandboxPath(real) {
    var s = String(real || "");
    if (!s) return "";
    // [fix] 判据必须是「已经在插件配置目录里」，不能是「不含 /storage/emulated/0」。
    // 原来传 /sdcard/... 或 /mnt/android/sdcard/... 会原样交出去，而宿主的
    // uploadFile 只认沙盒内路径 —— 飞书发文件就会直接失败，日志只有一句 FS_UP_ERR。
    var _cfgDir0 = "";
    try { _cfgDir0 = String(ToolPkg.getConfigDir() || ""); } catch (eC0) { _cfgDir0 = ""; }
    if (_cfgDir0 && s.indexOf(_cfgDir0) === 0) return s;
    var vp = __vp(s);
    try {
        var dir = ToolPkg.getConfigDir() + "/outgoing";
        await Tools.Files.mkdir(dir, true);
        var fn = s.split("/").pop() || "file";
        var dst = dir + "/" + Date.now() + "_" + (++__attSeq) + "_" + fn.replace(/[^A-Za-z0-9._-]/g, "_");
        var _cpRes = await Tools.Files.copy(vp, dst);
        if (_cpRes && _cpRes.successful === false) throw new Error("copy failed");
        var _csz2 = await __fileSize(dst);
        // copy 没报错就当成功。尺寸取不到（info 形状又变了）也不能因此退回原始路径，
        // 那条路宿主要么解析失败、要么卡几分钟。
        if (_csz2 > 0) return dst;
        await rlog("FS_SANDBOX_SIZE_UNKNOWN " + fn);
        return dst;
    } catch (eC) { await rlog("FS_SANDBOX_ERR " + errText(eC)); }
    return vp;
}
function fsFileType(ext) {
    var e = String(ext || "").toLowerCase();
    if (e === "opus" || e === "ogg") return "opus";
    if (e === "mp4") return "mp4";
    if (e === "pdf") return "pdf";
    if (e === "doc" || e === "docx") return "doc";
    if (e === "xls" || e === "xlsx" || e === "csv") return "xls";
    if (e === "ppt" || e === "pptx") return "ppt";
    return "stream";
}
async function __fsSendFile(a, path, messageId, chatId, scene) {
    try {
        var real = String(path || "").trim();
        if (!real) return false;
        var vpInfo = __vp(real);
        var sz = await __fileSize(vpInfo);
        if (!sz) { var rdF = await __fileB64(vpInfo); sz = rdF.ok ? rdF.size : 0; }
        if (!sz) { await rlog("FS_FILE_MISS " + a.name + " " + real); return false; }
        var name = real.split("/").pop() || "file";
        var ext = "";
        var dot = name.lastIndexOf(".");
        if (dot > 0) ext = name.slice(dot + 1).toLowerCase();
        var isImg = ["jpg", "jpeg", "png", "gif", "webp", "bmp"].indexOf(ext) >= 0;
        var limit = isImg ? FS_IMG_MAX : FS_UP_MAX;
        if (sz > limit) { await rlog("FS_FILE_TOOBIG " + a.name + " " + name + " " + sz); return false; }
        var up = await __fsSandboxPath(real);
        var tk = await fsToken(a);
        var url = FS_ROOT + (isImg ? "/open-apis/im/v1/images" : "/open-apis/im/v1/files");
        var form = isImg ? { image_type: "message" } : { file_type: fsFileType(ext), file_name: name };
        var resp = null;
        try {
            resp = await Tools.Net.uploadFile({
                url: url, headers: { "Authorization": "Bearer " + tk }, form_data: form,
                files: [{ field_name: isImg ? "image" : "file", file_path: up, file_name: name }]
            });
        } catch (eU) { await rlog("FS_UP_ERR " + a.name + " " + name + " " + errText(eU)); return false; }
        var code = Number((resp && resp.statusCode) || 0);
        var txt = String((resp && resp.content) || "");
        if (!(code >= 200 && code < 300)) { await rlog("FS_UP_HTTP " + a.name + " " + code + " " + txt.slice(0, 120)); return false; }
        var j = null;
        try { j = JSON.parse(txt); } catch (eJ) { j = null; }
        if (!j) { await rlog("FS_UP_NOJSON " + a.name + " " + txt.slice(0, 120)); return false; }
        if (j.code !== undefined && Number(j.code) !== 0) { await rlog("FS_UP_CODE " + a.name + " " + j.code + " " + String(j.msg || "").slice(0, 120)); return false; }
        var d = j.data || {};
        var k = isImg ? String(d.image_key || "") : String(d.file_key || "");
        if (!k) { await rlog("FS_UP_NOKEY " + a.name + " " + txt.slice(0, 140)); return false; }
        var msgType = "file", content = null;
        if (isImg) { msgType = "image"; content = JSON.stringify({ image_key: k }); }
        else if (fsFileType(ext) === "mp4") { msgType = "media"; content = JSON.stringify({ file_key: k }); }
        else if (fsFileType(ext) === "opus") { msgType = "audio"; content = JSON.stringify({ file_key: k }); }
        else { msgType = "file"; content = JSON.stringify({ file_key: k }); }
        if (messageId) await fsReplyMsg(a, messageId, msgType, content, scene === "group");
        else await fsSendChat(a, chatId, msgType, content);
        await rlog("FS_FILE_SENT " + a.name + " " + name + " " + sz + " as=" + msgType);
        return true;
    } catch (e) {
        await rlog("FS_FILE_EX " + a.name + " " + errText(e));
        return false;
    }
}

// ---------- 会话绑定 ----------
var __fsChats = {};
async function __fsChatLoad(name) {
    if (__fsChats[name]) return __fsChats[name];
    var m = await readJsonSafe(ap(name, "fs_chats.json"), {});
    if (!m || typeof m !== "object" || Array.isArray(m)) m = {};
    __fsChats[name] = m;
    return m;
}
async function __fsChatPersist(name) {
    try { await writeFile(ap(name, "fs_chats.json"), JSON.stringify(__fsChats[name] || {}, null, 1)); } catch (e) { }
}
// 「这个账号名下的对话绑定全部作废」的唯一入口。
// 角色卡只在新建对话那一刻注入，所以换卡必须重建对话；而对话 ID 散在两处：
//   内存 —— state.chatFix / __peerMap / __fsChats
//   磁盘 —— binding.json / c2c.json / group.json / fs_chats.json
// 只清磁盘不清内存，或者只清主对话不清会话表，旧对话都会被捡回来，
// 表现就是「角色卡换了却没生效」—— 微信/飞书那边尤其像「不支持」。
async function __clearChatMaps(name) {
    if (!name) return;
    try { if (state.chatFix) delete state.chatFix[name]; } catch (e0) { }
    try { delete __fsChats[name]; } catch (e1) { }
    try { await writeJson(ap(name, "fs_chats.json"), {}); } catch (e2) { }
    for (var which in __PEER) {
        if (!Object.prototype.hasOwnProperty.call(__PEER, which)) continue;
        var ck = which + "|" + name;
        // 两张表必须一起删：只删 __peerMap 而留着 __peerLoaded，
        // 下次读到的是空对象、而且不会再读盘，新对话反而写不回去。
        try { delete __peerMap[ck]; delete __peerLoaded[ck]; } catch (e3) { }
        try { await writeJson(ap(name, __PEER[which].file), {}); } catch (e4) { }
    }
}
async function __fsChatEnsure(name, scene, key, label) {
    var k0 = String(key || "");
    if (!k0) return "";
    var m = await __fsChatLoad(name);
    var kk = scene + ":" + k0;
    var _hit = await __chatReuse(m, kk);
    if (_hit) return _hit;
    var cr = await __newChat(name);
    var nid = (cr && cr.chatId) || "";
    if (!nid) { await rlog("FS_NO_CHAT " + name + " " + kk); return ""; }
    var title = "飞书 " + name + " " + (scene === "group" ? "群 " : "私聊 ") + String(label || k0.slice(0, 8));
    try { await Tools.Chat.updateTitle(nid, title); } catch (eT) { }
    m[kk] = { chatId: nid, title: title, at: Date.now() };
    await __fsChatPersist(name);
    await rlog("FS_CHAT_NEW " + name + " " + kk + " -> " + nid.slice(0, 8));
    return nid;
}
// 对话被删（用户手动删了对话）：按来源重建「那一个」对话。
// 不能一律 rebindChat —— QQ 群 / 飞书群 / 飞书私聊各有自己的会话表，
// 走 rebindChat 会把账号主对话（微信/公开接口在用）换掉，原会话表还指着死对话，
// 结果是群消息串进主对话、下一次消息又新建一个孤儿对话。
async function __rebuildChat(name, channel, chatId, from, scene) {
    var cid = String(chatId || "");
    if (cid) {
        state.chatCheck = state.chatCheck || {};
        state.chatCheck[cid] = { at: Date.now(), ok: false };
    }
    if (channel === "qq") {
        if (scene === "c2c" && from) return (await __c2cEnsure(name, from, "")) || "";
        var cm = await __c2cLoad(name);
        for (var c in cm) {
            if (!Object.prototype.hasOwnProperty.call(cm, c)) continue;
            if (!cm[c] || String(cm[c].chatId || "") !== cid) continue;
            delete cm[c];
            await __c2cPersist(name);
            await rlog("CHAT_GONE_REBUILD " + name + " c2c=" + c);
            return (await __c2cEnsure(name, c, "")) || "";
        }
        var gm = await __qgLoad(name);
        for (var g in gm) {
            if (!Object.prototype.hasOwnProperty.call(gm, g)) continue;
            if (!gm[g] || String(gm[g].chatId || "") !== cid) continue;
            delete gm[g];
            await __qgPersist(name);
            await rlog("CHAT_GONE_REBUILD " + name + " qg=" + g);
            return (await __qgEnsure(name, g)) || "";
        }
    }
    if (channel === "feishu") {
        if (scene === "c2c" && from) return (await __fsChatEnsure(name, "c2c", from, from.slice(0, 8))) || "";
        var fm = await __fsChatLoad(name);
        for (var fk in fm) {
            if (!Object.prototype.hasOwnProperty.call(fm, fk)) continue;
            if (!fm[fk] || String(fm[fk].chatId || "") !== cid) continue;
            var fk0 = String(fk);
            var cut = fk0.indexOf(":");
            var fsc = cut >= 0 ? fk0.slice(0, cut) : "group";
            var fky = cut >= 0 ? fk0.slice(cut + 1) : fk0;
            delete fm[fk];
            await __fsChatPersist(name);
            await rlog("CHAT_GONE_REBUILD " + name + " fs=" + fk0);
            return (await __fsChatEnsure(name, fsc, fky, fky.slice(-6))) || "";
        }
    }
    return (await rebindChat(name, chLabel(channel), from)) || "";
}

async function qqFrame(a, gen, f) {
    if (!f) return;
    if (f.s !== undefined && f.s !== null) a.seq = f.s;
    var op = Number(f.op);
    if (op === 10) {
        var d = f.d || {};
        a.hb = Number(d.heartbeat_interval || 0);
        a.nextHb = Date.now() + a.hb;
        var tk = await qqTokenOf(a);
        if (a.sessionId) await qqSend(a, { op: 6, d: { token: "QQBot " + tk, session_id: a.sessionId, seq: a.seq } });
        else { await rlog("QQ_IDENTIFY " + a.name + " intents=" + (1 << 25)); await qqSend(a, { op: 2, d: { token: "QQBot " + tk, intents: (1 << 25), shard: [0, 1], properties: { os: "operit", browser: "operit", device: "operit" } } }); }
        return;
    }
    if (op === 11) { a.awaitingAck = true; return; }
    if (op === 7) { throw new Error("QQ_OP7_RECONNECT"); }
    if (op === 9) { if (f.d === false) { a.sessionId = ""; a.seq = null; } throw new Error("QQ_OP9_INVALID_SESSION"); }
    if (op === 0) {
        var t = String(f.t || "");
        await rlog("QQ_EVT " + a.name + " #" + (a.rid || "?") + " t=" + t);
        // 群全量消息把 @ 信息藏在 content / mentions 里，格式不固定，
        // 打一行原始摘要，出问题时能直接看出到底 @ 的是谁、平台给的是哪种写法。
        if (t === "GROUP_MESSAGE_CREATE") {
            try {
                var _db = f.d || {};
                var _ml = [];
                var _ma = _db.mentions || [];
                for (var _mi = 0; _mi < _ma.length; _mi++) { _ml.push(String((_ma[_mi] || {}).id || "")); }
                await rlog("QQ_GROUP_RAW content=" + String(_db.content || "").slice(0, 120)
                    + " mentions=" + (_ml.join(",") || "-")
                    + " mj=" + (JSON.stringify(_ma || []).slice(0, 200))
                    + " g=" + String(_db.group_openid || "-")
                    + " au=" + (JSON.stringify(_db.author || {}).slice(0, 150))
                    + " bot=" + (a.botId || "?") + " name=" + (a.botName || "?"));
            } catch (eGr) { }
        }
        if (t === "READY") {
            a.sessionId = String((f.d || {}).session_id || "");
            // 记住机器人自己的 openid：开了「群全量消息」权限后，群消息统一走
            // GROUP_MESSAGE_CREATE，@ 信息只在 content 的 <@!openid> 或 mentions 里，
            // 必须拿自己的 id 去比对才知道这条消息是不是在叫我。
            try {
                var _u = ((f.d || {}).user) || {};
                a.botId = String(_u.id || "");
                a.botName = String(_u.username || "");
            } catch (eU) { a.botId = a.botId || ""; }
            // [fix] 原来 state.qqRetry 只加不减：连续失败 3 次之后就永远不再重连，
            // 通道彻底静默死亡（只有重载插件才恢复）。真正连上就清零。
            state.qqRetry = 0;
            await rlog("QQ_READY " + a.name + " bot=" + (a.botId || "?"));
            return;
        }
        if (t === "RESUMED") return;
        if (t === "C2C_MESSAGE_CREATE" || t === "GROUP_AT_MESSAGE_CREATE" || t === "GROUP_MESSAGE_CREATE") {
            // 两种群事件都要接：
            //   GROUP_AT_MESSAGE_CREATE  —— 没开「群全量消息」权限时，只有 @ 机器人才推；
            //   GROUP_MESSAGE_CREATE     —— 开了全量权限后，群里的消息（含 @）统一走这个，
            //                               这时平台不再推 AT 事件，漏接就等于 @ 也没反应。
            // 全量事件里 @ 谁要靠 mentions / <@!openid> 自己判断，判断放在 qqMessage 里。
            await qqMessage(a, gen, t, f.d || {});
        }
    }
}
async function __qqMedia(a, atts, msgId) {
    try {
        var jobs = [];
        var skipped = [];
        for (var i = 0; i < atts.length; i++) {
            var at = atts[i] || {};
            var u = at.url || "";
            var ct = String(at.content_type || "");
            var _fn = String(at.filename || "");
            if (!u && ct === "file") {
                // QQ 官方 Bot API 对 file 类型附件只下发 content_type/filename/size，url 恒为空串。
                // 官方没有任何「获取用户发来文件」的接口：
                //   /v2/users/{openid}/files 是发送方向（机器人上传文件给对方），
                //   其响应 raw_url 仅在上传合并 + file_type 为图片/视频/语音时返回，
                //   且明确「文件类型(file_type=4)不返回此字段」。
                // 因此 QQ 通道下压缩包等普通文件无法下载，记录文件名与大小用于提示用户。
                skipped.push({ name: _fn || "(未知文件)", size: Number(at.size || 0) });
                await rlog("QQ_FILE_UNSUPPORTED " + a.name + " " + _fn + " size=" + String(at.size || "?"));
                continue;
            }
            if (!u) continue;
            var kind = "file";
            if (ct.indexOf("image/") === 0) kind = "img";
            else if (ct.indexOf("video/") === 0) kind = "video";
            else if (ct.indexOf("audio/") === 0) kind = "voice";
            if (_fn && _fn.indexOf(".") < 0) {
                // QQ 的 filename 往往只是一个哈希串，没有扩展名；按类型补一个，
                // 否则 mimeType/文件名会判断错。
                var _ex = (kind === "img") ? ".jpg" : ((kind === "video") ? ".mp4" : ((kind === "voice") ? ".amr" : ""));
                if (_ex) _fn = _fn + _ex;
            }
            jobs.push({ url: u, kind: kind, ct: ct, name: _fn });
        }
        if (!jobs.length) return { outs: [], skipped: skipped };
        var tag = String(msgId).replace(/[^a-zA-Z0-9]/g, "").slice(-20) + "_" + Date.now();
        var outs = [];
        for (var k = 0; k < jobs.length; k++) {
            var job = jobs[k];
            var jobTag = tag + "_" + k;
            var outPath = MEDIA_PY + job.kind + "_qq_" + jobTag;
            // 宿主下载不会像 python 那边嗅探文件头补扩展名，这里先按原名补；
            // 原名没后缀就按类型给默认值，别让下游的 mime 判断落空。
            var _nmS = String(job.name || "");
            var _dtS = _nmS.lastIndexOf(".");
            if (_dtS > 0 && _dtS > _nmS.length - 6) outPath += _nmS.slice(_dtS);
            else outPath += (job.kind === "img") ? ".jpg" : ((job.kind === "video") ? ".mp4" : ((job.kind === "voice") ? ".amr" : ".bin"));
            var payload = { url: job.url, key: "", out: outPath, kind: job.kind, name: job.name, ct: job.ct };
            try { await Tools.Files.mkdir(MEDIA_DIR); } catch (e0) { }
            // 主路径：宿主原生下载（官方 QQ 插件就是用 Tools.Files.download 取附件）。
            // 走宿主网络栈而不是自己 urlopen：DNS 抖一次不会直接判死，也不会白等 60 秒。
            var got = "";
            try {
                if (Tools.Files && typeof Tools.Files.download === "function") {
                    var _dr = await Tools.Files.download(job.url, outPath);
                    if (_dr && _dr.successful) {
                        got = __vp(outPath);
                        await rlog("QQ_MEDIA_DIRECT " + a.name + " " + job.kind + " " + job.name);
                    } else {
                        await rlog("QQ_MEDIA_DIRECT_FAIL " + a.name + " " + String((_dr && _dr.details) || "?").slice(0, 80));
                    }
                }
            } catch (eDl) { await rlog("QQ_MEDIA_DIRECT_ERR " + a.name + " " + errText(eDl)); }
            if (!got) {
                await writeFile(MEDIA_DIR + "job_" + jobTag + ".json", JSON.stringify(payload));
                for (var w = 0; w < 240; w++) {
                    await sleep(250);
                    await __qqHbPump(a);
                    try {
                        var rj = await readFile(MEDIA_DIR + "done_" + jobTag + ".json");
                        if (rj) {
                            var jd = JSON.parse(rj);
                            try { await Tools.Files.deleteFile(MEDIA_DIR + "done_" + jobTag + ".json"); } catch (eD) { }
                            if (jd && jd.ok) got = __vp(jd.path || "");
                            else await rlog("QQ_MEDIA_FAIL " + a.name + " " + job.kind + " " + String(jd && jd.err));
                            break;
                        }
                    } catch (eR) { }
                }
            }
            if (got) outs.push({ kind: job.kind, path: got, name: job.name });
            else await rlog("QQ_MEDIA_NONE " + a.name + " " + job.kind + " " + jobTag);
        }
        if (outs.length) await rlog("QQ_MEDIA " + a.name + " n=" + outs.length);
        else await rlog("QQ_MEDIA_EMPTY " + a.name + " jobs=" + jobs.length);
        return { outs: outs, skipped: skipped };
    } catch (e) {
        await rlog("QQ_MEDIA_ERR " + errText(e));
        return { outs: [], skipped: [] };
    }
}
// 记住在群里说过话的人：界面里可以直接点「加入白名单」，不用去日志里翻 openid。
// 被闸门挡下的消息也要记，否则永远没机会把人加进来。
async function __qqRememberMember(a, body, gid, from, role) {
    try {
        // gid 为空 = 私聊。私聊也要记：否则陌生人在私聊里说话，界面上看不到他，加不进白名单。
        if (!from) return;
        var p = ap(a.name, "qq_members.json");
        // readFile 在文件不存在时会把「File does not exist」写进 state.ioErr，
        // 状态页会一直挂一个假错误。先探存在性，别让首次运行留下脏状态。
        var d = (await fsExists(p)) ? await loadJson(p, {}) : {};
        var au = body.author || {};
        d[gid + "|" + from] = {
            gid: gid, id: from,
            nick: String(au.member_nickname || au.user_nick || au.nick || au.nickname || au.username || ""),
            role: String(role || ""),
            bot: !!au.bot,
            at: Date.now()
        };
        var ks = Object.keys(d);
        if (ks.length > 300) {
            ks.sort(function (x, y) { return ((d[x] && d[x].at) || 0) - ((d[y] && d[y].at) || 0); });
            for (var i = 0; i < ks.length - 300; i++) delete d[ks[i]];
        }
        await writeJson(p, d);
    } catch (e) { }
}
async function __qqMembersOf(name) {
    try {
        var p2 = ap(name, "qq_members.json");
        if (!(await fsExists(p2))) return [];
        var d = await loadJson(p2, {});
        var out = [];
        for (var k in d) { var m = d[k]; if (m && m.id) out.push(m); }
        out.sort(function (x, y) { return (y.at || 0) - (x.at || 0); });
        return out.slice(0, 30);
    } catch (e) { return []; }
}
// 开了「群全量消息」权限后，群里每条消息都会推过来，是不是在叫我要自己判断。
// 注意群里 @ 用的是「机器人在该群的 member_openid」（32 位十六进制），
// 而 READY 给的 user.id 是另一套编号（纯数字），两者对不上，
// 所以对不上时查一次群成员详情，只取服务端标注的机器标识来确认，然后缓存。
async function __qqGroupBotId(a, groupOpenid, atId) {
    var key = "g:" + groupOpenid;
    try {
        a.groupBot = a.groupBot || {};
        if (a.groupBot[key]) return a.groupBot[key];
        a.groupBotFail = a.groupBotFail || {};
        if (a.groupBotFail[key] && a.groupBotFail[key] > Date.now()) return "";
        var tk = await qqTokenOf(a);
        var j = await qqHttp("GET",
            "https://api.sgroup.qq.com/v2/groups/" + encodeURIComponent(groupOpenid) + "/members/" + encodeURIComponent(atId),
            tk, null, 10);
        var m = (j && j.member) || j || {};
        // [安全] 只认服务端给的结构化机器标识，绝不拿 username / nick 比对：
        // 群名片是成员自己（或管理员）随手就能改的，改成和机器人同名再 @ 自己一下，
        // 就能让这里判成「被艾特了」—— 那等于用一段可伪造的文本当权限依据。
        var _isBot = (m.bot === true || m.bot === "true" || m.is_bot === true || m.is_bot === "true");
        await rlog("QQ_GROUP_MEMBER " + a.name + " id=" + atId + " bot=" + (_isBot ? 1 : 0));
        if (_isBot) { a.groupBot[key] = atId; return atId; }
        a.groupBotFail[key] = Date.now() + 300000;
        return "";
    } catch (e) {
        try { a.groupBotFail = a.groupBotFail || {}; a.groupBotFail[key] = Date.now() + 300000; } catch (e2) { }
        await rlog("QQ_GROUP_MEMBER_ERR " + a.name + " " + errText(e));
        return "";
    }
}
async function __qqIsAtMe(a, body) {
    var want = String((a && a.botId) || "");
    var gid = String((body && body.group_openid) || "");
    // 机器人自己发出去的消息也会走全量推送，先按作者拦掉，否则一旦回复里带了 @ 就会自己回自己
    var au = (body && body.author) || {};
    if (au.bot === true || au.bot === "true") return false;
    // [安全] 只认平台给的结构化字段 mentions[]。
    // 绝不从 content 里正则抠 <@!xxx>：那是一段普通文本，谁都能手打一行假的 @ 标签
    // 冒充「被艾特了」，等于把整条触发规则绕过去。也不拿昵称比对 —— 昵称谁都能改。
    var atIds = [];
    var botFlag = false;
    var ms = (body && body.mentions) || [];
    for (var i = 0; i < ms.length; i++) {
        var m = ms[i] || {};
        // 平台自己标的「这就是你」：唯一不会骗人的判据。
        // 实测 mentions 项形如
        // {"bot":true,"id":"3769947C…","is_you":true,"member_openid":"3769947C…",
        //  "member_nickname":"operit","scope":"single","username":"operit"}
        if (m.is_you === true || m.is_you === "true") return true;
        // 平台标的「被 @ 的是个机器人」：同样是服务端生成的结构化标记，正文里伪造不出来
        if (m.bot === true || m.bot === "true") botFlag = true;
        var mid = String(m.id || m.user_openid || m.member_openid || "");
        if (mid && atIds.indexOf(mid) < 0) atIds.push(mid);
    }
    if (!atIds.length) return false;
    // 下面只用 ID 精确比对：want 来自 READY；selfId 是从「自己发出的群消息」里学到的
    // member_openid；groupBot 是群成员接口的核对结果。三者都写不进消息正文里。
    var selfId = (a && a.groupSelf && a.groupSelf["g:" + gid]) ? String(a.groupSelf["g:" + gid]) : "";
    for (var k = 0; k < atIds.length; k++) {
        if (want && atIds[k] === want) return true;
        if (selfId && atIds[k] === selfId) return true;
        if (a && a.groupBot && a.groupBot["g:" + gid] === atIds[k]) return true;
    }
    if (botFlag) {
        await rlog("QQ_AT_BOTFLAG " + a.name + " g=" + gid + " at=" + atIds.join(","));
        return true;
    }
    // 还没认出来：拿 @ 的 id 去查群成员接口，由服务端确认这个 id 是不是机器人自己
    for (var k2 = 0; k2 < atIds.length; k2++) {
        var got = await __qqGroupBotId(a, gid, atIds[k2]);
        if (got) return true;
    }
    // 一条都对不上：按「没 @ 我」处理（宁可漏判、也不认错），留一行日志方便回头查
    await rlog("QQ_AT_UNKNOWN " + a.name + " g=" + gid + " at=" + atIds.join(",") + " want=" + (want || "?") + " self=" + (selfId || "?"));
    return false;
}
async function qqMessage(a, gen, type, body) {
    var scene = type === "C2C_MESSAGE_CREATE" ? "c2c" : "group";
    var author = body.author || {};
    var from = String(scene === "c2c" ? (author.user_openid || "") : (author.member_openid || ""));
    var groupOpenid = String(body.group_openid || "");
    var id = String(body.id || "");
    var text = String(body.content || "").trim();
    // [安全] 没有发送者 ID 的报文一律丢掉：没有 ID 就没法过白名单、也没法绑对话。
    // 不挡的话，「空 from」会跟名单里写坏的条目（比如只写了 "id:"）互相匹配，白送一个后门。
    if (!from) {
        await rlog("QQ_NO_FROM " + a.name + " type=" + type);
        return;
    }
    // 顺手记下「我自己在这个群的 member_openid」：只从平台推来的、author.bot === true 的
    // 消息里学。这是结构化字段，谁改不了；用它把 READY 的 botId 和群里的 @ id 对上。
    if (scene === "group" && groupOpenid && (author.bot === true || author.bot === "true")) {
        var _selfId = String(author.member_openid || author.id || "");
        if (_selfId) {
            a.groupSelf = a.groupSelf || {};
            if (a.groupSelf["g:" + groupOpenid] !== _selfId) {
                a.groupSelf["g:" + groupOpenid] = _selfId;
                await rlog("QQ_SELF_ID " + a.name + " g=" + groupOpenid + " id=" + _selfId);
            }
        }
    }
    // 群消息里的 @ 会被平台塞成 <@!openid> 标签，进对话前清掉，别让模型看到一串 ID。
    if (scene === "group" && text) {
        text = text.replace(/<@!?[0-9A-Za-z_-]+>/g, "").replace(/^[\s\u3000]+/, "").trim();
    }
    var _atts = body.attachments || [];
    // 先记人，放在所有过滤之前：私聊和群聊都记，被白名单挡下的也记。
    // 不记的话，对方发来消息、界面上根本看不到他，就永远没机会把他加进白名单。
    if (scene === "group" && type === "GROUP_MESSAGE_CREATE") {
        try { await writeFile(HUB + "qq_group_last.json", JSON.stringify(body, null, 1)); } catch (eGL) { }
    }
    await __qqRememberMember(a, body, groupOpenid, from, String((body.author || {}).member_role || "").toLowerCase());
    // 同一步：这个会话之前被「移除」过的话，现在把它放回列表。
    // 跟白名单一个道理 —— 先拿到 ID，再谈过不过滤；被挡下的消息同样算「他又来了」。
    try {
        if (scene === "c2c") await __unhide(a.name, "c2c:" + from);
        else if (groupOpenid) await __unhide(a.name, "group:" + groupOpenid);
    } catch (eU) { }
    // 白名单是最高优先级：开了就只认名单里的（人或角色），群聊私聊都先过这一关。
    // 条目三种写法：role:owner 群主、role:admin 管理员（含群主）、具体 openid（带不带 id: 前缀都认）
    // [fix] 原来写的是 if (_allowOn && _allow.length)：名单为空时整段被跳过，等于放行所有人。
    // 「只接收名单里的人」打开而名单没配人，语义上就是没人在名单里 —— 谁都不该放行。
    // 一律读最新配置，不读连接启动时的快照：改完开关马上生效，不用等连接重连。
    var _qcfgB = liveCfg(a.name) || (a && a.cfg) || {};
    var _allow = Array.isArray(_qcfgB.qqAllow) ? _qcfgB.qqAllow : [];
    // 白名单：开关关掉就全部放行，打开就只认名单里的（群聊私聊同一套）。
    // 没配过一律当作「关」= 谁都能用；老配置里明确写了 true 的照旧按打开处理。
    var _allowOn = (_qcfgB.qqAllowOn === true);
    if (_allowOn) {
        if (!_allow.length) {
            await rlog((scene === "c2c" ? "QQ_C2C_DENY_EMPTY " : "QQ_WHITELIST_EMPTY ")
                + a.name + " from=" + from + (scene === "c2c" ? " 私聊且名单为空，丢弃" : " 名单为空，不放行"));
            return;
        }
        var _arole = String((body.author || {}).member_role || "").toLowerCase();
        var _okA = false;
        for (var _wi = 0; _wi < _allow.length; _wi++) {
            var _item = String(_allow[_wi] || "").trim();
            if (!_item) continue;
            if (_item === "role:owner") { if (_arole === "owner") { _okA = true; break; } continue; }
            if (_item === "role:admin") { if (_arole === "owner" || _arole === "admin" || _arole === "administrator") { _okA = true; break; } continue; }
            var _wid = (_item.indexOf("id:") === 0) ? _item.slice(3) : _item;
            if (_wid === from) { _okA = true; break; }
        }
        if (!_okA) {
            await rlog((scene === "c2c" ? "QQ_C2C_DENY " : "QQ_WHITELIST_SKIP ")
                + a.name + " from=" + from + " role=" + (_arole || "?") + " len=" + String(text || "").length);
            return;
        }
    }
    // （移除后由「记 ID」那一步自动放回，这里不需要再做）
    // 群消息的第二道闸门：什么情况触发 —— qqAtOnly 只认 @ 我的，还是群里任何一条消息都算。
    // 放在白名单之后：先定「谁能触发」，再定「哪句话算」。被白名单挡下的消息
    // 不该再去查群成员接口判 @（原来顺序反了，还白跑一次网络请求）。
    if (scene === "group") {
        // QQ 的群角色只有三种：owner 群主 / admin 管理员 / member 普通成员
        var _role = String((body.author || {}).member_role || "").toLowerCase();
        // 读最新配置，不读连接启动时的快照：刚改完的开关立刻生效，不用等连接重连。
        var _qcfg = liveCfg(a.name) || (a && a.cfg) || {};
        var _atOnly = (_qcfg.qqAtOnly === undefined) ? true : !!_qcfg.qqAtOnly;
        var _atMe = await __qqIsAtMe(a, body);
        // GROUP_AT_MESSAGE_CREATE 是平台只推 @ 的那种事件，天然就是 @
        if (type === "GROUP_AT_MESSAGE_CREATE") _atMe = true;
        if (_atOnly && !_atMe) {
            await rlog("QQ_GROUP_SKIP " + a.name + " #" + (a.rid || "?") + " 未@ role=" + (_role || "?") + " from=" + from + " len=" + String(text || "").length);
            return;
        }
        await rlog((_atMe ? "QQ_GROUP_AT " : "QQ_GROUP_ALL ") + a.name + " #" + (a.rid || "?") + " atOnly=" + (_atOnly ? 1 : 0) + " role=" + (_role || "?") + " from=" + from + " g=" + groupOpenid);
    }
    var _userText = text;
    if (_atts.length) {
        try { await writeFile(HUB + "qq_last.json", JSON.stringify(body, null, 1)); } catch (eW) { }
        var _ts = [];
        for (var _ai = 0; _ai < _atts.length; _ai++) { _ts.push(String(_atts[_ai].content_type || "?")); }
        await rlog("QQ_RAW " + a.name + " atts=" + _atts.length + " types=" + _ts.join(","));
    }
    if (!id || (!text && !_atts.length)) return;
    if (_atts.length) {
        var _qres = await __qqMedia(a, _atts, id);
        var _qmds = (_qres && _qres.outs) ? _qres.outs : [];
        var _qskip = (_qres && _qres.skipped) ? _qres.skipped : [];
        var _qnotes = [];
        if (_qmds && _qmds.length) {
            var _qlines = [];
            for (var _qi = 0; _qi < _qmds.length; _qi++) {
                var _qk = _qmds[_qi].kind;
                var _ql = (_qk === "img") ? "[图片] " : ((_qk === "voice") ? "[语音] " : ((_qk === "video") ? "[视频] " : "[文件] "));
                _qlines.push(_ql + _qmds[_qi].path);
            }
            _qnotes.push(_qlines.join(String.fromCharCode(10)));
        }
        for (var _qs = 0; _qs < _qskip.length; _qs++) {
            var _sk = _qskip[_qs];
            var _kb = Math.round((_sk.size || 0) / 1024);
            var _sz = _kb >= 1024 ? (Math.round(_kb / 1024 * 10) / 10) + "MB" : (_kb + "KB");
            _qnotes.push("[文件] " + _sk.name + "（" + _sz + "）—— QQ 通道不支持接收文件，未能下载，请改用微信发送或直接发图片");
        }
        if (_qnotes.length) {
            text = text ? (text + String.fromCharCode(10) + _qnotes.join(String.fromCharCode(10))) : _qnotes.join(String.fromCharCode(10));
        } else if (_qskip.length) {
            text = text ? (text + String.fromCharCode(10) + "[附件下载失败]") : "[附件下载失败]";
        }
        if (!_qmds.length && !_qskip.length) {
            // 附件在，但既没下成也没被标记跳过：给模型一句占位说明，
            // 否则 text 为空，整条消息会被 process() 当空消息直接丢掉（ASK_EMPTY）。
            var _ph = "[附件下载失败] QQ 发来的 " + _atts.length + " 个附件没能取到，请让对方重发";
            text = text ? (text + String.fromCharCode(10) + _ph) : _ph;
        }
    }
    var key = a.name + "|" + id;
    if (__seenHas(key)) return;
    __inflightClean();
    if (!__inflightTake(key)) { await rlog("QQ_DUP_INFLIGHT " + a.name + " " + id); return; }
    state.received++;
    await rlog("QQ_RECV " + a.name + " " + id + " from=" + from + " len=" + text.length);
    __maybeCleanMedia();
    try { pushEvent(a.name, id, from, text); } catch (e0) {}
    // QQ 官方接口不给 file 类型的下载地址，这类附件必然取不到。
    // 这种情况不让模型去猜怎么回：直接把文件信息和「QQ 收不了文件」回给发送方。
    if (_qskip && _qskip.length && !(_qmds && _qmds.length) && !String(_userText || "").trim()) {
        var _fl = [];
        for (var _fi = 0; _fi < _qskip.length; _fi++) {
            var _fk = _qskip[_fi];
            var _kb2 = Math.round(Number(_fk.size || 0) / 1024);
            var _fsz = _kb2 >= 1024 ? ((Math.round(_kb2 / 1024 * 10) / 10) + " MB") : (_kb2 + " KB");
            _fl.push("「" + String(_fk.name || "文件") + "」" + (_kb2 ? ("（" + _fsz + "）") : ""));
        }
        var _freply = "收到文件 " + _fl.join("、") + "。QQ 通道拿不到文件本体（官方接口不提供文件下载），我看到的信息只有文件名和大小，读不到里面的内容。麻烦换微信发给我，或者把内容截图 / 复制成文字发过来。";
        __markSeen(key);
        await rlog("QQ_FILE_NOTICE " + a.name + " n=" + _qskip.length);
        try { await __deliverOnce(a.name, "qq", a, { scene: scene, from: from, group: groupOpenid, msgId: id }, _freply); }
        catch (eF) { await rlog("QQ_FILE_NOTICE_ERR " + a.name + " " + errText(eF)); }
        return;
    }
    // 群聊按群一个对话，私聊按人一个对话；都是在第一次遇到时自动建、之后一直复用。
    // 拿不到「自己的」对话时绝不退回账号主对话：主对话可能正被某个私聊或别的群用着，
    // 一旦落进去，群消息就串进私聊的上下文里了。宁可这条不处理，也不污染对话。
    var _chatMain = (state.chatFix && state.chatFix[a.name]) || a.chatId;
    var _chatFor = _chatMain;
    if (scene === "c2c") {
        var _cnick = String((body.author && (body.author.user_nick || body.author.nick || body.author.nickname)) || "");
        var _c2cId = await __c2cEnsure(a.name, from, _cnick);
        if (!_c2cId) { await rlog("QQ_C2C_NOCHAT " + a.name + " from=" + from); return; }
        _chatFor = _c2cId;
    } else if (groupOpenid) {
        var _gcpId = await __qgEnsure(a.name, groupOpenid);
        if (!_gcpId) { await rlog("QQ_GROUP_NOCHAT " + a.name + " g=" + groupOpenid); return; }
        _chatFor = _gcpId;
    } else {
        // 群事件但报文里没带 group_openid：定位不到是哪个群，只能退主对话。
        // 退之前先确认主对话没被私聊/别的群占着，占着就不用，免得串上下文。
        var _ownM = await __chatOwnerOf(a.name, _chatFor, "", "");
        if (_ownM) {
            await rlog("QQ_NO_GID_SKIP " + a.name + " from=" + from + " 主对话已被 " + _ownM + " 占用，这条丢弃");
            return;
        }
    }
    var _qqAtts = [];
    var _qqSrc = [];
    if (_qmds && _qmds.length) {
        for (var _qj = 0; _qj < _qmds.length; _qj++) {
            var _qo = await __mkAttach(_qmds[_qj].path, _qmds[_qj].name || ("qq_" + _qmds[_qj].kind), __mimeOf(_qmds[_qj].path, _qmds[_qj].kind), _chatFor);
            if (_qo) { _qqAtts.push(_qo); _qqSrc.push(_qmds[_qj].path); }
        }
    }
    if (_qqAtts.length) text = __stripAttLines(text, _qqSrc);
    var _qkey = a.name + "|" + from;
    if (__attPend[_qkey] || (_qqAtts.length && !String(text || "").trim())) {
        var _qheld = await __attHold(_qkey, text, _qqAtts, __attWaitOf(a));
        if (!_qheld) {
            __markSeen(key);
            return;
        }
        text = _qheld.text; _qqAtts = _qheld.atts;
    }
    // 记住最近一次对端信息：重启后补偿发送时要用它决定往哪发
    try { await __peerSave(a.name, { scene: scene, from: from, group: groupOpenid, msgId: id, at: Date.now(), text: String(text || "").slice(0, 4000), atts: _qqSrc.slice(0, 4) }); } catch (eP) { }
    var acc = await process(a.name, "qq", from, id, text, _chatFor, _qqAtts, scene);
    // [fix] 原实现失败后有两种毛病：一是根本不重试（QQ_REQUEUE 后直接 return），
    // 二是后来改成就地重试 = 把同一条消息再注入一次，会产生重复的用户气泡并抢占上一轮；
    // 而且最终失败时没有落 seen，网关重投或插件重启后同一条消息会被反复处理。
    // 现在：只从对话里取回已生成的正文；确实取不到就落 seen 丢弃。
    if (!acc) {
        var _qcid = _chatFor;
        acc = await __recoverReply(_qcid, 3);
        if (acc) {
            await rlog("QQ_RECOVER " + a.name + " " + id + " len=" + acc.length);
        } else {
            __markSeen(key);
            await rlog("QQ_DROP " + a.name + " " + id);
            return;
        }
    }
    if (acc === "__EMPTY__") { __markSeen(key); return; }
    // [cleanup] 原来的 `if (!acc) QQ_REQUEUE` 永远走不到（上面已处理 !acc），已删除
    __markSeen(key);
    state.replied++;
    try {
        var _qtxt = __cleanText(acc);
        if (!_qtxt) { await rlog("REPLY_EMPTY " + a.name); return; }
        // 走统一出口：和启动补偿共用一次预占，避免同一内容被发两遍
        await __deliverOnce(a.name, "qq", a, { scene: scene, from: from, group: groupOpenid, msgId: id }, _qtxt);
        await rlog("QQ_REPLY " + a.name + " " + id + " len=" + _qtxt.length);
    } catch (e) { await rlog("QQ_REPLY_ERR " + a.name + " " + errText(e)); }
}

async function startHttp(acc, gen) {
    var cfg = acc.cfg;
    var a = {
        name: cfg.name, cfg: cfg,
        token: cfg.token || "",
        baseUrl: String(cfg.baseUrl || ("http://127.0.0.1:" + (cfg.port || 8789))).replace(/\/+$/, ""),
        chatId: cfg.chatId || "",
        syncBuf: cfg.syncBuf || "",
        running: false
    };
    acc.runtime = a;
    a.running = true;
    await rlog("HTTP_START " + cfg.name + " " + a.baseUrl + " chat=" + (a.chatId || "-"));
    await markRun(cfg.name, true);
    void __wxTick(a, gen);
}

// ============ 生命周期 ============

var GW_SRC = "#!/usr/bin/env python3\nimport json, sys, os, re, queue, uuid, argparse, threading, time\nfrom http.server import BaseHTTPRequestHandler, ThreadingHTTPServer\n\nHUB = \"/storage/emulated/0/Download/Operit/bridge_hub\"\nMEDIA_DIR = HUB + \"/media\"\nRTLOG = HUB + \"/rt.log\"\n\ndef trim_log():\n    try:\n        if os.path.getsize(RTLOG) > 524288:\n            with open(RTLOG, \"r\", encoding=\"utf-8\", errors=\"ignore\") as f:\n                tail = f.readlines()[-300:]\n            with open(RTLOG, \"w\", encoding=\"utf-8\") as f:\n                f.writelines(tail)\n    except Exception:\n        pass\n\ndef wlog(msg):\n    try:\n        trim_log()\n        with open(RTLOG, \"a\", encoding=\"utf-8\") as f:\n            f.write(time.strftime(\"%H:%M:%S \", time.localtime()) + msg + \"\\n\")\n    except Exception:\n        pass\n\nclass PortState(object):\n    def __init__(self, port, key, expose):\n        self.port = int(port)\n        self.key = str(key or \"\").strip()\n        _exp = str(expose or \"\").strip().lower()\n        if _exp not in (\"local\", \"lan\", \"public\"):\n            _exp = \"local\"\n        self.expose = _exp\n        self.q = queue.Queue()\n        self.pend = {}\n        self.lock = threading.Lock()\n\n\ndef _img_ext(ct):\n    s = str(ct or \"\").lower()\n    if \"png\" in s: return \".png\"\n    if \"gif\" in s: return \".gif\"\n    if \"webp\" in s: return \".webp\"\n    return \".jpg\"\n\n\ndef save_image(src, tag):\n    \"\"\"从 url / data uri 拿图并存到 MEDIA_DIR，返回本地路径或空串。\"\"\"\n    try:\n        os.makedirs(MEDIA_DIR, exist_ok=True)\n    except Exception:\n        pass\n    s = str(src or \"\").strip()\n    if not s:\n        return \"\"\n    try:\n        if s.startswith(\"data:\"):\n            head, _, b64 = s.partition(\",\")\n            import base64\n            raw = base64.b64decode(b64)\n            ext = _img_ext(head)\n        elif s.startswith(\"http://\") or s.startswith(\"https://\"):\n            import urllib.request\n            rq = urllib.request.Request(s, headers={\"User-Agent\": \"Mozilla/5.0\"})\n            with urllib.request.urlopen(rq, timeout=40) as r:\n                raw = r.read()\n                ext = _img_ext(r.headers.get(\"Content-Type\"))\n        elif os.path.isabs(s) and os.path.isfile(s):\n            return s\n        else:\n            return \"\"\n        if not raw:\n            return \"\"\n        out = os.path.join(MEDIA_DIR, \"gw_\" + tag + ext)\n        with open(out, \"wb\") as f:\n            f.write(raw)\n        wlog(\"GW IMG %s %d\" % (out, len(raw)))\n        return out\n    except Exception as e:\n        wlog(\"GW IMG_ERR %s\" % str(e)[:100])\n        return \"\"\n\n\ndef make_handler(st):\n    class H(BaseHTTPRequestHandler):\n        def log_message(self, *a): pass\n        def _out(self, code, obj):\n            b = json.dumps(obj, ensure_ascii=False).encode(\"utf-8\")\n            self.send_response(code)\n            self.send_header(\"Content-Type\", \"application/json; charset=utf-8\")\n            self.send_header(\"Content-Length\", str(len(b)))\n            self.end_headers()\n            self.wfile.write(b)\n        def _loop(self):\n            ip = str(self.client_address[0])\n            return ip.startswith(\"127.\") or ip in (\"::1\", \"localhost\")\n        def _private(self):\n            ip = str(self.client_address[0])\n            if ip.startswith((\"127.\", \"10.\", \"192.168.\", \"fe80\", \"::1\")): return True\n            return re.match(r\"^172\\.(1[6-9]|2\\d|3[01])\\.\", ip) is not None\n        def _guard(self):\n            # 默认只监听回环；即使有人做了端口转发，非本机来源也要再拦一层。\n            if self._loop(): return True\n            if st.expose == \"local\": return False\n            # 关键修复：密钥留空时不再放行，一律拒绝外部访问。\n            if not st.key: return False\n            if st.expose == \"lan\" and not self._private(): return False\n            return True\n        def _auth(self):\n            if self._loop(): return True\n            if not st.key: return False\n            h = self.headers.get(\"Authorization\", \"\")\n            if h.startswith(\"Bearer \"): h = h[7:]\n            return h == st.key\n        def _read_chunked(self):\n            data = b\"\"\n            while True:\n                line = self.rfile.readline().strip()\n                if not line: break\n                try: n = int(line.split(b\";\")[0], 16)\n                except Exception: break\n                if n == 0:\n                    try: self.rfile.readline()\n                    except Exception: pass\n                    break\n                data += self.rfile.read(n)\n                try: self.rfile.readline()\n                except Exception: pass\n            return data\n        def _body(self):\n            try:\n                te = (self.headers.get(\"Transfer-Encoding\") or \"\").lower()\n                if \"chunked\" in te:\n                    return json.loads(self._read_chunked().decode(\"utf-8\") or \"{}\")\n                n = int(self.headers.get(\"Content-Length\", \"0\"))\n                return json.loads(self.rfile.read(n).decode(\"utf-8\") or \"{}\")\n            except Exception:\n                return {}\n        def do_GET(self):\n            if not self._guard(): return self._out(403, {\"error\": \"access denied\"})\n            p = self.path.split(\"?\")[0]\n            if p in (\"/health\", \"/\"):\n                if not self._auth(): return self._out(401, {\"error\": {\"message\": \"invalid api key\", \"type\": \"auth\"}})\n                return self._out(200, {\"ok\": True, \"service\": \"operit-gw\", \"port\": st.port, \"auth\": bool(st.key), \"expose\": st.expose, \"pending\": len(st.pend), \"queued\": st.q.qsize()})\n            if p == \"/v1/models\":\n                if not self._auth(): return self._out(401, {\"error\": {\"message\": \"invalid api key\", \"type\": \"auth\"}})\n                return self._out(200, {\"object\": \"list\", \"data\": [{\"id\": \"operit-bridge\", \"object\": \"model\"}]})\n            return self._out(404, {\"error\": \"not found\"})\n        def do_POST(self):\n            ip = self.client_address[0]\n            if not self._guard():\n                wlog(\"GW 403-guard \" + ip + \" \" + self.path)\n                return self._out(403, {\"error\": \"access denied\"})\n            p = self.path.split(\"?\")[0]\n            body = self._body()\n            if p.endswith(\"/log\"):\n                if not (ip.startswith(\"127.\") or ip in (\"::1\", \"localhost\")):\n                    wlog(\"GW 403-log \" + ip)\n                    return self._out(403, {\"error\": \"log only from localhost\"})\n                try:\n                    lines = body.get(\"lines\") or []\n                    if isinstance(lines, str): lines = [lines]\n                    with open(RTLOG, \"a\", encoding=\"utf-8\") as f:\n                        for ln in lines: f.write(str(ln) + \"\\n\")\n                except Exception:\n                    pass\n                trim_log()\n                return self._out(200, {\"errcode\": 0})\n            if not self._auth():\n                wlog(\"GW 401 \" + ip + \" \" + p)\n                return self._out(401, {\"error\": {\"message\": \"invalid api key\", \"type\": \"auth\"}})\n            if p.endswith(\"/chat/completions\"):\n                text = \"\"\n                imgs = []\n                for m in (body.get(\"messages\") or []):\n                    c = m.get(\"content\")\n                    if isinstance(c, str):\n                        if m.get(\"role\") == \"user\": text = c\n                        continue\n                    if not isinstance(c, list):\n                        continue\n                    tt = []\n                    for x in c:\n                        if not isinstance(x, dict):\n                            continue\n                        tp = x.get(\"type\") or \"\"\n                        if tp == \"text\":\n                            tt.append(str(x.get(\"text\") or \"\"))\n                        elif tp == \"image_url\":\n                            iu = x.get(\"image_url\")\n                            if isinstance(iu, dict): iu = iu.get(\"url\")\n                            if iu: imgs.append(str(iu))\n                        elif tp == \"input_image\" and x.get(\"image_url\"):\n                            imgs.append(str(x.get(\"image_url\")))\n                        elif tp in (\"file\", \"file_url\", \"input_file\", \"attachment\"):\n                            fu = x.get(tp) or x.get(\"file_url\") or x.get(\"url\")\n                            if isinstance(fu, dict): fu = fu.get(\"url\") or fu.get(\"file_url\")\n                            if fu: imgs.append(str(fu))\n                        elif tp == \"audio\" or tp == \"input_audio\":\n                            au = x.get(\"audio\") or x.get(\"input_audio\")\n                            if isinstance(au, dict): au = au.get(\"url\") or au.get(\"data\")\n                            if isinstance(au, str) and au:\n                                if au.startswith(\"http\") or au.startswith(\"data:\"):\n                                    imgs.append(au)\n                                else:\n                                    imgs.append(\"data:audio/wav;base64,\" + au)\n                    if m.get(\"role\") == \"user\":\n                        text = \"\".join(tt)\n                if imgs:\n                    rid0 = \"gw-\" + uuid.uuid4().hex[:16]\n                    paths = []\n                    for k, u in enumerate(imgs[:4]):\n                        pth = save_image(u, rid0 + \"_\" + str(k))\n                        paths.append(pth or \"[图片下载失败]\")\n                    ext = \"\\n\".join([\"[图片] \" + p for p in paths])\n                    text = (text + \"\\n\" + ext) if text else ext\n                if not text: return self._out(400, {\"error\": {\"message\": \"empty message\"}})\n                rid = \"gw-\" + uuid.uuid4().hex[:16]\n                src = body.get(\"user\") or (\"port-%d\" % st.port)\n                q = queue.Queue()\n                with st.lock: st.pend[rid] = q\n                st.q.put({\"id\": rid, \"from\": src, \"text\": text})\n                wlog(\"GW QUEUE %s from=%s len=%d\" % (rid, src, len(text)))\n                t0 = time.time()\n                try:\n                    reply = q.get(timeout=int(body.get(\"timeout\", 120)))\n                except queue.Empty:\n                    with st.lock: st.pend.pop(rid, None)\n                    wlog(\"GW TIMEOUT %s %.1fs\" % (rid, time.time() - t0))\n                    return self._out(504, {\"error\": {\"message\": \"operit timeout\"}})\n                wlog(\"GW DONE %s %.1fs len=%d\" % (rid, time.time() - t0, len(reply or \"\")))\n                return self._out(200, {\"id\": \"chatcmpl-\" + rid, \"object\": \"chat.completion\", \"model\": body.get(\"model\") or \"operit-bridge\",\n                    \"choices\": [{\"index\": 0, \"message\": {\"role\": \"assistant\", \"content\": reply}, \"finish_reason\": \"stop\"}],\n                    \"usage\": {\"prompt_tokens\": 0, \"completion_tokens\": 0, \"total_tokens\": 0}})\n            if p.endswith(\"/getupdates\"):\n                msgs = []\n                while len(msgs) < 10:\n                    try: msgs.append(st.q.get_nowait())\n                    except queue.Empty: break\n                if msgs: wlog(\"GW PULL %d pending=%d\" % (len(msgs), len(st.pend)))\n                return self._out(200, {\"errcode\": 0, \"get_updates_buf\": str(st.port), \"msgs\": msgs})\n            if p.endswith(\"/sendmessage\"):\n                rid = body.get(\"reply_to\") or \"\"\n                with st.lock: q = st.pend.pop(rid, None)\n                if q: q.put(body.get(\"text\") or \"\")\n                wlog(\"GW PUSH %s delivered=%s len=%d\" % (rid, bool(q), len(body.get(\"text\") or \"\")))\n                return self._out(200, {\"errcode\": 0, \"delivered\": bool(q)})\n            return self._out(404, {\"errcode\": 404})\n    return H\n\ndef serve(cfg):\n    st = PortState(cfg[\"port\"], cfg.get(\"key\", \"\"), cfg.get(\"expose\", \"local\"))\n    host = \"127.0.0.1\" if st.expose == \"local\" else \"0.0.0.0\"\n    if host != \"127.0.0.1\" and not st.key:\n        # 没有密钥就不允许对外：降级为只监听本机，避免无鉴权端口暴露。\n        st.expose = \"local\"\n        host = \"127.0.0.1\"\n        wlog(\"GW_REFUSE_OPEN port=%d 未配置密钥，已降级为仅本机\" % st.port)\n    srv = ThreadingHTTPServer((host, st.port), make_handler(st))\n    print(\"gw listening %s:%d key=%s expose=%s\" % (host, st.port, bool(st.key), st.expose), flush=True)\n    wlog(\"GW LISTEN host=%s port=%d auth=%s expose=%s\" % (host, st.port, bool(st.key), st.expose))\n    srv.serve_forever()\n\nif __name__ == \"__main__\":\n    ap = argparse.ArgumentParser()\n    ap.add_argument(\"--config\", default=\"\")\n    ap.add_argument(\"--port\", type=int, default=0)\n    ap.add_argument(\"--key\", default=\"\")\n    ap.add_argument(\"--expose\", default=\"local\", choices=[\"local\", \"lan\", \"public\"])\n    a = ap.parse_args()\n    if a.config and os.path.exists(a.config):\n        cfgs = json.load(open(a.config, encoding=\"utf-8\"))\n    else:\n        cfgs = [{\"port\": a.port or 8789, \"key\": a.key, \"expose\": a.expose}]\n    print(\"gw started %d ports\" % len(cfgs), flush=True)\n    wlog(\"GW BOOT ports=%d\" % len(cfgs))\n    for c in cfgs:\n        t = threading.Thread(target=serve, args=(c,), daemon=True)\n        t.start()\n    threading.Event().wait()\n";
var GW_PATH = "/mnt/android/sdcard/Download/Operit/bridge_hub/gw.py";
var MEDIA_WORKER_SRC = "import json, os, shutil, time\nimport urllib.request\n\nHUB = \"/storage/emulated/0/Download/Operit/bridge_hub\"\nMEDIA_DIR = HUB + \"/media\"\nLOG = HUB + \"/media.log\"\nMAX_BYTES = 67108864\n\n\ndef wlog(m):\n    try:\n        if os.path.getsize(LOG) > 262144:\n            with open(LOG, \"r\", encoding=\"utf-8\", errors=\"ignore\") as f:\n                tail = f.readlines()[-200:]\n            with open(LOG, \"w\", encoding=\"utf-8\") as f:\n                f.writelines(tail)\n    except Exception:\n        pass\n    try:\n        with open(LOG, \"a\", encoding=\"utf-8\") as f:\n            f.write(time.strftime(\"%H:%M:%S \", time.localtime()) + str(m) + chr(10))\n    except Exception:\n        pass\n\n\ndef guess_ext(raw):\n    if not raw:\n        return \"\"\n    h = raw[:16]\n    if h[:3] == bytes.fromhex(\"ffd8ff\"):\n        return \".jpg\"\n    if h[:8] == bytes.fromhex(\"89504e470d0a1a0a\"):\n        return \".png\"\n    if h[:6] in (b\"GIF87a\", b\"GIF89a\"):\n        return \".gif\"\n    if h[:4] == b\"RIFF\" and raw[8:12] == b\"WEBP\":\n        return \".webp\"\n    if h[:4] == b\"RIFF\" and raw[8:12] == b\"WAVE\":\n        return \".wav\"\n    if h[4:8] == b\"ftyp\":\n        return \".mp4\"\n    if h[:4] == b\"OggS\":\n        return \".ogg\"\n    if h[:3] == b\"ID3\":\n        return \".mp3\"\n    if h[:4] == b\"%PDF\":\n        return \".pdf\"\n    if h[:4] == bytes.fromhex(\"504b0304\"):\n        return \".zip\"\n    if h[:2] == b\"BM\":\n        return \".bmp\"\n    if h[:2] == b\"AM\":\n        return \".amr\"\n    return \"\"\n\n\nimport base64\nimport urllib.parse\n\nQQ_API = 'https://api.sgroup.qq.com'\nQQ_UP_MAX = 4194304\n_QQTK = {}\n\n\ndef qq_token(appid, secret):\n    now = time.time()\n    c = _QQTK.get(appid)\n    if c and c[1] > now + 60:\n        return c[0]\n    body = json.dumps({'appId': appid, 'clientSecret': secret}).encode()\n    rq = urllib.request.Request('https://bots.qq.com/app/getAppAccessToken', data=body,\n                                headers={'Content-Type': 'application/json'}, method='POST')\n    with urllib.request.urlopen(rq, timeout=20) as r:\n        j = json.loads(r.read().decode('utf-8'))\n    tk = str(j.get('access_token') or '')\n    _QQTK[appid] = (tk, now + float(j.get('expires_in') or 7200))\n    return tk\n\n\ndef qq_post(url, obj, token, timeout=180):\n    rq = urllib.request.Request(url, data=json.dumps(obj).encode(),\n                                headers={'Content-Type': 'application/json',\n                                         'Authorization': 'QQBot ' + token}, method='POST')\n    with urllib.request.urlopen(rq, timeout=timeout) as r:\n        txt = r.read().decode('utf-8', 'replace')\n    return json.loads(txt) if txt.strip() else {}\n\n\ndef send_qq_media(job):\n    acc = str(job.get('account') or '')\n    ap = HUB + '/accounts/' + acc + '/account.json'\n    conf = json.load(open(ap, encoding='utf-8'))\n    appid = str(conf.get('appId') or '')\n    secret = str(conf.get('appSecret') or '')\n    if not appid or not secret:\n        raise Exception('no appid/secret')\n    path = str(job.get('path') or '')\n    if not os.path.isfile(path):\n        raise Exception('no file ' + path)\n    sz = os.path.getsize(path)\n    if sz <= 0:\n        raise Exception('empty file')\n    if sz > QQ_UP_MAX:\n        raise Exception('too large ' + str(sz))\n    to = str(job.get('to') or '')\n    if not to:\n        raise Exception('no target')\n    scene = str(job.get('scene') or 'c2c')\n    tk = qq_token(appid, secret)\n    base = QQ_API + ('/v2/users/' if scene == 'c2c' else '/v2/groups/') + urllib.parse.quote(to, safe='')\n    nm = str(job.get('name') or os.path.basename(path))\n    ft = int(job.get('file_type') or 4)\n    raw = open(path, 'rb').read()\n    b64 = base64.b64encode(raw).decode('ascii')\n    up = qq_post(base + '/files', {'file_type': ft, 'file_data': b64,\n                                   'file_name': nm, 'srv_send_msg': False}, tk)\n    fi = str(up.get('file_info') or '')\n    if not fi:\n        raise Exception('no file_info ' + json.dumps(up)[:120])\n    msg = {'msg_type': 7, 'media': {'file_info': fi}, 'msg_seq': int(job.get('seq') or 1)}\n    mid = str(job.get('msg_id') or '')\n    if mid:\n        msg['msg_id'] = mid\n    r = qq_post(base + '/messages', msg, tk)\n    return {'ok': True, 'msgId': str(r.get('id') or ''), 'bytes': sz, 'file_type': ft}\n\ndef fetch_once(job):\n    url = str(job.get(\"url\") or \"\")\n    if not url:\n        raise Exception(\"no url\")\n    rq = urllib.request.Request(url, headers={\"User-Agent\": \"Mozilla/5.0\"})\n    with urllib.request.urlopen(rq, timeout=60) as r:\n        cl = r.headers.get(\"Content-Length\")\n        if cl and int(cl) > MAX_BYTES:\n            raise Exception(\"too large \" + str(cl))\n        chunks = []\n        got = 0\n        while True:\n            part = r.read(262144)\n            if not part:\n                break\n            got += len(part)\n            if got > MAX_BYTES:\n                raise Exception(\"too large \" + str(got))\n            chunks.append(part)\n    raw = b\"\".join(chunks)\n    if not raw:\n        raise Exception(\"empty body\")\n    kh = (job.get(\"key\") or \"\").strip()\n    if kh and len(kh) == 32:\n        try:\n            from Crypto.Cipher import AES\n            from Crypto.Util.Padding import unpad\n            raw = unpad(AES.new(bytes.fromhex(kh), AES.MODE_ECB).decrypt(raw), 16)\n        except Exception as eK:\n            wlog(\"AES_SKIP \" + str(eK)[:80])\n    out = job[\"out\"]\n    if not os.path.splitext(out)[1]:\n        out = out + guess_ext(raw)\n    d = os.path.dirname(out)\n    if d and not os.path.isdir(d):\n        os.makedirs(d, exist_ok=True)\n    with open(out, \"wb\") as f:\n        f.write(raw)\n    return out, len(raw)\n\n\ndef download(job):\n    # 原来是一次 urlopen 失败即认输：DNS 抖一下（Errno -3 Try again）整条附件就没了。\n    # 现在分开处理：403/404 是链接本身废了，重试没意义；其余退避重试。\n    last = None\n    for i in range(4):\n        try:\n            return fetch_once(job)\n        except Exception as e:\n            last = e\n            code = 0\n            try:\n                code = int(getattr(e, 'code', 0) or 0)\n            except Exception:\n                code = 0\n            wlog('MEDIA_RETRY ' + str(i + 1) + ' ' + str(e)[:100])\n            if code in (403, 404):\n                raise\n            if i < 3:\n                time.sleep((0.5, 1.5, 4)[i])\n    raise last\n\ndef main():\n    try:\n        os.makedirs(MEDIA_DIR, exist_ok=True)\n    except Exception:\n        pass\n    wlog(\"WORKER_UP pid=%d\" % os.getpid())\n    while True:\n        try:\n            names = sorted(os.listdir(MEDIA_DIR))\n        except Exception:\n            names = []\n        for fn in names:\n            if fn.startswith(\"cp_\") and fn.endswith(\".json\"):\n                jp = os.path.join(MEDIA_DIR, fn)\n                try:\n                    jd = json.load(open(jp, encoding=\"utf-8\"))\n                    os.makedirs(os.path.dirname(jd[\"rdst\"]), exist_ok=True)\n                    shutil.copyfile(jd[\"src\"], jd[\"rdst\"])\n                    wlog(\"CP_OK \" + str(jd[\"rdst\"]))\n                except Exception as e:\n                    wlog(\"CP_ERR \" + str(e)[:100])\n                try:\n                    os.remove(jp)\n                except Exception:\n                    pass\n                continue\n            if not (fn.startswith(\"job_\") and fn.endswith(\".json\")):\n                continue\n            jp = os.path.join(MEDIA_DIR, fn)\n            tag = fn[4:-5]\n            try:\n                job = json.load(open(jp, encoding=\"utf-8\"))\n            except Exception:\n                try:\n                    os.remove(jp)\n                except Exception:\n                    pass\n                continue\n            if not isinstance(job, dict):\n                try:\n                    os.remove(jp)\n                except Exception:\n                    pass\n                continue\n            try:\n                if str(job.get('action') or '') == 'send':\n                    rs = send_qq_media(job)\n                    with open(os.path.join(MEDIA_DIR, \"done_\" + tag + \".json\"), \"w\", encoding=\"utf-8\") as f:\n                        json.dump(rs, f)\n                    wlog(\"SEND_OK \" + str(job.get('name')) + \" \" + str(rs.get('bytes')))\n                else:\n                    out, n = download(job)\n                    with open(os.path.join(MEDIA_DIR, \"done_\" + tag + \".json\"), \"w\", encoding=\"utf-8\") as f:\n                        json.dump({\"ok\": True, \"path\": out}, f)\n                    wlog(\"MEDIA_OK \" + str(out) + \" \" + str(n))\n            except Exception as e:\n                try:\n                    with open(os.path.join(MEDIA_DIR, \"done_\" + tag + \".json\"), \"w\", encoding=\"utf-8\") as f:\n                        json.dump({\"ok\": False, \"err\": str(e)[:120]}, f)\n                except Exception:\n                    pass\n                wlog(\"MEDIA_ERR \" + fn + \" \" + str(e)[:120])\n            try:\n                os.remove(jp)\n            except Exception:\n                pass\n        time.sleep(0.25)\n\n\nif __name__ == \"__main__\":\n    main()";
var MEDIA_WORKER_PATH = "/mnt/android/sdcard/Download/Operit/bridge_hub/media_worker.py";
var __mediaWorkerStarted = false;
// [fix] 图片/文件下载原来只由 Python wxpoll.py 里的 media_daemon 处理。
// 上一轮为了消掉双通道重复消息，启动时把 wxpoll 整个杀掉，连带把 media_daemon 也带走了：
// job_*.json 只进不出，QQ/微信的图片每张白等 60 秒后拿到空结果，整条消息被当空消息丢掉。
// 这里把媒体守护拆成独立脚本单独常驻，轮询仍然禁用，两者互不牵连。
async function __ensureMediaWorker() {
    if (__mediaWorkerStarted) return;
    __mediaWorkerStarted = true;
    try {
        var _cur = "";
        try { _cur = String((await readFile(MEDIA_WORKER_PATH)) || ""); } catch (eR) { }
        // [fix] 只看 WORKER_UP 的话，脚本改了也不会重写：旧文件里同样有这个词，
        // 新加的 send_qq_media 永远进不了磁盘，「装了但没这功能」就是这么来的。
        if (_cur.indexOf("WORKER_UP") < 0 || _cur.indexOf("send_qq_media") < 0) {
            await writeFile(MEDIA_WORKER_PATH, MEDIA_WORKER_SRC);
            await rlog("MEDIA_WORKER_WRITE");
        }
    } catch (eW) { await rlog("MEDIA_WORKER_WRITE_ERR " + errText(eW)); }
    try {
        // 一律用绝对路径，不进目录：cd 到挂载点在部分机器上会卡住。
        var _mb = "/storage/emulated/0/Download/Operit/bridge_hub";
        var r = await __termExec("( [ -f " + _mb + "/media.pid ] && kill -9 $(cat " + _mb + "/media.pid) 2>/dev/null ); rm -f " + _mb + "/media.pid; pkill -9 -f 'media_worker[.]py' 2>/dev/null; sleep 0.4; (setsid nohup python3 " + _mb + "/media_worker.py >> " + _mb + "/media.log 2>&1 & echo $! > " + _mb + "/media.pid); sleep 1; cat " + _mb + "/media.pid 2>/dev/null");
        await rlog("MEDIA_WORKER_UP " + String((r && r.output) || "").trim());
    } catch (e2) { await rlog("MEDIA_WORKER_ERR " + errText(e2)); }
}
var __wxPollStarted = false;
async function ensureWxPoll() {
    if (__wxPollStarted) return;
    // [fix] 原来 Python 的 wxpoll.py 和 JS 的 wxLoopOnce 同时在拉同一批消息：
    // 两条通道各有自己的游标，同一条消息会被各送一次。inflight 去重只是兜底，
    // 白耗请求、放大竞态。现在只保留 JS 轮询，启动时把可能还在跑的 wxpoll 杀掉。
    __wxPollStarted = true;
    try {
        await __termExec("cd /storage/emulated/0/Download/Operit/bridge_hub && if [ -f wxpoll.pid ] && kill -0 $(cat wxpoll.pid) 2>/dev/null; then kill $(cat wxpoll.pid) 2>/dev/null; fi; rm -f wxpoll.pid; rm -f wx_inbox.jsonl");
        await rlog("WXPOLL_DISABLED js_poller_only");
        try { await __ensureMediaWorker(); } catch (eMw2) { }
    } catch (eWp) { await rlog("WXPOLL_OFF_ERR " + errText(eWp)); }
}


async function __termExec(cmd) {
    var T = (typeof Tools !== "undefined" && Tools && Tools.System) ? Tools.System.terminal : null;
    if (!T) { await rlog("NO_TERMINAL_API"); return null; }
    try {
        if (!state.sid) {
            state.termGen = (state.termGen || 0) + 1;
            var nm = "bridge_hub" + (state.termGen > 1 ? "_g" + state.termGen : "");
            var c = await T.create(nm);
            state.sid = (c && (c.sessionId || c.id)) || null;
            if (!state.sid) throw new Error("CREATE_NO_SESSION");
        }
        var r = await T.exec(state.sid, String(cmd));
        if (r && r.timedOut) throw new Error("TERM_TIMEOUT");
        return r || { output: "" };
    } catch (e) {
        state.sid = null;
        await rlog("TERM_ERR " + errText(e));
        return null;
    }
}
// 监听范围三档：local 只绑回环（默认）、lan 绑所有网卡但只放行私网、public 全放行。
// 旧配置只有 allowPublic 布尔，这里做兼容映射：true→public，false→local。
function gwExposeOf(a) {
    var e = String((a && a.expose) || "").toLowerCase();
    if (e === "lan" || e === "public" || e === "local") return e;
    return (a && a.allowPublic) ? "public" : "local";
}
// 读网关 /health：既判断活没活，也判断跑的是不是当前配置（expose 不同就必须重启）
async function gwHealth(port) {
    try {
        var r = await Tools.Net.http({ url: "http://127.0.0.1:" + port + "/health", method: "GET", connect_timeout: 2, read_timeout: 2, responseType: "text" });
        if (!r) return null;
        var j = null;
        try { j = JSON.parse(String(r.content || "")); } catch (eJ) { j = null; }
        return { statusCode: r.statusCode, json: j };
    } catch (e) { return null; }
}
// 杀掉所有 gw.py 进程：pid 文件 + 进程名双保险。
// 进程名用 [g]w.py 写法，避免 grep 匹配到这条命令自己（否则会把执行终端一起杀掉）。
async function gwKillAll() {
    var cmd = "cd /storage/emulated/0/Download/Operit/bridge_hub; "
        + "( [ -f gw.pid ] && kill -9 $(cat gw.pid) 2>/dev/null ); rm -f gw.pid; "
        + "pkill -9 -f 'gw[.]py' 2>/dev/null; "
        + "for p in $(ps -ef 2>/dev/null | grep '[g]w[.]py' | awk '{print $1}'); do kill -9 $p 2>/dev/null; done; "
        + "sleep 0.6; echo GW_KILLED";
    try {
        var r = await __termExec(cmd);
        var out = String((r && r.output) || "");
        await rlog("GW_KILL " + out.trim().slice(0, 40));
        return out.indexOf("GW_KILLED") >= 0;
    } catch (e) { await rlog("GW_KILL_ERR " + errText(e)); return false; }
}
async function gwEnsureOnce() {
    var ports = [];
    try {
        var cfg = state.cfg || state.cfgOverride || {};
        for (var i = 0; i < (cfg.accounts || []).length; i++) {
            var a = cfg.accounts[i];
            if (a.channel !== "http" || a.enabled === false || !a.port) continue;
            ports.push({ port: Number(a.port), key: a.token || "", expose: gwExposeOf(a) });
        }
    } catch (e) {}
    if (!ports.length) { await rlog("GW_NO_PORTS"); return; }

    var want = JSON.stringify(ports);
    var curTxt = "";
    try { curTxt = await readFile(HUB + "gw_ports.json"); } catch (e) {}
    var same = false;
    try { same = (JSON.stringify(JSON.parse(curTxt)) === want); } catch (e) { same = false; }

    var alive = 0, mismatch = false;
    for (var pi = 0; pi < ports.length; pi++) {
        var h0 = await gwHealth(ports[pi].port);
        if (h0 && h0.statusCode === 200) {
            alive++;
            if (String((h0.json && h0.json.expose) || "") !== String(ports[pi].expose)) mismatch = true;
        }
    }
    if (mismatch) await rlog("GW_EXPOSE_STALE want=" + ports[0].expose);
    var _curGw = "";
    try { _curGw = await readFile(GW_PATH); } catch (eG) { }
    var _sameSrc = (_curGw === GW_SRC);
    // [fix] 源码更新只写盘、不重启进程的话，下次检查「文件已经一致」就永远不会再触发，
    // 新代码永远不生效（网关里修过的鉴权/解析全白改）。这里记一个标记，
    // 让下面两条「一切正常就早退」的分支都失效，强制走一次重启。
    var _srcChanged = false;
    await rlog("GW_CHECK cur=" + String(_curGw || "").length + " want=" + GW_SRC.length + " same=" + _sameSrc);
    if (!_sameSrc) {
        // 只有源码变了才需要把插件里的 gw.py 拷到运行目录（这一步要扫目录，能省就省）
        try {
            await writeFile(GW_PATH, GW_SRC);
            var _cp = await __termExec("echo U1JDPS9kYXRhL2RhdGEvYXBwLm9wZXJpdC9maWxlcy9ydW50aW1lL2lkZW50aXRpZXM7IEY9JChmaW5kICRTUkMgLXBhdGggKi9wbHVnaW5zL2RhdGEvYnJpZGdlX2h1Yi9ndy5weSAyPi9kZXYvbnVsbCB8IGhlYWQgLTEpOyBpZiBbIC1mICRGIF07IHRoZW4gY3AgLWYgJEYgL3N0b3JhZ2UvZW11bGF0ZWQvMC9Eb3dubG9hZC9PcGVyaXQvYnJpZGdlX2h1Yi9ndy5weSAmJiBlY2hvIEdXX0NQX09LOyBlbHNlIGVjaG8gR1dfQ1BfTk9TUkM7IGZp | base64 -d | sh");
            await rlog("GW_SYNC " + String((_cp && _cp.output) || "-").trim().slice(0, 40));
            _srcChanged = true;
        } catch (eW2) { await rlog("GW_SYNC_ERR " + errText(eW2)); }
    }
    if (!_srcChanged && same && !mismatch && alive === ports.length) { await rlog("GW_ALIVE " + ports.length); return; }

    // 全端口都是「仅本机」时，密钥根本用不上（回环免鉴权），只改密钥不必重启网关
    var _allLocal = true;
    for (var la = 0; la < ports.length; la++) if (String(ports[la].expose) !== "local") _allLocal = false;
    if (!_srcChanged && _allLocal && alive === ports.length && !mismatch) {
        if (!same) await writeFile(HUB + "gw_ports.json", want);
        await rlog("GW_KEY_LOCAL_SKIP");
        return;
    }
    __gwApplying = true;

    await writeFile(HUB + "gw_ports.json", want);
    // 旧进程会和 pid 文件对不上（每次重启都换 pid），只按 pid 杀常常漏杀，
    // 漏杀时新进程 bind 失败（Errno 98）、旧进程继续按老档位跑 —— 这正是「切了公网实际还是局域网」的原因。
    var _killed = await gwKillAll();
    if (!_killed) { await sleep(400); _killed = await gwKillAll(); }
    for (var kw = 0; kw < 12; kw++) {
        var hk = await gwHealth(ports[0].port);
        if (!hk) break;
        await sleep(150);
    }
    if (!_killed) await rlog("GW_KILL_SOFT_FAIL");
    var _busy = await gwHealth(ports[0].port);
    if (_busy && _busy.statusCode === 200) {
        // 端口还被占着：再起一个只会 bind 失败留个僵尸进程，这里直接放弃并留痕
        await rlog("GW_PORT_BUSY_SKIP_SPAWN expose_now=" + String((_busy.json && _busy.json.expose) || "?"));
        __gwApplying = false;
        return;
    }

    if (_curGw !== GW_SRC) { await writeFile(GW_PATH, GW_SRC); }

    try {
        var sp = await __termExec("cd /storage/emulated/0/Download/Operit/bridge_hub && (setsid nohup python3 gw.py --config gw_ports.json >> gw.log 2>&1 & echo $! > gw.pid); sleep 1.2; echo GW_SPAWNED $(cat gw.pid 2>/dev/null)");
        await rlog("GW_SPAWN " + String((sp && sp.output) || "-").trim().slice(0, 60));
    } catch (e2) { await rlog("GW_SPAWN_ERR " + errText(e2)); }
    try {
        var hz2 = await gwHealth(ports[0].port);
        var exNow = String((hz2 && hz2.json && hz2.json.expose) || "");
        await rlog("GW_HEALTH " + (hz2 ? hz2.statusCode : "-") + " expose=" + (exNow || "?") + " want=" + ports[0].expose);
        if (!hz2 || hz2.statusCode !== 200) await rlog("GW_BIND_FAIL want=" + ports[0].expose);
        else if (exNow && exNow !== String(ports[0].expose)) await rlog("GW_EXPOSE_MISMATCH want=" + ports[0].expose + " got=" + exNow);
    } catch (e3) { await rlog("GW_HEALTH_ERR " + errText(e3)); }
    __gwApplying = false;
}

// 网关相关的操作串行化：插件启动恢复、后台应用、手动重载可能同时触发，
// 不排队会出现两个 gw.py 抢同一个端口。
var __gwApplying = false, __gwChain = Promise.resolve();
function ensureGateway() {
    var run = function () {
        // 无论成败都要把「正在重启」标记清掉，否则界面弹窗会一直挂着
        return gwEnsureOnce().then(function (r) { __gwApplying = false; return r; },
            function (e) { __gwApplying = false; throw e; });
    };
    var p = __gwChain.then(run, run);
    __gwChain = p.then(function () { }, function () { });
    return p;
}

// 改配置时不要让界面等网关重启（杀进程 + 等端口 + 拉起来要好几秒）。
// 改成后台排队执行：界面立刻返回，短时间多次改动合并成一次。
var __gwApplyTimer = null, __gwApplyRunning = false, __gwApplyAgain = false, __gwApplyReason = "", __gwPending = false;
function scheduleGwApply(reason) {
    __gwApplyReason = String(reason || "");
    __gwPending = true;
    try { if (__gwApplyTimer) clearTimeout(__gwApplyTimer); } catch (eC1) { }
    __gwApplyTimer = setTimeout(function () {
        __gwApplyTimer = null;
        if (__gwApplyRunning) { __gwApplyAgain = true; return; }
        __gwApplyRunning = true;
        __gwPending = false;
        var t0 = Date.now();
        Promise.resolve().then(function () { return ensureGateway(); })
            .then(function () { return rlog("GW_APPLY_DONE " + __gwApplyReason + " " + (Date.now() - t0) + "ms"); })
            .catch(function (eA) { return rlog("GW_APPLY_ERR " + errText(eA)); })
            .then(function () {
                __gwApplyRunning = false;
                if (__gwApplyAgain) { __gwApplyAgain = false; scheduleGwApply(__gwApplyReason); }
            });
    }, 400);
    return Promise.resolve(null);
}

async function restore() {
    try { ensureIpc(); } catch (eIr) { }
    try {
        if (state.running) return;
        // [fix] 以配置文件为准。原来优先用内存里的 cfgOverride，
        // 于是手改 rt_config.json 之后必须重启 App 才会生效。
        // 只有 startWith 显式传进来的配置优先，用完即清标记。
        var _fileCfg = normalize(await loadJson(CFG_PATH, DEFAULT_CFG));
        var cfg = (state.cfgOverrideStartWith && state.cfgOverride) ? state.cfgOverride : _fileCfg;
        state.cfgOverrideStartWith = false;
        state.cfgOverride = cfg; state.cfg = cfg;
        state.running = true; state.gen++;
        var gen = state.gen;
        await loadSeen();
        try { await ensureGateway(); }
        catch (eG) { try { await writeFile(HUB + "boot_err.txt", "GW: " + String(eG && (eG.stack || eG.message) || eG)); } catch (eW) {} }
        state.accounts = [];
        for (var i = 0; i < cfg.accounts.length; i++) (function () {
            var c = cfg.accounts[i]; if (c.enabled === false) return;
            state.accounts.push({ cfg: c });
        })();
        await rlog("START gen=" + gen + " accounts=" + state.accounts.length);
        try { await __ensureMediaWorker(); } catch (eMw) { await rlog("MEDIA_WORKER_BOOT_ERR " + errText(eMw)); }
        // [fix] 基线必须在这里记，不能等到通道都启动完再记。
        // 原来放在 for 之后：微信 tick / QQ 长连接在 for 里就已经跑起来了，
        // 启动瞬间进来的消息会被算进基线，于是「重启前那条已经生成、还没送出去」的
        // 回复索引小于基线，__sweepOne 直接 return，永远补不回来。
        try { await __sweepCaptureBase(false); } catch (eBS0) { }
        for (var j = 0; j < state.accounts.length; j++) {
            var acc = state.accounts[j];
            try {
                var ch = acc.cfg.channel || "wechat";
                try {
                    var _ajR = await readJsonSafe(HUB + "accounts/" + acc.cfg.name + "/account.json", {});
                    if (_ajR && _ajR.type) { var _wantR = cfgChannel(_ajR.type); if (_wantR !== ch) { ch = _wantR; acc.cfg.channel = _wantR; await rlog("CH_FIX " + acc.cfg.name + " -> " + _wantR); } }
                } catch (eF) {}
                if (ch === "http") await startHttp(acc, gen);
                else if (ch === "wechat") await startWechat(acc, gen);
                else if (ch === "qq") await startQQ(acc, gen);
                else if (ch === "feishu") await startFeishu(acc, gen);
                else await rlog("CH_UNSUPPORTED " + (acc.cfg.name || "?") + " channel=" + ch);
            } catch (e) { await rlog("ACC_ERR " + (acc.cfg && acc.cfg.name) + " " + errText(e)); }
        }
        // 通道都起来之后再补一次，只补前面没拿到 chatId 的账号（避免漏记基线）
        try { await __sweepCaptureBase(true); } catch (eBS) { await rlog("SWEEP_BASE_ERR " + errText(eBS)); }
        // [fix] 启动后延迟几秒做一次补发扫描：上次若在「正文已生成、还没送出去」
        // 的时候被重启，这里会把它补发到 QQ/微信。
        try {
            setTimeout(function () { void __sweepAll(gen); }, 6000);
        } catch (eSw) { }
    } catch (e) { await rlog("RESTORE_ERR " + errText(e)); }
}

async function stop(killGateway) {
    state.running = false; state.gen++;
    var _stopNames = [];
    var _closing = [];
    for (var i = 0; i < state.accounts.length; i++) {
        var a = state.accounts[i];
        if (a.runtime) {
            a.runtime.running = false;
            // [fix] 以前只把 running 置 false，WebSocket 从不关闭：每次重载都多留一条
            // 在线连接且不再 read，平台把事件推给那条旧连接，表现就是「消息收不到」。
            try { _closing.push(qqStop(a.runtime)); } catch (eQs) { }
        }
        if (a.cfg && a.cfg.name) _stopNames.push(a.cfg.name);
    }
    // 重连产生的 runtime 不在 state.accounts 里，这里按登记表再扫一遍，保证连接真的关掉。
    // [fix] 不要提前把 __qqCur 清空：它是「哪条连接还活着」的唯一账本，清掉就等于
    // 放弃关掉它们的线索；紧接着 restore 建新连接时也判断不出该不该杀旧的，
    // 结果旧连接留在平台上继续收同一条消息（开关只在新连接上生效的那个 bug）。
    // qqStop 自己会按条摘除，这里只需要等它们关完。
    try {
        var _live = __qqLive.slice(); __qqLive = [];
        for (var _li = 0; _li < _live.length; _li++) { try { _closing.push(qqStop(_live[_li])); } catch (eQl) { } }
    } catch (eQl2) { }
    state.accounts = [];
    // [fix] 停止时把 run 标记清零，否则状态页会显示「运行中」最长 5 分钟
    if (_stopNames.length) { try { void markRunClear(_stopNames); } catch (eRc) { } }
    if (killGateway) {
        __wxPollStarted = false;
        // 按进程名杀，pid 文件经常对不上（每次重启都会换），漏杀会让插件停用后端口还开着
        try { void __termExec("cd /storage/emulated/0/Download/Operit/bridge_hub; ( [ -f wxpoll.pid ] && kill -9 $(cat wxpoll.pid) 2>/dev/null ); rm -f wxpoll.pid; pkill -9 -f 'wxpoll[.]py' 2>/dev/null; sleep 0.3; echo WX_KILLED"); } catch (eKw) { }
        try { void gwKillAll(); } catch (e) { }
    }
    void rlog("STOP");
    // 等连接真的关掉再返回：reload 只隔 200ms 就重新拉起，
    // 不 await 的话新连接会和还没断干净的旧连接并存。
    // 但也不能无限等：close 偶发挂住会把 reload 一起卡死，最多等 3 秒。
    try { await Promise.race([Promise.all(_closing), sleep(3000)]); } catch (eCl) { }
    __qqCur = {};
    // [fix] 启动补发扫描原来一辈子只跑一次：stop/restore（改配置、手动重载都会走）
    // 之后这个标志仍是 true，那段时间漏掉的回复再也不会被补。这里归零，
    // 让每次重启都重新扫一遍（基线会在 restore 里重新记，不会重发旧消息）。
    __sweepRan = false;
    try { await __flushLog(); } catch (eF) { }
}


async function statusSnapshot() {
    var cfg = state.cfg || state.cfgOverride || await loadJson(CFG_PATH, DEFAULT_CFG);
    var names = await indexList();
    var runTable = await readJsonSafe(RUN_PATH, {});
    var seen = {};
    for (var i = 0; i < names.length; i++) seen[names[i]] = 1;
    for (var j = 0; j < (cfg.accounts || []).length; j++) {
        var n = cfg.accounts[j] && cfg.accounts[j].name;
        if (n && !seen[n]) { seen[n] = 1; names.push(n); }
    }
    var list = [];
    for (var k = 0; k < names.length; k++) {
        var nm = names[k];
        var aj = await readJsonSafe(ap(nm, "account.json"), {});
        var bj = await readJsonSafe(ap(nm, "binding.json"), {});
        var ce = null;
        for (var m = 0; m < (cfg.accounts || []).length; m++) { if (cfg.accounts[m].name === nm) { ce = cfg.accounts[m]; break; } }
        var type = acctType(aj, ce);
        var slot = null;
        // 同名槽不止一个时优先取真的在跑的那个，否则状态页会显示旧 runtime 的对话 ID。
        for (var r = 0; r < state.accounts.length; r++) {
            var cand = state.accounts[r];
            if (!cand || !cand.cfg || cand.cfg.name !== nm) continue;
            if (!slot) slot = cand;
            if (cand.runtime && cand.runtime.running) { slot = cand; break; }
        }
        var rt = slot && slot.runtime;
        var running = !!(rt && rt.running) || !!(runTable[nm] && (Date.now() - Number(runTable[nm]) < 300000));
        var tok = (ce && ce.token) || aj.token || aj.wechatToken || "";
        list.push({
            name: nm, type: type,
            chatId: (rt && rt.chatId) || bj.chatId || (ce && ce.chatId) || "",
            chatTitle: bj.chatTitle || "",
            enabled: bj.enabled !== false && !(ce && ce.enabled === false),
            running: running,
            state: running ? (type === "wechat" ? "轮询中" : (type === "public" ? "网关中" : "运行中")) : "未启动",
            port: (ce && ce.port) || aj.port || "",
            allowPublic: !!(ce && ce.allowPublic) || !!aj.allowPublic,
            expose: gwExposeOf({ expose: (ce && ce.expose) || aj.expose, allowPublic: !!(ce && ce.allowPublic) || !!aj.allowPublic }),
            waifuSplit: !!(ce && ce.waifuSplit),
            charSel: String((ce && ce.charSel) || ""),
            chanTag: !(ce && ce.chanTag === false),
            tagChan: !(ce && ce.tagChan === false),
            tagAcc: !(ce && ce.tagAcc === false),
            tagId: !!(ce && ce.tagId),
            tagScene: !(ce && ce.tagScene === false),
            // 自定义后缀（接在自动标记后面，留空等于不加）
            tagSuffix: String((ce && ce.tagSuffix) || ""),
            attachWaitMs: attWaitCfg(ce),
            qqAtOnly: (ce && ce.qqAtOnly === false) ? false : true,
            qqAdminOnly: !!(ce && ce.qqAdminOnly),
            qqAllow: (ce && Array.isArray(ce.qqAllow)) ? ce.qqAllow : [],
            // 白名单开关的真实值：关着 = 全部放行，打开 = 只认名单（没配过一律当关）
            qqAllowOn: !!(ce && ce.qqAllowOn === true),
            qqMembers: await __qqMembersOf(nm),
            // 会话列表：群 + 私聊混在一起，界面只认这一个字段
            qqSessions: (type === "qq") ? await __qqSessionsOf(nm) : [],
            // 界面上点过「移除」的会话数量（没删绑定，只是收起来了）
            qqHiddenCount: (type === "qq") ? Object.keys(await __hiddenLoad(nm)).length : 0,
            // 下面三个是旧字段：工具回包和历史调用方还在读，保留
            c2cChats: (type === "qq") ? await __c2cList(nm) : [],
            qgChats: (type === "qq") ? await __qgList(nm) : [],
            qqGroups: (type === "qq") ? await __qqGroupsOf(nm) : [],
            baseUrl: (ce && ce.baseUrl) || aj.baseUrl || "",
            hasToken: !!tok,
            appSecretSet: !!aj.appSecret,
            tokenReady: !!tok,
            wechatTokenPreview: tok ? (String(tok).slice(0, 6) + "…" + String(tok).slice(-4)) : "",
            wechatAccountId: aj.wechatAccountId || "",
            wechatUserId: aj.wechatUserId || "",
            appId: aj.appId || "",
            accessTokenPreview: tok ? (String(tok).slice(0, 6) + "…" + String(tok).slice(-4)) : "",
            tokenLen: tok ? String(tok).length : 0,
            tokenFull: (type === "public" ? tok : ""),
            token: tok ? (String(tok).slice(0, 6) + "…" + String(tok).slice(-4)) : ""
        });
    }
    return { running: state.running, gen: state.gen, accountCount: list.length, indexList: names,
        // 通道清单随状态一起下发。界面靠它渲染「新建通道」的下拉和通道名，
        // 加通道只改 CHANNELS 一张表，界面不用跟着动。
        channels: (function () {
            var out = [];
            for (var ck in CHANNELS) {
                if (!Object.prototype.hasOwnProperty.call(CHANNELS, ck)) continue;
                var cc = CHANNELS[ck];
                out.push({ type: cc.type, name: cc.name, prefix: cc.prefix, mark: cc.mark || "", hint: cc.hint || "" });
            }
            return out;
        })(),
        gwApplying: !!__gwApplying, gwPending: !!__gwPending,
        uiKind: __UI_KIND, uiKeys: __UI_KEYS, uiHasDefault: __UI_HAS_DEFAULT, uiErr: __UI_ERR,
/* @@DEV_BEGIN@@ */
        // 运行时能力探针：出站/入站文件都依赖这几个接口，出问题先看这一行。
        apiProbe: (function () {
            try {
                var f = Tools.Files || {};
                return "readBinary=" + (typeof f.readBinary) + " download=" + (typeof f.download)
                    + " writeBinary=" + (typeof f.writeBinary) + " crypto=" + (typeof CryptoJS)
                    + " okhttp=" + (typeof OkHttp);
            } catch (e) { return "ERR " + String(e).slice(0, 60); }
        })(),
        /* @@DEV_END@@ */
        hubDir: __vpBack(HUB), received: state.received, replied: state.replied, accounts: list,
        io: state.io || "-", ioErr: state.ioErr || "",
        logLines: state.logLines.length, logs: state.logLines.slice(-40),
        lastLog: state.logLines.slice(-3).join("\n") };
}

var QR_SRC = "import sys, json, base64, io\nimport segno\n\n# 目标像素尺寸：与 UI 里 WebView 的可用宽度匹配，避免被裁切\nTARGET_PX = 600\n\nargfile = sys.argv[1]\ntext = io.open(argfile, encoding='utf-8').read().strip()\nif not text:\n    print(json.dumps({\"success\": False, \"error\": \"empty\"}))\n    sys.exit(0)\n\nqr = segno.make(text, error='m')\n\ndef png_with_target(qr, target=TARGET_PX, border=2):\n    # segno 的 scale 是每个模块的像素数；先按 scale=1 估算模块数，再反推 scale\n    n = qr.symbol_size(scale=1, border=border)[0]\n    if not n or n <= 0:\n        n = 40\n    scale = max(2, int(target / float(n)))\n    buf = io.BytesIO()\n    qr.save(buf, kind='png', scale=scale, border=border)\n    return buf.getvalue(), n, scale\n\n# 优先 PNG\ntry:\n    png, n, scale = png_with_target(qr)\n    b64 = base64.b64encode(png).decode('ascii')\n    print(json.dumps({\n        \"success\": True,\n        \"data_uri\": \"data:image/png;base64,\" + b64,\n        \"fmt\": \"png\",\n        \"modules\": n,\n        \"scale\": scale,\n        \"px\": n * scale\n    }))\n    sys.exit(0)\nexcept Exception as e:\n    png_err = str(e)\n\n# 回退 SVG\ntry:\n    buf2 = io.BytesIO()\n    qr.save(buf2, kind='svg', scale=6, border=2)\n    svg = buf2.getvalue().decode('utf-8')\n    b64 = base64.b64encode(svg.encode('utf-8')).decode('ascii')\n    print(json.dumps({\"success\": True, \"data_uri\": \"data:image/svg+xml;base64,\" + b64, \"fmt\": \"svg\", \"png_error\": png_err}))\n    sys.exit(0)\nexcept Exception as e2:\n    print(json.dumps({\"success\": False, \"error\": \"png:\" + png_err + \" svg:\" + str(e2)}))";
var VER = "1.8.18";

async function readJsonSafe(p, def) { try { var t = await readFile(p); if (!t) return def; return JSON.parse(t); } catch (e) { return def; } }
async function writeJson(p, obj) { return await writeFile(p, JSON.stringify(obj, null, 2)); }
async function indexList() { var d = await readJsonSafe(HUB + "accounts/index.json", { list: [] }); return Array.isArray(d.list) ? d.list : []; }
async function setIndex(list) { return await writeJson(HUB + "accounts/index.json", { list: list }); }
function acctType(aj, ce) {
    var t = (aj && aj.type) || "";
    if (t) return (t === "http") ? "public" : t;
    return __chanType((ce && ce.channel) || "wechat");
}
function cfgChannel(type) { return CH_OF_TYPE(type).chan; }
async function cfgOf(name) {
    var cfg = state.cfg || state.cfgOverride || normalize(await loadJson(CFG_PATH, DEFAULT_CFG));
    for (var i = 0; i < (cfg.accounts || []).length; i++) if (cfg.accounts[i].name === name) return cfg.accounts[i];
    return null;
}
async function putCfg(name, patch) {
    var cfg = normalize(await loadJson(CFG_PATH, DEFAULT_CFG));
    var hit = null;
    for (var i = 0; i < cfg.accounts.length; i++) if (cfg.accounts[i].name === name) { hit = cfg.accounts[i]; break; }
    if (!hit) {
        var _ajP = await readJsonSafe(ap(name, "account.json"), {});
        var _chP = (_ajP && _ajP.type) ? cfgChannel(_ajP.type) : "wechat";
        if (patch && patch.channel) _chP = patch.channel;
        hit = { name: name, channel: _chP, enabled: true, chatId: "" };
        cfg.accounts.push(hit);
    }
    for (var k in patch) hit[k] = patch[k];
    // [fix] 写盘失败时不能假装成功：原来直接忽略返回值，磁盘满/路径不可写时
    // 界面显示「已保存」，重启后配置却回到旧值。
    if (!(await writeJson(CFG_PATH, cfg))) await rlog("CFG_WRITE_FAIL putCfg " + name);
    state.cfgOverride = cfg; state.cfg = cfg;
    return hit;
}
async function rmCfg(name) {
    var cfg = normalize(await loadJson(CFG_PATH, DEFAULT_CFG));
    var out = [];
    for (var i = 0; i < cfg.accounts.length; i++) if (cfg.accounts[i].name !== name) out.push(cfg.accounts[i]);
    cfg.accounts = out;
    if (!(await writeJson(CFG_PATH, cfg))) await rlog("CFG_WRITE_FAIL rmCfg " + name);
    state.cfgOverride = cfg; state.cfg = cfg;
}
async function reload() { await stop(); await sleep(200); await restore(); }
async function startOne(name) {
    for (var s0 = 0; s0 < state.accounts.length; s0++) {
        var ex0 = state.accounts[s0];
        if (ex0 && ex0.cfg && ex0.cfg.name === name && ex0.runtime && ex0.runtime.running
            // QQ 还要确认它就是当前登记的那条：有过「表里 runtime 显示在跑、
            // 实际连接已经被替换掉」的情况，那样 startOne 会误判成无需启动。
            && (ex0.cfg.channel !== "qq" || __qqCur[name] === ex0.runtime)) return true;
    }
    var cfg = normalize(await loadJson(CFG_PATH, DEFAULT_CFG));
    var ce = null;
    for (var i = 0; i < cfg.accounts.length; i++) if (cfg.accounts[i].name === name) { ce = cfg.accounts[i]; break; }
    if (!ce) return false;
    // 被停用的账号不能走「改配置顺手重启」这条路复活：界面上明明是关的，
    // 结果改了个开关它又跑起来了，消息照回。
    if (ce.enabled === false) { await rlog("START_SKIP_DISABLED " + name); return false; }
    var gen = state.gen;
    var slot = { cfg: ce };
    state.accounts.push(slot);
    try {
        if (ce.channel === "http") await startHttp(slot, gen);
        else if (ce.channel === "wechat") await startWechat(slot, gen);
        else if (ce.channel === "qq") await startQQ(slot, gen);
        else if (ce.channel === "feishu") await startFeishu(slot, gen);
        else {
            await rlog("CH_UNSUPPORTED " + name + " channel=" + ce.channel);
            var _ix0 = state.accounts.indexOf(slot);
            if (_ix0 >= 0) state.accounts.splice(_ix0, 1);
            return false;
        }
    } catch (e) {
        await rlog("ACC_ERR " + name + " " + errText(e));
        // [fix] 启动失败要把占位槽收回去。原来直接 return，槽留在表里，
        // 下次启动又 push 一个，同名槽越积越多 —— 同一账号多份 runtime
        // 各按各的配置处理同一条消息，正是「开关只生效一部分」的另一个来源。
        var _ix = state.accounts.indexOf(slot);
        if (_ix >= 0) state.accounts.splice(_ix, 1);
        return false;
    }
    return true;
}
async function stopOne(name) {
    var hit = false;
    // 倒着扫，把同名的槽全部清掉。原来只处理第一个匹配项，一旦出现过重复槽
    // （配置重启和断线重连各建一次），后面的旧槽就永远留在表里继续收消息。
    for (var i = state.accounts.length - 1; i >= 0; i--) {
        var a = state.accounts[i];
        if (a && a.cfg && a.cfg.name === name) {
            if (a.runtime) { a.runtime.running = false; try { if (a.cfg && a.cfg.channel === "feishu") await fsStop(a.runtime); else await qqStop(a.runtime); } catch (eQs2) { } }
            state.accounts.splice(i, 1); hit = true;
        }
    }
    // 登记表里同名的也要关：重连产生的 runtime 挂在临时对象上，不在 state.accounts 里。
    try {
        var _lv = __qqLive.slice();
        for (var _k = 0; _k < _lv.length; _k++) {
            var _l = _lv[_k];
            if (_l && _l.name === name) { try { await qqStop(_l); } catch (eQs3) { } }
        }
    } catch (eQs4) { }
    try {
        var _fv = __fsLive.slice();
        for (var _fk = 0; _fk < _fv.length; _fk++) {
            var _fl = _fv[_fk];
            if (_fl && _fl.name === name) { try { await fsStop(_fl); } catch (eFs3) { } }
        }
    } catch (eFs4) { }
    if (hit) await markRun(name, false);
    return hit;
}
function pushEvent(name, id, from, text) {
    if (!state.msgs[name]) state.msgs[name] = [];
    state.msgs[name].push({ msg_id: id, from: from, text: text, at: Date.now() });
    if (state.msgs[name].length > 30) state.msgs[name].shift();
}
async function genQr(text) {
    try {
        await writeFile(HUB + "qr_in.json", JSON.stringify({ text: String(text) }));
        await writeFile(HUB + "core/scripts/qrgen.py", QR_SRC);
        var r = await __termExec("cd /storage/emulated/0/Download/Operit/bridge_hub && python3 core/scripts/qrgen.py qr_in.json 2>/dev/null | tail -1");
        var out = String((r && r.output) || "").trim();
        var j = JSON.parse(out);
        return j;
    } catch (e) { var __m = errText(e); if (__m.indexOf("executing") >= 0) __m = "目标对话正在执行中，请等空闲后再试"; return { success: false, error: __m }; }
}

var B64C = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function b64bytes(arr) {
    var out = "", i = 0;
    while (i < arr.length) {
        var b0 = arr[i++], b1 = i < arr.length ? arr[i++] : NaN, b2 = i < arr.length ? arr[i++] : NaN;
        var n = (b0 << 16) | ((isNaN(b1) ? 0 : b1) << 8) | (isNaN(b2) ? 0 : b2);
        out += B64C.charAt((n >> 18) & 63) + B64C.charAt((n >> 12) & 63);
        out += isNaN(b1) ? "=" : B64C.charAt((n >> 6) & 63);
        out += isNaN(b2) ? "=" : B64C.charAt(n & 63);
    }
    return out;
}
function wxUin() {
    var r = Math.floor(Math.random() * 0xffffffff);
    return b64bytes([(r >> 24) & 255, (r >> 16) & 255, (r >> 8) & 255, r & 255]);
}
async function qrWatchLoop(accName, qid) {
    for (var qi = 0; qi < 90; qi++) {
        var stq2 = null;
        try {
            stq2 = await wxApi("ilink/bot/get_qrcode_status?qrcode=" + encodeURIComponent(qid), "", 20);
        } catch (eW) { stq2 = null; }
        if (stq2 && stq2.status === "confirmed" && stq2.bot_token) {
            try {
                var pA = ap(accName, "account.json");
                var cA = await readJsonSafe(pA, { type: "wechat" });
                cA.type = "wechat";
                cA.token = stq2.bot_token;
                cA.baseUrl = stq2.baseurl || "https://ilinkai.weixin.qq.com";
                cA.wechatAccountId = stq2.ilink_bot_id || "";
                cA.wechatUserId = stq2.ilink_user_id || "";
                cA.savedAt = new Date().toISOString();
                await writeJson(pA, cA);
                await putCfg(accName, { channel: "wechat" });
                await rlog("QR_AUTO_CONFIRMED acc=" + accName + " tokenLen=" + String(stq2.bot_token).length);
                await stopOne(accName);
                await startOne(accName);
            } catch (eS) { await rlog("QR_AUTO_SAVE_ERR " + errText(eS)); }
            return;
        }
        if (stq2 && stq2.status === "expired") { await rlog("QR_AUTO_EXPIRED acc=" + accName); return; }
        await sleep(1500);
    }
    await rlog("QR_WATCH_TIMEOUT acc=" + accName);
}

async function wxApi(path, token, timeout) {
    var r = await Tools.Net.http({
        url: "https://ilinkai.weixin.qq.com/" + path,
        method: "GET",
        headers: {
            "Content-Type": "application/json",
            "Authorization": "Bearer " + (token || ""),
            "AuthorizationType": "ilink_bot_token",
            "X-WECHAT-UIN": wxUin()
        },
        connect_timeout: 10,
        read_timeout: timeout || 15,
        responseType: "text"
    });
    var code = r && r.statusCode;
    if (!(code >= 200 && code < 300)) throw new Error("HTTP " + code + " " + String((r && r.content) || "").slice(0, 120));
    var txt = String((r && r.content) || "");
    if (!txt.trim()) throw new Error("空响应");
    return JSON.parse(txt);
}
async function firstWechatAccount() {
    var names = await indexList();
    for (var i = 0; i < names.length; i++) {
        var aj = await readJsonSafe(HUB + "accounts/" + names[i] + "/account.json", {});
        if (acctType(aj, null) === "wechat") return names[i];
    }
    return names.length ? names[0] : "";
}

var RUN_PATH = HUB + "run_state.json";
var __runQ = Promise.resolve();
async function markRunClear(names) {
    try {
        if (!names || !names.length) return;
        var tbl = await readJsonSafe(RUN_PATH, {});
        for (var i = 0; i < names.length; i++) tbl[names[i]] = 0;
        await writeJson(RUN_PATH, tbl);
    } catch (e) { }
}
function markRun(name, on) {
    __runQ = __runQ.then(async function () {
        try {
            var tbl = await readJsonSafe(RUN_PATH, {});
            tbl[name] = on ? Date.now() : 0;
            await writeJson(RUN_PATH, tbl);
        } catch (e) {}
    });
    return __runQ;
}

var TRASH_DIR = HUB + "accounts/.trash/";
var TRASH_IDX = TRASH_DIR + "index.json";
async function trashLoad() { var a = await readJsonSafe(TRASH_IDX, []); return Array.isArray(a) ? a : []; }
async function trashSave(a) { return await writeJson(TRASH_IDX, a); }

// 「磁盘上的目录」才是真相，索引只是缓存。
// 老版本删掉的账号可能只进了目录、没进索引（孤儿），索引里也可能留着已经被清掉的目录。
// 两边对不上，表现就是「回收站里看不到东西 / 列表和实际不符」。每次读列表时对一遍账。
// 返回 null 表示「没列出来」（终端不可用/命令失败），和「目录确实是空的」必须区分开：
// 对账第二步会拿这份列表之外的一切当「目录已不存在」剔掉，把失败当成空会把索引全清空。
async function trashListDirs() {
    var out = [];
    try {
        var r = await __termExec("ls -1 " + shq(HUB_PY + "accounts/.trash") + " 2>/dev/null");
        if (!r) return null;
        var ls = String((r && r.output) || "").split(String.fromCharCode(10));
        for (var i = 0; i < ls.length; i++) {
            var t = ls[i].trim();
            if (!t || t === "index.json") continue;
            out.push(t);
        }
    } catch (e) { return null; }
    return out;
}

async function trashReconcile() {
    var arr = await trashLoad();
    var seen = {};
    for (var i = 0; i < arr.length; i++) { if (arr[i] && arr[i].dir) seen[arr[i].dir] = 1; }
    var changed = false;
    // 1) 目录有、索引没有 → 补记录（名字和时间从目录名 <name>-<时间戳> 还原）
    var dirs = await trashListDirs();
    if (dirs === null) {
        // 列不出目录就什么都别做：既补不了，也不能往下剔（否则会把索引清空）
        await rlog("TRASH_LS_FAIL keep=" + arr.length);
        return arr;
    }
    for (var j = 0; j < dirs.length; j++) {
        var d = dirs[j];
        if (seen[d]) continue;
        var m = d.match(/-(\d+)$/);
        var ts = m ? Number(m[1]) : 0;
        var nm = m ? d.slice(0, d.length - m[0].length) : d;
        var aj = await readJsonSafe(TRASH_DIR + d + "/account.json", {});
        arr.push({ dir: d, name: nm, type: acctType(aj, null), deletedAt: ts, adopted: true });
        seen[d] = 1; changed = true;
    }
    // 2) 索引有、目录没了 → 剔掉，别留死条目
    var out = [];
    for (var k = 0; k < arr.length; k++) {
        var rec = arr[k];
        if (!rec || !rec.dir) continue;
        var ex = true;
        try { ex = await fsExists(TRASH_DIR + rec.dir); } catch (eEx) { ex = true; }
        if (ex) out.push(rec); else changed = true;
    }
    if (changed) {
        try { await trashSave(out); await rlog("TRASH_RECONCILE n=" + out.length); } catch (e) { }
    }
    return out;
}
async function softDelete(name, type, extra) {
    try { await Tools.Files.mkdir(TRASH_DIR); } catch (e) {}
    var dir = name + "-" + Date.now();
    var moved = false;
    // move 失败也可能不抛异常，只把 successful 置 false，所以两种都要看
    try {
        var mv1 = await Tools.Files.move(HUB + "accounts/" + name, TRASH_DIR + dir);
        moved = !(mv1 && mv1.successful === false);
    } catch (eM) { moved = false; }
    if (!moved) {
        try { await __termExec("mv " + shq("/storage/emulated/0/Download/Operit/bridge_hub/accounts/" + name) + " " + shq("/storage/emulated/0/Download/Operit/bridge_hub/accounts/.trash/" + dir)); moved = true; } catch (e2) { moved = false; }
    }
    // 最后以磁盘为准复核一次
    if (moved) { try { moved = await fsExists(TRASH_DIR + dir); } catch (e3) { } }
    if (!moved) return false;
    var arr = await trashLoad();
    var rec = { dir: dir, name: name, type: type, deletedAt: Date.now() };
    if (extra) { for (var k in extra) rec[k] = extra[k]; }
    arr.push(rec); await trashSave(arr);
    return true;
}

async function collectSeeds(cfg) {
    var seeds = {};
    var list = (cfg && cfg.accounts) || [];
    for (var i = 0; i < list.length; i++) {
        var a = list[i];
        if (!a || a.channel === "http") continue;
        seeds[a.name] = {
            account: await readFile(ap(a.name, "account.json")),
            binding: await readFile(ap(a.name, "binding.json")),
            sync: await readFile(ap(a.name, "sync_buf.txt"))
        };
    }
    return seeds;
}

async function handleTool(name, p) {
    var full = String(name || "");
    var short = full.indexOf(":") >= 0 ? full.split(":").pop() : full;
    p = p || {};
    try {
        if (short === "bridge_status") { var st = await statusSnapshot(); st.success = true; st.ver = VER; return st; }
        if (short === "bridge_clip") {
            var _t = String((p && p.text) || "");
            if (!_t) return { success: false, error: "空内容" };
            // 平台开放接口 System.setClipboardText（system.d.ts 有声明）。原来只走终端 cmd clipboard，
            // 多数系统根本没这条命令，于是点了复制没任何反应，还假报成功。
            try {
                var _S = (typeof Tools !== "undefined" && Tools && Tools.System) ? Tools.System : null;
                if (_S && typeof _S.setClipboardText === "function") {
                    await _S.setClipboardText(_t);
                    await rlog("CLIP_SET via=api len=" + _t.length);
                    return { success: true, via: "api" };
                }
                await rlog("CLIP_NO_API");
            } catch (eC) { await rlog("CLIP_API_ERR " + errText(eC)); }
            // 兜底：老的终端方案，只有极少数环境可用；失败要如实回报，不能再假成功
            try {
                var _b = b64bytes(Array.prototype.slice.call(new TextEncoder().encode(_t)));
                var _r = await __termExec("echo '" + _b + "' | base64 -d > /data/local/tmp/_clip.txt && cmd clipboard set-text $(cat /data/local/tmp/_clip.txt) 2>/dev/null; rm -f /data/local/tmp/_clip.txt");
                var _out = String((_r && _r.output) || "");
                if (!_r || /not found|Unknown|inaccessible|denied/i.test(_out)) {
                    await rlog("CLIP_TERM_FAIL " + _out.slice(0, 80));
                    return { success: false, error: "系统没有可用的剪贴板接口" };
                }
                return { success: true, via: "term" };
            } catch (e) { var __m = errText(e); if (__m.indexOf("executing") >= 0) __m = "目标对话正在执行中，请等空闲后再试"; return { success: false, error: __m }; }
        }
        /* @@DEV_BEGIN@@ */
        // 界面埋点：只在排障时开，生产包会被 build.py 整段剥掉（UI 那边调用是 try/catch 的，剥了不报错）。
        if (short === "bridge_uilog") {
            await rlog("UI " + String((p && p.msg) || "").slice(0, 200));
            return { success: true };
        }
        /* @@DEV_END@@ */
        if (short === "trash_list") {
            var tl = await trashReconcile();
            return { success: true, items: tl, accounts: (await statusSnapshot()).accounts };
        }
        if (short === "trash_restore") {
            var dirs = Array.isArray(p.dirs) ? p.dirs : String(p.dirs || "").split(",").filter(Boolean);
            if (!dirs.length) return { success: false, error: "请先勾选" };
            var ta = await trashReconcile(); var done = []; var renamed = [];
            for (var ti = 0; ti < ta.length; ti++) {
                var rec = ta[ti];
                if (dirs.indexOf(rec.dir) < 0) continue;
                var target = rec.name;
                var ex0 = false;
                try { ex0 = await fsExists(HUB + "accounts/" + target); } catch (eX0) { ex0 = false; }
                if (ex0) {
                    for (var n2 = 1; n2 < 100; n2++) {
                        target = rec.name + " (" + n2 + ")";
                        var ex1 = false;
                        try { ex1 = await fsExists(HUB + "accounts/" + target); } catch (eX1) { ex1 = false; }
                        if (!ex1) break;
                    }
                }
                var _mvR = false;
                try {
                    var _mvRes = await Tools.Files.move(TRASH_DIR + rec.dir, HUB + "accounts/" + target);
                    _mvR = !(_mvRes && _mvRes.successful === false);
                } catch (eR) { _mvR = false; }
                if (!_mvR) {
                    try { await __termExec("mv " + shq("/storage/emulated/0/Download/Operit/bridge_hub/accounts/.trash/" + rec.dir) + " " + shq("/storage/emulated/0/Download/Operit/bridge_hub/accounts/" + target)); _mvR = true; } catch (eR2) { _mvR = false; }
                }
                if (_mvR) { try { _mvR = await fsExists(HUB + "accounts/" + target); } catch (eR3) { } }
                // 目录没真移过去就不能继续改 account.json / 索引，否则账号会变成空壳，
                // 而且下面会把回收站记录 splice 掉，等于数据永久丢失。
                if (!_mvR) { await rlog("TRASH_RESTORE_MOVE_FAIL " + rec.dir + " -> " + target); continue; }
                try {
                    var aj9 = await readJsonSafe(ap(target, "account.json"), {});
                    if (aj9 && typeof aj9 === "object") { aj9.name = target; await writeJson(ap(target, "account.json"), aj9); }
                } catch (eN) { }
                var ix9 = await indexList(); if (ix9.indexOf(target) < 0) { ix9.push(target); await setIndex(ix9); }
                var patch9 = { channel: cfgChannel(rec.type || "wechat"), enabled: true };
                if (rec.chatId) patch9.chatId = rec.chatId;
                if (rec.port) patch9.port = rec.port;
                await putCfg(target, patch9);
                ta.splice(ti, 1); ti--;
                done.push(target);
                if (target !== rec.name) renamed.push(rec.name + " → " + target);
            }
            await trashSave(ta);
            void reload();
            return { success: done.length > 0, restored: done, renamed: renamed, items: ta, accounts: (await statusSnapshot()).accounts };
        }
        if (short === "trash_purge") {
            var dirs2 = Array.isArray(p.dirs) ? p.dirs : String(p.dirs || "").split(",").filter(Boolean);
            if (!dirs2.length) return { success: false, error: "请先勾选" };
            var tb = await trashReconcile(); var left = []; var gone = [];
            for (var tj = 0; tj < tb.length; tj++) {
                var r2 = tb[tj];
                if (dirs2.indexOf(r2.dir) < 0) { left.push(r2); continue; }
                // 别叫 full：函数开头那个 full 是工具全名，var 会把它覆盖掉（潜在地雷）。
                var _tpDir = "/storage/emulated/0/Download/Operit/bridge_hub/accounts/.trash/" + r2.dir;
                // [fix] 删除失败也把记录从索引里删掉，会留下永远看不到、也删不掉的孤儿目录
                var _delOk = false;
                try { await Tools.Files.deleteFile(_tpDir, true); _delOk = true; } catch (e1) {
                    try { await Tools.Files.deleteFile(_tpDir); _delOk = true; } catch (e2) {
                        try { await __termExec("rm -rf " + shq(_tpDir)); } catch (e3) { }
                    }
                }
                try { _delOk = !(await fsExists(_tpDir)); } catch (e4) { }
                if (!_delOk) { left.push(r2); continue; }
                gone.push(r2.name);
            }
            await trashSave(left);
            return { success: true, purged: gone, items: left };
        }
        if (short === "bridge_log") {
            var actL = String(p.action || "");
            if (actL === "clear") {
                // [fix] 先清缓冲再写文件，否则清完 800ms 内旧缓冲又会被刷回去
                try { __logBuf = []; __logBytes = 0; } catch (eB) { }
                try { await writeFile(HUB + "rt.log", ""); } catch (eL) { }
                state.logLines = [];
                return { success: true, cleared: true };
            }
            return { success: false, error: "unknown action" };
        }

        if (short === "bridge_accounts") {
            var action = String(p.action || "list");
            var nm = String(p.account || "");
            var type = String(p.type || "wechat");
            if (action === "add") {
                if (!nm) return { success: false, error: "缺少 account" };
                // 未知类型以前会顺着 cfgChannel 的兜底静默变成微信账号，看着建成功了、
                // 实际接的是另一条通道的协议。这里直接拒，并告诉对方可用哪些。
                if (!Object.prototype.hasOwnProperty.call(CHANNELS, type)) {
                    var _okTypes = [];
                    for (var _tk in CHANNELS) {
                        if (Object.prototype.hasOwnProperty.call(CHANNELS, _tk)) _okTypes.push(CHANNELS[_tk].type);
                    }
                    return { success: false, error: "未知通道类型：" + type + "（可用：" + _okTypes.join(" / ") + "）" };
                }
                var _exist = await readJsonSafe(ap(nm, "account.json"), null);
                if (_exist) return { success: false, error: "账号已存在：" + nm };
                var _existBind = await readJsonSafe(ap(nm, "binding.json"), null);
                if (_existBind) return { success: false, error: "账号目录已存在：" + nm };
                var usePort = 0;
                if (type === "public") {
                    var used0 = {};
                    var cfgs0 = normalize(await loadJson(CFG_PATH, DEFAULT_CFG));
                    for (var u0 = 0; u0 < cfgs0.accounts.length; u0++) { var pp0 = Number(cfgs0.accounts[u0].port || 0); if (pp0) used0[pp0] = 1; }
                    usePort = 8789; while (used0[usePort]) usePort++;
                }
                await writeJson(ap(nm, "account.json"), { type: type, createdAt: Date.now(), port: usePort });
                await writeJson(ap(nm, "binding.json"), { chatId: "", chatTitle: "", enabled: true });
                var ix = await indexList(); if (ix.indexOf(nm) < 0) ix.push(nm);
                await setIndex(ix);
                var patch0 = { channel: cfgChannel(type), enabled: true };
                if (usePort) { patch0.port = usePort; patch0.baseUrl = "http://127.0.0.1:" + usePort; }
                await putCfg(nm, patch0);
                void reload();
                var st2 = await statusSnapshot(); st2.success = true; return st2;
            }
            if (action === "remove") {
                // [fix] 顺序原来是「先摘索引 → 删配置 → 停账号 → 最后才移目录」，
                // 两个问题：① cfgOf 在 rmCfg 之后调用，读到的已经是空配置，
                // 回收站记录丢掉 chatId / port；② 移目录一旦失败，索引和配置都没了，
                // 目录却还躺在 accounts 下，变成谁也管不到的孤儿账号。
                // 现在改成「先移目录，移成功才摘索引删配置」，失败就整体中止。
                var _aj = await readJsonSafe(ap(nm, "account.json"), {});
                var _ce = await cfgOf(nm);
                var _sd = await softDelete(nm, acctType(_aj, _ce), { chatId: (_ce && _ce.chatId) || "", port: (_ce && _ce.port) || 0 });
                if (!_sd) return { success: false, error: "删除失败：目录没有移进回收站，账号保持原样" };
                await stopOne(nm);
                var ix2 = await indexList(); var o = [];
                for (var i = 0; i < ix2.length; i++) if (ix2[i] !== nm) o.push(ix2[i]);
                await setIndex(o); await rmCfg(nm);
                void reload();
                var st3 = await statusSnapshot(); st3.success = true; return st3;
            }
            if (action === "rename") {
                var nn = String(p.new_name || "");
                if (!nn) return { success: false, error: "缺少 new_name" };
                var _dup = await readJsonSafe(ap(nn, "account.json"), null);
                if (_dup) return { success: false, error: "目标账号已存在：" + nn };
                // [fix] 原先是「先改索引 → 再 mv → 失败就 return」，mv 失败时索引已经
                // 指向新名字、目录还在旧名字，账号当场失联且回不去。
                // 现在改成「先 mv → 核对 → 成功后才改索引和配置」。
                var _mvOk = false;
                try {
                    // [fix] 这里原来写的是 `cd /sdcard/... && mv`：① 用户明确要求不要 cd
                    // （挂载点上 cd 偶发卡死）；② proot 里 /sdcard 不一定可用，路径还有中文
                    // 转义风险。改成两个绝对路径，和 softDelete / trash_restore 保持一致。
                    await __termExec("mv " + shq("/storage/emulated/0/Download/Operit/bridge_hub/accounts/" + nm)
                        + " " + shq("/storage/emulated/0/Download/Operit/bridge_hub/accounts/" + nn));
                    try { _mvOk = await fsExists(HUB + "accounts/" + nn); } catch (eX) { _mvOk = false; }
                } catch (e) { _mvOk = false; }
                if (!_mvOk) return { success: false, error: "重命名失败：目录没有移动成功" };
                var ce0 = await cfgOf(nm);
                var keep = { channel: (ce0 && ce0.channel) || "wechat", enabled: !(ce0 && ce0.enabled === false) };
                if (ce0 && ce0.chatId) keep.chatId = ce0.chatId;
                if (ce0 && ce0.port) keep.port = ce0.port;
                if (ce0 && ce0.token) keep.token = ce0.token;
                if (ce0 && ce0.baseUrl) keep.baseUrl = ce0.baseUrl;
                await stopOne(nm); await rmCfg(nm); await putCfg(nn, keep);
                var ix3 = await indexList();
                for (var q = 0; q < ix3.length; q++) if (ix3[q] === nm) ix3[q] = nn;
                await setIndex(ix3);
                void reload();
                var st4 = await statusSnapshot(); st4.success = true; return st4;
            }
            if (action === "enable" || action === "disable") {
                var bj = await readJsonSafe(ap(nm, "binding.json"), {});
                bj.enabled = action === "enable";
                await writeJson(ap(nm, "binding.json"), bj);
                await putCfg(nm, { enabled: bj.enabled });
                if (bj.enabled) await startOne(nm); else await stopOne(nm);
                var st5 = await statusSnapshot(); st5.success = true; return st5;
            }
            var st6 = await statusSnapshot(); st6.success = true; return st6;
        }

        if (short === "bridge_bind") {
            var ac = String(p.account || "");
            var cid = String(p.chat_id || "");
            var title = String(p.chat_title || "");
            // peer 有值 = 给这个私聊发送者单独绑一个对话，不动群聊主对话，也不用重启账号
            var peerId = String(p.peer || "");
            // group 有值 = 给这个群单独绑一个对话
            var groupId = String(p.group || "");
            if (groupId) {
                var mg = await __qgLoad(ac);
                if (cid) {
                    mg[groupId] = { chatId: cid, title: title || ("QQ " + ac + " 群"), at: Date.now() };
                    await rlog("QG_BIND " + ac + " g=" + groupId + " chat=" + cid);
                } else {
                    delete mg[groupId];
                    await rlog("QG_UNBIND " + ac + " g=" + groupId);
                }
                await __qgPersist(ac);
                var stg = await statusSnapshot(); stg.success = true; return stg;
            }
            if (peerId) {
                var mc = await __c2cLoad(ac);
                if (cid) {
                    mc[peerId] = { chatId: cid, title: title || ("QQ " + ac + " 私聊"), at: Date.now() };
                    await rlog("C2C_BIND " + ac + " from=" + peerId + " chat=" + cid);
                } else {
                    delete mc[peerId];
                    await rlog("C2C_UNBIND " + ac + " from=" + peerId);
                }
                await __c2cPersist(ac);
                var stcb = await statusSnapshot(); stcb.success = true; return stcb;
            }
            await writeJson(ap(ac, "binding.json"), { chatId: cid, chatTitle: title, enabled: true });
            await putCfg(ac, { chatId: cid });
            await stopOne(ac); await startOne(ac);
            var stb = await statusSnapshot(); stb.success = true; return stb;
        }
        // 界面上的「移除」：把某个会话从列表里收起来，不动已绑的对话、也不删账号。
        // 它下次发消息（且过了白名单）会自动回到列表里。key 形如 c2c:<openid> / group:<gid>。
        if (short === "bridge_session_hide") {
            var acH = String(p.account || "");
            var keyH = String(p.key || "");
            var onH = (p.hide === undefined) ? true : !!p.hide;
            if (!acH || !keyH) return { success: false, error: "account 和 key 都要填" };
            await __hideSession(acH, keyH, onH);
            var stH = await statusSnapshot(); stH.success = true; return stH;
        }
        if (short === "bridge_unbind") {
            var ac2 = String(p.account || "");
            await stopOne(ac2);
            var bj2 = await readJsonSafe(ap(ac2, "binding.json"), {});
            bj2.chatId = ""; bj2.chatTitle = "";
            await writeJson(ap(ac2, "binding.json"), bj2);
            await putCfg(ac2, { chatId: "" });
            // rebuild=true：不等对方下一条消息，立刻按当前 charSel 建一个对话绑上，
            // 再把账号拉起来。三个通道共用同一条路径，语义一致。
            var _rb = (p.rebuild === true || p.rebuild === "true");
            var _newId = "";
            if (_rb) {
                // 全清放在这里而不是解绑那一步：「解绑」在界面上就是「断开默认对话」，
                // 顺手清掉所有会话绑定会让一次误点重置掉全部上下文。
                // 真正需要全清的是「重新建对话」—— 它本来就是要让每个会话重开。
                await __clearChatMaps(ac2);
                try {
                    var _crb = await __newChat(ac2);
                    _newId = String((_crb && _crb.chatId) || "");
                } catch (eR) { await rlog("REBUILD_ERR " + ac2 + " " + errText(eR)); }
                if (_newId) {
                    var _ce2 = liveCfg(ac2) || {};
                    var _tt = chLabel(_ce2.channel) + " " + ac2;
                    try { await Tools.Chat.updateTitle(_newId, _tt); } catch (eT2) { }
                    await writeJson(ap(ac2, "binding.json"), { chatId: _newId, chatTitle: _tt, enabled: true });
                    try { await putCfg(ac2, { chatId: _newId }); } catch (eP2) { }
                    state.chatFix = state.chatFix || {};
                    state.chatFix[ac2] = _newId;
                    await rlog("REBUILD_OK " + ac2 + " chat=" + _newId.slice(0, 8) + " sel=" + String(_ce2.charSel || "-"));
                } else {
                    await rlog("REBUILD_NO_ID " + ac2);
                }
                // 不 await：微信/飞书的启动要连网，等它会让界面这次调用超时。
                void startOne(ac2);
            }
            var stu = await statusSnapshot(); stu.success = true;
            if (_rb) { stu.rebuilt = !!_newId; stu.chatId = _newId; }
            return stu;
        }
        if (short === "bridge_config") {
            var ac3 = String(p.account || "");
            var raw = p.config;
            var obj = {};
            if (typeof raw === "string") { try { obj = JSON.parse(raw); } catch (e) { return { success: false, error: "config JSON 解析失败" }; } }
            else if (raw && typeof raw === "object") obj = raw;
            var cur = await readJsonSafe(ap(ac3, "account.json"), {});
            for (var kk in obj) cur[kk] = obj[kk];
            // [fix] 端口必须在写盘之前校验。原来是「先写 account.json、再校验」：
            // 非法值（空串 / 字母 / 80）已经存进去了，只是没同步到 rt_config，
            // 界面显示一个网关根本没用上的端口，重启后还是错的。
            if (obj.port !== undefined) {
                var _pnV = Number(obj.port);
                if (!(_pnV >= 1024 && _pnV <= 65535)) {
                    await rlog("PORT_INVALID " + ac3 + " " + String(obj.port));
                    return { success: false, error: "端口需在 1024-65535 之间" };
                }
                cur.port = _pnV;
            }
            // [fix] 写盘失败必须让界面知道：原来忽略返回值，account.json 没写进去，
            // 下面的 putCfg 却把新值写进了 rt_config，两处不一致，重启后配置又变回去。
            if (!(await writeJson(ap(ac3, "account.json"), cur))) {
                await rlog("ACC_WRITE_FAIL " + ac3);
                return { success: false, error: "账号配置写入失败，请重试" };
            }
            var patch = {};
            // 旧 account.json 里若已经存了非法端口，也不能把它同步进 rt_config。
            if (cur.port) {
                var _pn2 = Number(cur.port);
                if (_pn2 >= 1024 && _pn2 <= 65535) patch.port = _pn2;
                else await rlog("PORT_INVALID_OLD " + ac3 + " " + String(cur.port));
            }
            if (cur.baseUrl) patch.baseUrl = cur.baseUrl;
            // [fix] 原来是 if (cur.token)：令牌被清成空串时这个条件为假，
            // patch 里根本不放 token，rt_config 保留旧密钥，于是「界面上令牌清空了、
            // 网关还在用旧的」。改成只要字段存在就同步（空串也同步）。
            if (cur.token !== undefined) patch.token = String(cur.token || "");
            if (cur.type) patch.channel = cfgChannel(cur.type);
            if (cur.allowPublic !== undefined) patch.allowPublic = !!cur.allowPublic;
            if (cur.expose !== undefined) {
                var _ex = String(cur.expose || "").toLowerCase();
                patch.expose = (_ex === "lan" || _ex === "public") ? _ex : "local";
                patch.allowPublic = (patch.expose === "public");
            }
            if (cur.waifuSplit !== undefined) patch.waifuSplit = !!cur.waifuSplit;
            // 角色卡 / 角色组：空串表示不绑定，新建对话时按这个值注入 input
            if (cur.charSel !== undefined) patch.charSel = String(cur.charSel || "").trim();
            // 通道标记：默认开 —— 消息末尾带一行 [QQ qq-1]，模型能分清是哪条通道来的；
            // 关掉就只把原始正文交给对话。这个值每轮注入时现读，改完立刻生效，不用重启账号。
            if (cur.chanTag !== undefined) patch.chanTag = !!cur.chanTag;
            // 标记里具体显示哪几段：通道 / 账号名 / 群聊私聊 / 对方 ID。默认除了对方 ID 全开。
            if (cur.tagChan !== undefined) patch.tagChan = !!cur.tagChan;
            if (cur.tagAcc !== undefined) patch.tagAcc = !!cur.tagAcc;
            if (cur.tagScene !== undefined) patch.tagScene = !!cur.tagScene;
            // 自定义后缀：去换行、限长，避免一行标记把正文顶开或撑出几百字。
            // 它和 chanTag 一样是每轮注入时现读的，改完立刻生效，不用重启账号。
            if (cur.tagSuffix !== undefined) {
                patch.tagSuffix = String(cur.tagSuffix || "").replace(/[\r\n]+/g, " ").trim().slice(0, 60);
            }
            if (cur.tagId !== undefined) patch.tagId = !!cur.tagId;
            // [新增] 附件等待窗口：界面按档位下发毫秒数，这里再钳一次。
            if (cur.attachWaitMs !== undefined) {
                var _awV = Number(cur.attachWaitMs);
                if (!(_awV > 0)) _awV = ATT_HOLD_MS;
                if (_awV < 1000) _awV = 1000;
                if (_awV > 30000) _awV = 30000;
                patch.attachWaitMs = _awV;
            }
            // [新增] 群消息的两道闸门：只认管理员 / 只认 @
            if (cur.qqAtOnly !== undefined) patch.qqAtOnly = !!cur.qqAtOnly;
            if (cur.qqAdminOnly !== undefined) patch.qqAdminOnly = !!cur.qqAdminOnly;
            // [新增] 白名单：只处理名单里这些 openid 发来的消息。
            // 注意：开关打开 + 名单为空 = 谁都不放行（不是「不限制」）。
            if (cur.qqAllow !== undefined) {
                var _al = [];
                if (Array.isArray(cur.qqAllow)) {
                    for (var _ai2 = 0; _ai2 < cur.qqAllow.length && _al.length < 200; _ai2++) {
                        var _as = String(cur.qqAllow[_ai2] || "").trim().slice(0, 64);
                        if (_as && _al.indexOf(_as) < 0) _al.push(_as);
                    }
                }
                patch.qqAllow = _al;
            }
            if (cur.qqAllowOn !== undefined) patch.qqAllowOn = !!cur.qqAllowOn;
            await putCfg(ac3, patch);
            // 网关重启是慢活（杀进程 + 等端口释放 + 重新拉起），丢到后台做，界面立刻能点
            if (patch.port || patch.allowPublic !== undefined || patch.expose !== undefined || patch.token !== undefined) { await scheduleGwApply("cfg"); }
            // expose 只影响网关监听，账号本身不用重启；这几个值都是账号运行时读的，必须重启账号。
            // [fix] 这里全部用 obj（本次请求真正下发的字段）判断，不能用 cur。
            // cur 是 account.json 里已有的内容：字段一旦存进去就永远「不是 undefined」，
            // 于是改任何一项（哪怕只改端口、只改一个实时读取的开关）都会把账号重启一遍，
            // 表现是「随便点一下设置，QQ 就断开重连几秒」。waifuSplit 之前就是漏写成 cur 的。
            if (obj.waifuSplit !== undefined || obj.attachWaitMs !== undefined
                || obj.qqAtOnly !== undefined || obj.qqAdminOnly !== undefined
                || obj.qqAllow !== undefined || obj.qqAllowOn !== undefined) {
                var _acR = ac3;
                Promise.resolve().then(function () { return stopOne(_acR); })
                    .then(function () { return startOne(_acR); })
                    .catch(function (eRs) { return rlog("CFG_RESTART_ERR " + _acR + " " + errText(eRs)); });
            }
            var stc = await statusSnapshot(); stc.success = true; return stc;
        }
        if (short === "bridge_public_cfg") {
            var pc = await readJsonSafe(HUB + "public/config.json", { allowedChats: [], denyByDefault: false, publicInstances: [] });
            if (String(p.action || "get") === "set") {
                if (!Array.isArray(pc.allowedChats)) pc.allowedChats = [];
                if (p.allow_chat) { if (pc.allowedChats.indexOf(String(p.allow_chat)) < 0) pc.allowedChats.push(String(p.allow_chat)); }
                if (p.remove_chat) { var na = []; for (var z = 0; z < pc.allowedChats.length; z++) if (pc.allowedChats[z] !== String(p.remove_chat)) na.push(pc.allowedChats[z]); pc.allowedChats = na; }
                if (p.clear_allowed) pc.allowedChats = [];
                await writeJson(HUB + "public/config.json", pc);
            }
            return { success: true, allowedChats: pc.allowedChats || [] };
        }
        if (short === "bridge_token") {
            var ac4 = String(p.account || "");
            var ce4 = await cfgOf(ac4);
            var aj4 = await readJsonSafe(ap(ac4, "account.json"), {});
            var isPub4 = (ce4 && ce4.channel === "http") || aj4.type === "public";
            if (!isPub4) return { success: false, error: "只有「公开接口」账号需要密钥，微信账号不需要" };
            var cur2 = await readJsonSafe(ap(ac4, "account.json"), {});
            if (p.clear) {
                cur2.token = ""; cur2.accessToken = "";
                await writeJson(ap(ac4, "account.json"), cur2);
                await putCfg(ac4, { token: "" });
                // 没有密钥就不能对外：档位一并降回本机，否则界面显示「公网」、网关其实只绑回环，状态看着对实际不对
                var _ce5 = await cfgOf(ac4);
                if (_ce5 && gwExposeOf(_ce5) !== "local") {
                    await putCfg(ac4, { expose: "local", allowPublic: false });
                    await rlog("TOKEN_CLEAR_FORCE_LOCAL " + ac4);
                }
                await scheduleGwApply("token-clear");
                return { success: true, token: "", expose: "local" };
            }
            var hex = "0123456789abcdef", key = "sk-";
            for (var z2 = 0; z2 < 48; z2++) key += hex.charAt(Math.floor(Math.random() * 16));
            cur2.token = key; if (!cur2.type) cur2.type = "public";
            if (!(await writeJson(ap(ac4, "account.json"), cur2))) {
                await rlog("ACC_WRITE_FAIL token " + ac4);
                return { success: false, error: "新密钥写入失败，请重试" };
            }
            await putCfg(ac4, { token: key });
            await scheduleGwApply("token-new");
            return { success: true, account: ac4, token: key };
        }
        if (short === "bridge_list_chats") {
            try {
                var lr = await Tools.Chat.listChats();
                var arr = (lr && (lr.chats || lr.items || lr.list)) || (Array.isArray(lr) ? lr : []);
                var out = [];
                for (var i2 = 0; i2 < arr.length; i2++) {
                    var c2 = arr[i2] || {};
                    out.push({ id: c2.chatId || c2.id || "", title: c2.title || c2.name || "(未命名)" });
                }
                return { success: true, chats: out };
            } catch (e) { return { success: false, error: errText(e), chats: [] }; }
        }
        if (short === "bridge_poll") {
            // 字段不能叫 accounts：界面用「回包里有 accounts」判断这是不是状态快照，
            // 一撞名就把整页状态覆盖成这个只读回包，页面当场空掉。
            var one = String(p.account || "");
            var rows = [];
            for (var nm2 in state.msgs) {
                if (one && nm2 !== one) continue;
                rows.push({ name: nm2, messages: state.msgs[nm2].slice(-12) });
            }
            return { success: true, list: rows };
        }
        if (short === "bridge_qr") {
            return await genQr(p.text || "");
        }
        if (short === "bridge_test") {
            var ac5 = String(p.account || "");
            var cfg5 = normalize(await loadJson(CFG_PATH, DEFAULT_CFG));
            var ce5 = null;
            for (var i5 = 0; i5 < cfg5.accounts.length; i5++) if (cfg5.accounts[i5].name === ac5) { ce5 = cfg5.accounts[i5]; break; }
            if (!ce5) return { success: false, error: "账号不存在" };
            var steps = [];
            steps.push({ name: "账号配置", ok: true, detail: ce5.channel });
            var bj5 = await readJsonSafe(ap(ac5, "binding.json"), {});
            var cid5 = ce5.chatId || bj5.chatId || "";
            steps.push({ name: "对话绑定", ok: !!cid5, detail: cid5 || "未绑定" });
            if (!cid5) return { success: true, ok: false, detail: "未绑定对话", steps: steps };
            // [fix] 自检必须和对话队列互斥。process() 是按对话串行的：
            // 如果 AI 正在这个对话里处理某一轮，同时又调用了「对同一个账号」的自检，
            // 这个自检就会排在「它自己那一轮」后面等，而那一轮又卡在等自检返回 ——
            // 两边互等，整条链死锁，只能手动停止对话才解开。
            // 队列非空就说明这个对话正被占用，直接拒绝，别让自己等自己。
            if (chatQueues[cid5]) {
                steps.push({ name: "对话占用", ok: false, detail: "正在处理上一轮" });
                return { success: false, ok: false, detail: "该账号的对话正在处理上一轮消息，自检会和它自己抢同一个对话，等空闲再试", steps: steps };
            }
            var t0 = Date.now();
            var _sAtts = [];
            var _q = "桥接自检：收到请回复 ok";
            if (p.attach) {
                var _ap = String(p.attach);
                var _an = _ap.substring(_ap.lastIndexOf("/") + 1);
                var _satt = await __mkAttach(_ap, _an, __mimeOf(_ap, ""), cid5);
                if (_satt) _sAtts.push(_satt);
                steps.push({ name: "附件", ok: !!_satt, detail: _satt ? (_satt.fileName + " " + _satt.fileSize + "B " + _satt.mimeType) : "构造失败" });
                _q = "这张图里是什么？";
            }
            // 走真实 process 链路，确认标签位置处理生效
            // 再兜一层超时：万一排到了别的长任务后面，也不能把这次工具调用挂死在这里。
            var rep = await Promise.race([
                process(ac5, "selftest", "selftest", "selftest-" + Date.now(), _q, cid5, _sAtts, ""),
                sleep(120000).then(function () { return "__SELFTEST_TIMEOUT__"; })
            ]);
            if (rep === "__SELFTEST_TIMEOUT__") {
                steps.push({ name: "AI 回复", ok: false, detail: "超过 120 秒没有返回" });
                return { success: false, ok: false, detail: "自检超时：对话一直没空出来", steps: steps };
            }
            steps.push({ name: "AI 回复", ok: !!rep, detail: (Date.now() - t0) + "ms, " + String(rep || "").length + " 字" });
            return { success: true, ok: !!rep, detail: rep ? ("已通，用时 " + (Date.now() - t0) + "ms") : "无回复", steps: steps, reply: rep || "" };
        }
        if (short === "bridge_wechat_import") {
            var ac6 = String(p.account || "");
            var aj6 = await readJsonSafe(ap(ac6, "account.json"), {});
            var tok = aj6.wechatToken || aj6.token || aj6.accessToken || "";
            if (!tok) return { success: false, error: "account.json 里没有 token" };
            await putCfg(ac6, { channel: "wechat" });
            state.seeds = await collectSeeds(normalize(await loadJson(CFG_PATH, DEFAULT_CFG)));
            await stopOne(ac6); await startOne(ac6);
            return { success: true, account: ac6, token: String(tok).slice(0, 6) + "…" };
        }
        if (short === "setup_bridge") {
            var qid = String(p.qrcode_id || "");
            var accName = String(p.account || "") || await firstWechatAccount();
            if (!accName) return { success: false, step: "error", error: "没有微信账号，请先新增一个 wechat 账号" };
            if (!qid) {
                try {
                    await rlog("QR_REQUEST acc=" + accName);
                    var q = await wxApi("ilink/bot/get_bot_qrcode?bot_type=3", "", 12);
                    var qurl = q.qrcode_img_content || q.qrcode || "";
                    var qqid = q.qrcode || "";
                    await rlog("QR_OK id=" + String(qqid).slice(0, 8) + " urlLen=" + String(qurl).length);
                    void qrWatchLoop(accName, qqid);
                    return { success: true, step: "get_qrcode", qrcode_url: qurl, qrcode_id: qqid, account: accName, instruction: "扫码后带 qrcode_id 再次调用" };
                } catch (e) {
                    await rlog("QR_ERR " + errText(e));
                    return { success: false, step: "error", error: errText(e) };
                }
            }
            try {
                var stq = null;
                var __dl = Date.now() + Number(p.wait_ms || 0);
                do {
                    stq = await wxApi("ilink/bot/get_qrcode_status?qrcode=" + encodeURIComponent(qid), "", 20);
                    if (stq && (stq.status === "confirmed" || stq.status === "expired")) break;
                    if (!p.wait_ms) break;
                    await sleep(1000);
                } while (Date.now() < __dl);
                if (stq.status === "confirmed") {
                    if (!stq.bot_token) return { success: false, step: "error", error: "登录确认但未返回 bot_token" };
                    var accPath = ap(accName, "account.json");
                    var curAcc = await readJsonSafe(accPath, { type: "wechat" });
                    curAcc.type = "wechat";
                    curAcc.token = stq.bot_token;
                    curAcc.baseUrl = stq.baseurl || "https://ilinkai.weixin.qq.com";
                    curAcc.wechatAccountId = stq.ilink_bot_id || "";
                    curAcc.wechatUserId = stq.ilink_user_id || "";
                    curAcc.savedAt = new Date().toISOString();
                    await writeJson(accPath, curAcc);
                    await putCfg(accName, { channel: "wechat" });
                    await rlog("QR_CONFIRMED acc=" + accName + " tokenLen=" + String(stq.bot_token).length);
                    await stopOne(accName);
                    await startOne(accName);
                    return { success: true, step: "confirmed", logged_in: true, account: accName, token: String(stq.bot_token).slice(0, 6) + "…" };
                }
                if (stq.status === "expired") return { success: true, step: "expired", message: "二维码已过期，请重新获取" };
                return { success: true, step: "waiting", message: "等待扫码确认", status: stq.status || "" };
            } catch (e) {
                return { success: true, step: "waiting", message: "等待扫码（本轮超时，继续轮询）" };
            }
        }
        if (short === "bridge_roles") {
            // 列出「角色卡 / 角色组」，供界面下拉选择，也方便 AI 直接查有哪些可绑。
            // 数据来自 com.operit.character_cards（官方 qqbot 也是调这两个方法）。
            try {
                if (typeof ToolPkg === "undefined" || !ToolPkg || typeof ToolPkg.callDependency !== "function") {
                    return { success: false, error: "平台没有 callDependency，读不到角色卡" };
                }
                var cards = await ToolPkg.callDependency("com.operit.character_cards", "character.list", {});
                var groups = await ToolPkg.callDependency("com.operit.character_cards", "group.list", {});
                var roles = [];
                for (var rc = 0; rc < (cards || []).length; rc++) {
                    if (!cards[rc] || !cards[rc].id) continue;
                    roles.push({ selection: "card:" + cards[rc].id, name: String(cards[rc].name || cards[rc].id), kind: "card" });
                }
                for (var rg = 0; rg < (groups || []).length; rg++) {
                    if (!groups[rg] || !groups[rg].id) continue;
                    roles.push({ selection: "group:" + groups[rg].id, name: String(groups[rg].name || groups[rg].id) + "（角色组）", kind: "group" });
                }
                return { success: true, count: roles.length, roles: roles };
            } catch (eR) {
                return { success: false, error: "读角色卡失败：" + errText(eR) };
            }
        }
        if (short === "bridge_send_file") {
            // 主动推送文件。以前只能靠回复里写 [[file:路径]] 这个约定，模型得先被告知才有戏；
            // 做成工具后由描述自报能力，AI 判断「该把文件给对方」时自己就会调。
            var pF = String(p.path || p.file || "").trim();
            if (!pF) return { success: false, error: "缺 path（要发的文件绝对路径）" };
            if (pF.charAt(0) !== "/") return { success: false, error: "path 必须是绝对路径，例如 /storage/emulated/0/Download/a.png" };
            var cfg6 = normalize(await loadJson(CFG_PATH, DEFAULT_CFG));
            var nm6 = String(p.account || "").trim();
            var ce6 = null;
            var list6 = cfg6.accounts || [];
            if (nm6) {
                for (var i6 = 0; i6 < list6.length; i6++) if (list6[i6].name === nm6) { ce6 = list6[i6]; break; }
                if (!ce6) return { success: false, error: "账号不存在：" + nm6 };
            } else {
                // 没点名就挑「最近收到过消息」的那个，再看它在不在跑。
                var bestS = null, bestAtS = -1;
                for (var i7 = 0; i7 < list6.length; i7++) {
                    var lp7 = await readJsonSafe(ap(list6[i7].name, "last_peer.json"), {});
                    var at7 = Number(lp7.at || 0);
                    if (at7 > bestAtS) { bestAtS = at7; bestS = list6[i7]; }
                }
                ce6 = bestS;
                if (!ce6) return { success: false, error: "还没有账号，先去「通道」里建一个" };
            }
            // [fix] state.accounts 里装的是「槽位」{ cfg, runtime }，不是账号对象本身。
            // 之前按 slot.name 找，永远匹配不上，于是每次都退化成用配置副本发：
            // QQ 能扛（现取 token），微信直接拿不到 token（token 在 account.json 里）。
            // 现在按 slot.cfg.name 认槽位，取 slot.runtime 这个带缓存的活对象。
            var rt6 = null;
            var live6 = state.accounts || [];
            for (var i8 = 0; i8 < live6.length; i8++) {
                var s8 = live6[i8];
                if (s8 && s8.cfg && s8.cfg.name === ce6.name && s8.runtime) { rt6 = s8.runtime; break; }
            }
            if (!rt6) {
                // QQ 只靠 appId/appSecret 就能发，没在跑也认；微信/飞书的 token 在运行时里，硬发只会白报错。
                if (ce6.channel === "qq") rt6 = ce6;
                else return { success: false, error: "账号 " + ce6.name + " 没在运行，先去「通道」里把它启动起来" };
            }
            var lp6 = await readJsonSafe(ap(ce6.name, "last_peer.json"), {});
            var scene6 = String(p.scene || lp6.scene || "c2c");
            // 飞书的「收件人」是 chat_id（oc_xxx），私聊和群都一样，fsSendChat 用的是
            // receive_id_type=chat_id。last_peer.json 里存的就是这个 chat（不是 from，
            // from 是 open_id）。别的通道仍然按 私聊=from / 群=group 取。
            var _isFs6 = (ce6.channel === "feishu");
            var to6 = String(p.to || (_isFs6
                ? (lp6.chat || lp6.from || lp6.group || "")
                : (scene6 === "c2c" ? (lp6.from || "") : (lp6.group || ""))) || "");
            if (!to6) return { success: false, error: "不知道发给谁：这个账号还没收到过消息，用 to 指定 " + (_isFs6 ? "chat_id" : "openid / 群号") };
            var fn6 = String(pF).split("/").pop();
            var ok6 = false;
            try {
                if (ce6.channel === "qq") ok6 = await __qqSendFile(ce6.name, rt6, scene6, to6, pF, "", 1);
                else if (ce6.channel === "wechat") ok6 = await __wxSendFile(rt6, to6, String(lp6.ctx || ""), pF);
                else if (ce6.channel === "feishu") ok6 = await __fsSendFile(rt6, pF, String(lp6.msgId || ""), to6, scene6);
                else return { success: false, error: "这个通道不支持主动发文件（" + ce6.channel + "）：公开接口是请求-响应式的，没有「发过去」这一端" };
            } catch (e6) { await rlog("TOOL_FILE_EX " + ce6.name + " " + errText(e6)); return { success: false, error: errText(e6) }; }
            await rlog((ok6 ? "TOOL_FILE_SENT " : "TOOL_FILE_FAIL ") + ce6.name + " " + fn6 + " scene=" + scene6);
            if (!ok6) return { success: false, error: "发送失败：" + fn6 + "（rt.log 里看 QQ_FILE_* / WX_ 记录）" };
            return { success: true, account: ce6.name, scene: scene6, to: to6, file: fn6 };
        }
        return { success: false, error: "unknown tool: " + short };
    } catch (e) { var __m = errText(e); if (__m.indexOf("executing") >= 0) __m = "目标对话正在执行中，请等空闲后再试"; return { success: false, error: __m }; }
}

async function handleRequest(req) {
    try {
        var action = req && req.action;
        if (action === "tool") return await handleTool(req.tool, req.params || {});
        if (action === "getConfig") {
            var raw = await loadJson(CFG_PATH, DEFAULT_CFG);
            return { success: true, config: normalize(raw), status: await statusSnapshot() };
        }
        if (action === "setConfig") {
            var c = normalize(req.config || {});
            await writeFile(CFG_PATH, JSON.stringify(c, null, 2));
            await stop();
            await sleep(200);
            await restore();
            return { success: true, status: await statusSnapshot() };
        }
        if (action === "startWith") {
            state.cfgOverrideStartWith = true;
            state.cfgOverride = req.config || state.cfgOverride;
            state.seeds = req.seeds || {};
            await stop();
            await sleep(200);
            await restore();
            return { success: true, status: await statusSnapshot() };
        }
        if (action === "reload") { await stop(); await sleep(200); await restore(); return { success: true, status: await statusSnapshot() }; }
        if (action === "stop") { await stop(true); return { success: true, status: await statusSnapshot() }; }
        if (action === "status") return { success: true, status: await statusSnapshot() };
        return { success: false, error: "unknown action: " + action };
    } catch (e) { var __m = errText(e); if (__m.indexOf("executing") >= 0) __m = "目标对话正在执行中，请等空闲后再试"; return { success: false, error: __m }; }
}

function registerToolPkg() {
    // 再次确保 IPC 通道已注册（UI runtime 早于 main 加载时会报 channel is not registered）
    try { __ipcReady = false; ensureIpc(); } catch (eC) { try { console.log("[bridge] ipc re-register: " + errText(eC)); } catch (eD) {} }
    try {
        var screen = __pickScreen();
        if (screen) {
            ToolPkg.registerToolboxUiModule({ id: "bridge_settings", runtime: "compose_dsl", screen: screen, params: {}, title: { zh: "桥接设置", en: "Bridge Settings" } });
            try { ToolPkg.registerUiRoute({ id: "bridge_settings_route", route: "toolpkg:com.operit.bridge_hub:ui:bridge_settings_sidebar", runtime: "compose_dsl", screen: screen, params: {}, title: { zh: "桥接设置", en: "Bridge Settings" } }); } catch (eR) {}
            try { ToolPkg.registerNavigationEntry({ id: "bridge_settings_sidebar", route: "toolpkg:com.operit.bridge_hub:ui:bridge_settings_sidebar", surface: "main_sidebar_plugins", title: { zh: "桥", en: "Bridge" }, icon: "hub", order: 11 }); } catch (eN) {}
            try { console.log("[bridge] ui registered"); } catch (e3) {}
        } else {
            try { console.log("[bridge] ui module NOT loaded"); } catch (e4) {}
        }
    } catch (e3) { try { console.log("[bridge] ui " + errText(e3)); } catch (e4) {} }
    try {
        ToolPkg.registerAppLifecycleHook({ id: "bridge_create", event: "application_on_create", function: exports.restore });
        ToolPkg.registerAppLifecycleHook({ id: "bridge_fg", event: "application_on_foreground", function: exports.restore });
        ToolPkg.registerAppLifecycleHook({ id: "bridge_term", event: "application_on_terminate", function: exports.stop });
    } catch (e) { try { console.log("[bridge] hook " + errText(e)); } catch (e2) {} }
    return true;
}

// [fix] 原来这里是「每 5 秒无条件重新 on 一次、永不停止」。两个问题：
// ① 万一 ToolPkg.ipc.on 是累加式的，挂一天会叠出上万个监听器，同一条请求被处理上万遍；
// ② 注册早就成功了还一直往回调，白白占一个常驻定时器。
// 现在只在「还没注册上」时重试，注册成功立刻清掉定时器，最多试 12 次（1 分钟）。
var __ipcTimer = null;
function __ipcRetryStart() {
    if (__ipcReady || __ipcTimer) return;
    var n = 0;
    __ipcTimer = setInterval(function () {
        try {
            if (ensureIpc() || ++n >= 12) { clearInterval(__ipcTimer); __ipcTimer = null; }
        } catch (eRr) { }
    }, 5000);
}
try { __ipcRetryStart(); } catch (eSi) { }
// [cleanup] 原来的 setInterval(wxInboxTick, 800) 已经没意义：Python 轮询停用后
// 收件箱不会再增长，那个函数第一行就是 return，留着只是每 800ms 白跑一次。
// 保留函数定义（万一以后恢复 Python 通道），但不排定时器。
exports.registerToolPkg = registerToolPkg;
exports.restore = restore;
exports.stop = stop;

// [tick] qqbot gateway.js 写法：setTimeout 自链驱动，避免单个长请求卡死整条循环
function __wxTick(a, gen) {
    if (!(state.running && a.running && gen === state.gen)) return;
    Promise.resolve()
        .then(function () { return wxLoopOnce(a, gen); })
        .catch(function () {})
        .then(function () { setTimeout(function () { __wxTick(a, gen); }, 300); });
}

async function wxNotifystart(a) {
    // 官方做法：开收之前先报一声 msg/notifystart。少了这一步，服务端只会把消息推到
    // 它认为的「旧会话」上，表现就是挂着连接却一直收不到东西。
    // 报不上不致命（老服务端没这个接口），照旧轮询即可，但只试一次，不反复打。
    if (!a || a.notifyStarted) return;
    // 「公开接口」不是 iLink，打这个接口只会换回 404，直接跳过。
    if (a.cfg && a.cfg.channel === "http") return;
    a.notifyStarted = true;
    try {
        await wxPost(a, "/ilink/bot/msg/notifystart", {}, 10);
        await rlog("WX_NOTIFY_START " + a.name);
    } catch (eNs) {
        await rlog("WX_NOTIFY_START_ERR " + a.name + " " + errText(eNs));
    }
}

async function wxLoopOnce(a, gen) {
    // [fix] state.retry 已废弃（重试改为 __recoverReply 取回正文，不再重新注入），
    // 这里不再排空队列，避免同一批失败消息换条通道再跑一遍。
    try {
        await wxNotifystart(a);
        var _pt0 = Date.now();
        // 长轮询的超时按服务端给的建议走：官方就是这么做的 —— 服务端 hold 多久，
        // 读超时就要比它多留 10 秒，否则每次都恰好卡在边界上报超时。
        var _pollTo = Number(a.pollTimeout) > 0 ? Number(a.pollTimeout) : ((a.cfg && a.cfg.channel === "http") ? 3 : 40);
        var j = await wxPost(a, "/ilink/bot/getupdates", { get_updates_buf: a.syncBuf }, _pollTo);
        var _pdt = Date.now() - _pt0;
        a.errN = 0;
        if (j.errcode === -14) {
            var nx = (state.wxExpired[a.name] || 0) + 1; state.wxExpired[a.name] = nx;
            if (nx === 1 || nx % 10 === 0) await rlog("WX_SESSION_EXPIRED " + a.name + " n=" + nx + " 需更新token，60s后重试");
            a.errN = 0; await sleep(60000); return;
        }
        if (j.errcode && j.errcode !== 0) { await rlog("WX_ERRCODE " + a.name + " " + j.errcode); await sleep(5000); return; }
        if (j.get_updates_buf) { a.syncBuf = j.get_updates_buf; await writeFile(ap(a.name, "sync_buf.txt"), a.syncBuf); }
        try { await markRun(a.name, true); } catch (eH) {}
        var msgs = j.msgs || j.message_list || [];
        if (msgs.length) await rlog("WX_POLL " + a.name + " ms=" + _pdt + " n=" + msgs.length);
        for (var i = 0; i < msgs.length; i++) { try { await wxHandle(a, gen, msgs[i]); } catch (e) { await rlog("WX_HANDLE_ERR " + a.name + " " + errText(e)); } }
        if (j.longpolling_timeout_ms !== undefined) {
            var _lp = Number(j.longpolling_timeout_ms);
            if (_lp >= 1000 && _lp <= 120000) a.pollTimeout = Math.ceil(_lp / 1000) + 10;
        }
        // 两次轮询之间歇 100ms（官方的 waitPoll(100)）：既不是空转，也不会让服务端觉得被抛弃。
        if (msgs.length === 0) await sleep(100);
    } catch (e) {
        a.errN = (a.errN || 0) + 1;
        if (a.errN === 1 || a.errN % 10 === 0) await rlog("WX_POLL_ERR " + a.name + " n=" + a.errN + " " + errText(e));
        await sleep(Math.min(60000, 2000 * Math.pow(2, Math.min(4, a.errN - 1))));
    }
}