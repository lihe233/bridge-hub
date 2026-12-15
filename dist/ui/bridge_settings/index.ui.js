"use strict";
exports.default = Screen;

var CHANNEL = "bridge_hub.service";
var __qrWatch = false;
var __qrLoading = false;

function useS(ctx, key, init) {
    const pair = ctx.useState(key, init);
    return { value: pair[0], set: pair[1] };
}

function Screen(ctx) {
    // chan 现在只剩两个取值：""（通道列表）/ "trash"（回收站）。
    // 原来它还是「当前渠道」，列表按它过滤；渠道分栏取消后就没有别的用途了。
    const chanState = useS(ctx, "chan", "");
    const statusState = useS(ctx, "status", null);
    const busyState = useS(ctx, "busy", false);
    const msgState = useS(ctx, "msg", "");
    const errState = useS(ctx, "err", "");
    const editState = useS(ctx, "edit", {});
    const selState = useS(ctx, "sel", "");
    const pageState = useS(ctx, "page", "");
    const navState = useS(ctx, "nav", "home");
    const testState = useS(ctx, "test", {});
    const qrState = useS(ctx, "qr", null);
    const logState = useS(ctx, "logs", "");          // 最近收到：文本（一条一行）
    const msgsAccState = useS(ctx, "msgsAcc", "");   // 最近收到：正在看哪个通道
    const logBusyState = useS(ctx, "logBusy", false);
    const delState = useS(ctx, "del", "");
    const renameState = useS(ctx, "rename", "");   // 专管重命名编辑，与展开状态分离
    const regState = useS(ctx, "reg", "");
    const chatsState = useS(ctx, "chats", null);
    const sessBindState = useS(ctx, "sessBind", "");   // 正在给哪个会话选对话，值是 "group:xxx" / "c2c:xxx"
    const chatsForState = useS(ctx, "chatsFor", "");   // 下面这份对话列表是给谁用的：session / default
    const qrBusyState = useS(ctx, "qrBusy", false);   // 防扫码连点
    const qrWatchState = useS(ctx, "qrWatch", false);
    const revealState = useS(ctx, "reveal", null); // [FIX] 自动轮询开关（原来未声明，导致扫码后自动登录整段失效）
    // 监听范围切换的确认弹窗：{ name, mode, needKey } 或 { step:"key", name, token }
    const exposeAskState = useS(ctx, "exposeAsk", null);
    const gwBusyState = useS(ctx, "gwBusy", null);   // 正在重启网关时的弹窗文案
    const addState = useS(ctx, "addpick", false);    // 「新建通道」是否展开类型选择
    const pickState = useS(ctx, "pickType", "");     // 下拉里选中的通道类型
    const rolesState = useS(ctx, "roles", null);     // 角色卡列表：null=还没加载，[]=读了但没卡

    function tryParse(t) {
        if (typeof t !== "string") return null;
        var c = t.replace(/^\s*[0-9]+\|\s?/gm, "").trim();
        if (!c) return null;
        try { return JSON.parse(c); } catch (e) { return null; }
    }

    function parse(r) {
        if (r == null) return null;
        if (typeof r === "object") {
            if (r.success !== undefined) return r;
            if (typeof r.content === "string") { var a = tryParse(r.content); if (a) return a; }
            if (typeof r.text === "string") { var b = tryParse(r.text); if (b) return b; }
            if (typeof r.output === "string") { var c = tryParse(r.output); if (c) return c; }
            return r;
        }
        if (typeof r === "string") return tryParse(r);
        return null;
    }

    async function call(name, params, okText) {
        busyState.set(true);
        errState.set("");
        msgState.set("");
        try {
            const r = await RPC(name, params || {});
            const p = parse(r);
            if (p && p.success === false) {
                errState.set(String(p.error || p.message || "失败"));
                return null;
            }
            // 只有真正的状态快照才带 logs 数组。以前只看 accounts，任何一个
            // 「回包里带 accounts 列表」的工具都会把整页状态顶掉。
            if (p && Array.isArray(p.accounts) && Array.isArray(p.logs)) { statusState.set(p); }
            if (okText) msgState.set(okText);
            return p;
        } catch (e) {
            errState.set(String(e && e.message ? e.message : e));
            return null;
        } finally {
            busyState.set(false);
        }
    }

    // [新增] 纯 JS 延时：优先 setTimeout，其次 ctx.sleep，最后立即返回
    function delay(ms) {
        return new Promise(function (res) {
            try {
                if (typeof setTimeout === "function") { setTimeout(res, ms); return; }
            } catch (e0) {}
            try {
                if (ctx && typeof ctx.sleep === "function") { SLEEP(ms); res(); return; }
            } catch (e1) {}
            res();
        });
    }

    function ed(n) { return (editState.value || {})[n] || {}; }
    function setEd(n, patch) {
        const m = Object.assign({}, editState.value || {});
        m[n] = Object.assign({}, m[n] || {}, patch);
        editState.set(m);
    }
    function tst(n) { return (testState.value || {})[n] || null; }
    function setTst(n, v) {
        const m = Object.assign({}, testState.value || {});
        m[n] = v;
        testState.set(m);
    }

    async function refresh() {
        const p = await call("bridge_core:bridge_status", {}, null);
        if (p) statusState.set(p);
        // 顺带把「最近收到」也读一次：不然得先点一下按钮才有内容，等于多一步。
        // 只读上次看的那个通道，没看过就第一个；回收站页不折腾。
        try {
            if (chanState.value !== "trash" && p && Array.isArray(p.accounts) && p.accounts.length) {
                var _want = String(msgsAccState.value || "");
                var _pk = null;
                for (var _qi = 0; _qi < p.accounts.length; _qi++) {
                    if (p.accounts[_qi] && p.accounts[_qi].name === _want) { _pk = p.accounts[_qi]; break; }
                }
                if (!_pk) _pk = p.accounts[0];
                if (_pk && _pk.name) void opLogsByName(_pk.name);
            }
        } catch (eLG) { }
        return p;
    }

    var __labels = [];
    var __RawText = ctx.UI.Text;
    var __RawButton = ctx.UI.Button;
    function TXT(p) { __labels.push((p && p.text) || ""); return __RawText(p); }
    // 提示小字：原来 40 多处同形，收成一个（要加 maxLines 之类就传第二个参数）
    function HINT(text, extra) { return TXT(Object.assign({ text: text, style: "labelSmall", color: "onSurfaceVariant" }, extra || {})); }
    // 居中的一行：图标 + 文字这类排版，原来一行行抄
    function ROW(children, extra) { return ctx.UI.Row(Object.assign({ verticalAlignment: "center", spacing: 8 }, extra || {}), children); }
    function __pop(n) { var out = []; for (var i = 0; i < n; i++) out.unshift(__labels.pop() || ""); return out.join(" "); }
    function BTN(props, kids) {
        var t = (kids && kids.length) ? __pop(kids.length) : "";
        var o = {};
        if (props) { for (var k in props) o[k] = props[k]; }
        o.text = t || o.text || "确定";
        return __RawButton(o);
    }

    // ── 主题取色 ──
    // 每次都现读当前 Material3 调色板，不在模块加载时缓存：
    // 缓存的话用户切深色/换主题色时，这里拿到的还是旧色板，界面不会跟着变。
    function CS_OF() {
        try { return (ctx.MaterialTheme && ctx.MaterialTheme.colorScheme) || null; } catch (eCs0) { return null; }
    }
    function TOK(name) {
        try { var c = CS_OF(); if (c && c[name]) return c[name]; } catch (eCs1) { }
        return name;
    }
    // 主题色 + 透明度 = 主题色的浅色。
    // 注意 copy() 只接受 alpha，over 是 token 自己的属性，得单独赋值，
    // 让宿主按底色合成出稳定的浅色（否则只是半透明，压在不同底色上深浅不一）。
    function TOK_TINT(name, alpha) {
        try {
            var c = CS_OF(), t = c && c[name];
            if (t && typeof t.copy === "function") {
                var d = t.copy({ alpha: alpha });
                try { if (d) d.over = TOK("surface"); } catch (eOv) { }
                return d;
            }
        } catch (eCs2) { }
        return TOK(name);
    }

    // 分段按钮：未选中 = 主题色的浅色底 + 深字；选中 = 主题色深底 + 反白字。
    // 注意不要用 Button 的 containerColor/contentColor：实测那条路填不出底色，只剩描边。
    // 改成 Row 自带 background + backgroundShape + onClick，文字颜色显式给，不靠继承。
    function SEG(isOn, label, onTap, styleName) {
        var cs = CS_OF() || {};
        var bgOff = cs.primaryContainer || TOK_TINT("primary", 0.14);
        var fgOff = cs.onPrimaryContainer || TOK("primary");
        var txt = {
            text: label,
            style: styleName || "labelLarge",
            textAlign: "center",
            fillMaxWidth: true,
            maxLines: 1,
            color: isOn ? TOK("onPrimary") : fgOff
        };
        if (isOn) txt.fontWeight = "bold";
        try {
            if (typeof ctx.UI.Row === "function") {
                return ctx.UI.Row({
                    weight: 1,
                    background: isOn ? TOK("primary") : bgOff,
                    backgroundShape: { cornerRadius: 18 },
                    paddingVertical: 9,
                    paddingHorizontal: 4,
                    onClick: onTap,
                    content: [__RawText(txt)]
                });
            }
        } catch (eSeg1) { }
        // 兜底：Row 不支持点击时退回普通按钮，宁可没底色也不能没反应
        try { return __RawButton({ weight: 1, onClick: onTap, text: label }); } catch (eSeg2) { }
        return __RawText(txt);
    }
    var __ICON_LABEL = { check: "确认", edit: "编辑", delete: "删除", close: "移除", refresh: "刷新", add: "添加", qr: "二维码", save: "保存", stop: "停止", play: "启动" };
    function IBTN(props) {
        var k = (props && props.icon) ? String(props.icon) : "";
        if (typeof ctx.UI.IconButton === "function") {
            try {
                var ib = { icon: k, onClick: props && props.onClick };
                if (props && props.tint) ib.tint = props.tint;
                if (props && props.enabled === false) ib.enabled = false;
                return ctx.UI.IconButton(ib);
            } catch (eIB) { }
        }
        var lb = (props && props.label) ? String(props.label) : (__ICON_LABEL[k] || "操作");
        var o = { text: lb, enabled: !(props && props.enabled === false), onClick: props && props.onClick };
        if (props && props.tint) o.tint = props.tint;
        return __RawButton(o);
    }
    function WEBVIEW(p) {
        var u = String((p && (p.url || p.html || p.data)) || "");
        if (typeof ctx.UI.WebView === "function") {
            try { return ctx.UI.WebView({ url: u, height: (p && p.height) || 420, fillMaxWidth: true, javaScriptEnabled: true, domStorageEnabled: true }); } catch (e) {}
        }
        if (typeof ctx.UI.Image === "function" && u.indexOf("data:image") === 0) {
            try { return ctx.UI.Image({ src: u, contentDescription: "二维码", fillMaxWidth: true }); } catch (e) {}
        }
        return __RawText({ text: "链接：" + u });
    }
    function lockField(a, e, group, key, label, shown, placeholder) {
        if (e["__ed_" + group]) {
            return ctx.UI.TextField({ value: (e[key] !== undefined ? e[key] : (shown || "")), label: label, placeholder: placeholder || "", onValueChange: function (v) { var o = {}; o[key] = v; setEd(a.name, o); }, singleLine: true, fillMaxWidth: true });
        }
        return TXT({ text: label + "：" + (shown ? String(shown) : "未设置"), style: "labelSmall" });
    }


    // ---------- 视觉基座 ----------
    // 照官方 console-layout 的做法：所有页面只用这几块积木拼。
    // 之前是「一堆裸 Row + labelSmall」直接堆进一个 Column，所以整页看着像一整片字。
    // 一个类型只在这张表里定义一次：底色 / 字色 / 色块上的字 / 中文名 / 账号名前缀。
    var PLAT = {
        qq: { bg: "#E4EFFF", fg: "#1558B5", mark: "QQ", name: "QQ", prefix: "qq" },
        wechat: { bg: "#E2F4EB", fg: "#146443", mark: "微", name: "微信", prefix: "wx" },
        feishu: { bg: "#EEE6FA", fg: "#6242A6", mark: "飞", name: "飞书", prefix: "fs" },
        public: { bg: "#ECECEC", fg: "#3B3B3B", mark: "API", name: "公开接口", prefix: "pub" }
    };
    // 通道清单由主程序随状态下发（main.js 的 CHANNELS 表）。这里只保留配色：
    // 新加一种通道时，名字和色块里的字会自动跟过来，界面不用改一行。
    function __chList() {
        const st = statusState && statusState.value;
        if (st && Array.isArray(st.channels) && st.channels.length) return st.channels;
        return Object.keys(PLAT).map(function (k) {
            return { type: k, name: PLAT[k].name, prefix: PLAT[k].prefix, mark: PLAT[k].mark, hint: "" };
        });
    }
    function __chMeta(t) {
        const list = __chList();
        for (let i = 0; i < list.length; i++) if (list[i] && list[i].type === t) return list[i];
        return null;
    }
    function PLAT_OF(t) {
        const d = PLAT[t];
        const c = __chMeta(t);
        if (!c) return d || PLAT.public;
        return {
            bg: (d && d.bg) || "#ECECEC",
            fg: (d && d.fg) || "#3B3B3B",
            mark: c.mark || (d && d.mark) || String(c.name || t || "?").slice(0, 2),
            name: c.name || (d && d.name) || String(t || ""),
            prefix: c.prefix || (d && d.prefix) || ""
        };
    }
    // 宿主拿不到矢量图标（ICON 一直返回空文本），这里用「色块 + 两个字」代替，
    // 也不和图标混排 —— 同一横排要么全是色块，要么全是文字。
    // 列表里用一个小色点表示通道：摘要那行已经写了「QQ / 微信 / …」，
    // 再压一个 42×42 的大色块只是把卡片撑高。色点只负责「一眼分得清是哪类」。
    function DOT(t, size) {
        var p = PLAT_OF(t), sz = size || 9;
        return ctx.UI.Row({
            width: sz, height: sz, background: p.fg,
            backgroundShape: { cornerRadius: Math.round(sz / 2) },
            verticalAlignment: "center", horizontalArrangement: "center"
        }, [__RawText({ text: "", style: "labelSmall" })]);
    }
    // 列表动作统一用文字小按钮：一排全文字、不混图标，高度只占一行。
    // 和 KBTN 一样走 Row 上色上圆角（Button 的可配属性少，行容器更稳）。
    function TBTN(text, onTap, enabled, tint) {
        var on = enabled !== false;
        return ctx.UI.Row({
            paddingVertical: 3, paddingHorizontal: 6,
            verticalAlignment: "center", horizontalArrangement: "center",
            onClick: on ? onTap : function () { }
        }, [__RawText({
            text: String(text || ""), style: "labelSmall",
            color: on ? (tint || "primary") : "onSurfaceVariant"
        })]);
    }
    function TILE(t, size) {
        var p = PLAT_OF(t), sz = size || 42;
        // 小尺寸的色块用 labelSmall，否则 16sp 的字塞进 30px 的块里会挤
        var st = sz < 34 ? "labelSmall" : "labelLarge";
        var o = {
            width: sz, height: sz, background: p.bg,
            backgroundShape: { cornerRadius: Math.max(6, Math.round(sz / 3.5)) },
            verticalAlignment: "center", horizontalArrangement: "center"
        };
        return ctx.UI.Row(o, [TXT({ text: p.mark, style: st, fontWeight: "bold", color: p.fg })]);
    }
    // 状态徽章：只有四种，配色跟着语气走，不再靠一句「状态：运行中」的灰字。
    function STATE_OF(a) {
        if (!a) return { text: "未知", tone: "off" };
        if (a.running) return { text: "运行中", tone: "on" };
        if (a.enabled === false) return { text: "已停用", tone: "off" };
        return { text: "待启动", tone: "warn" };
    }
    function BADGE(text, tone) {
        var c = (tone === "on") ? "primary" : ((tone === "warn") ? "error" : "onSurfaceVariant");
        var o = {
            background: TOK_TINT((tone === "off") ? "surfaceVariant" : c, 0.14),
            backgroundShape: { cornerRadius: 8 },
            paddingVertical: 2, paddingHorizontal: 7,
            verticalAlignment: "center"
        };
        return ctx.UI.Row(o, [TXT({ text: String(text || ""), style: "labelSmall", color: c })]);
    }
    // 三档按钮：primary 填色 / tonal 浅色底 / text 纯文字。危险动作一律走 text + error 色。
    function KBTN(p) {
        p = p || {};
        var enabled = p.enabled !== false;
        var kind = p.kind || "tonal";
        var cs = CS_OF() || {};
        if (kind === "text") {
            var tp = { enabled: enabled, onClick: p.onClick };
            if (p.weight) tp.weight = p.weight;
            return BTN(tp, [TXT({ text: String(p.text || ""), color: p.tint || "primary" })]);
        }
        var bg = (kind === "primary") ? TOK("primary") : TOK_TINT("primary", 0.14);
        var fg = (kind === "primary") ? TOK("onPrimary") : (cs.onPrimaryContainer || TOK("primary"));
        var ro = {
            background: bg, backgroundShape: { cornerRadius: 14 },
            paddingVertical: 10, verticalAlignment: "center", horizontalArrangement: "center",
            onClick: enabled ? p.onClick : function () { }
        };
        if (p.weight) ro.weight = p.weight;
        return ctx.UI.Row(ro, [__RawText({
            text: String(p.text || ""), style: "labelLarge", textAlign: "center",
            fillMaxWidth: true, fontWeight: "bold", color: fg
        })]);
    }
    // 分区：内容按「一张卡一件事」拆开。之前整页只有一张卡，滚动时完全分不清段落。
    function SECT(title, open, onTap, meta) {
        return { __sect: true, title: String(title || ""), open: !!open, onTap: onTap, meta: String(meta || "") };
    }
    function __sectify(list) {
        var blocks = [], cur = null, buf = [];
        for (var i = 0; i < list.length; i++) {
            var el = list[i];
            if (el && el.__sect) {
                if (cur || buf.length) blocks.push({ t: cur, kids: buf });
                cur = el; buf = [];
            } else buf.push(el);
        }
        if (cur || buf.length) blocks.push({ t: cur, kids: buf });
        var out = [];
        for (var b = 0; b < blocks.length; b++) {
            var bl = blocks[b];
            if (!bl.t) {
                for (var k = 0; k < bl.kids.length; k++) out.push(bl.kids[k]);
                continue;
            }
            var head = [TXT({ text: bl.t.title, style: "titleSmall", fontWeight: "bold", weight: 1 })];
            if (bl.t.meta) head.push(HINT(bl.t.meta));
            head.push(KBTN({ kind: "text", text: bl.t.open ? "收起" : "展开", onClick: bl.t.onTap }));
            var kids = [ctx.UI.Row({ verticalAlignment: "center", spacing: 8 }, head)];
            if (bl.t.open) kids.push(ctx.UI.Column({ spacing: 10 }, bl.kids));
            else kids.push(HINT("已收起"));
            out.push(ctx.UI.Card({ fillMaxWidth: true }, [ctx.UI.Column({ padding: 14, spacing: 10 }, kids)]));
        }
        return ctx.UI.Column({ spacing: 12 }, out);
    }


    async function RPC(tool, params, tries) {
        try {
            return await ToolPkg.ipc.call(CHANNEL, { action: "tool", tool: tool, params: params || {} }, { targetRuntime: "main" });
        } catch (e) {
            const m = String((e && e.message) || e);
            const n = tries || 0;
            if (n < 3 && m.indexOf("not registered") >= 0) {
                await new Promise(function (r) { setTimeout(r, 1500); });
                return RPC(tool, params, n + 1);
            }
            throw e;
        }
    }
    function TOAST(t) {
        const s = String(t || "");
        // 宿主 toast 浮在最上层，滚动到页面中段也看得见；msgState 只作兜底
        try { if (ctx && typeof ctx.showToast === "function") { ctx.showToast(s); return; } } catch (eS) { }
        try { msgState.set(s); } catch (e) {}
    }
    function SLEEP(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    const accounts = (statusState.value && statusState.value.accounts) ? statusState.value.accounts : [];
    // 通道不再按平台分栏：一个列表装全部账号，平台类型在新建时选。
    const cur = (chanState.value === "trash") ? [] : accounts;
    const pageAcc = (function () {
        const pg = String(pageState.value || "");
        if (!pg) return null;
        for (var pi = 0; pi < accounts.length; pi++) if (accounts[pi].name === pg) return accounts[pi];
        return null;
    })();

    function opToggle(a, v) {
        return call("bridge_core:bridge_accounts", { action: v ? "enable" : "disable", account: a.name }, "").then(refresh);
    }
    async function opAdd(type) {
        type = type || "qq";
        addState.set(false);
        // 前缀由主程序下发（CHANNELS.prefix）。万一新通道没填，退回类型名，
        // 否则会生成 "-1" 这种没法认的账号名。
        const prefix = PLAT_OF(type).prefix || String(type || "").slice(0, 3) || "acc";
        const used = {};
        ((statusState.value && statusState.value.indexList) || []).forEach(function (n) { used[n] = 1; });
        let n = 1;
        while (used[prefix + "-" + n]) n++;
        const name = prefix + "-" + n;
        const p = await call("bridge_core:bridge_accounts", { action: "add", account: name, type: type }, "已新增 " + name);
        if (p) {
            testState.set({});
            qrState.set(null);
            delState.set("");
            regState.set("");
            chatsState.set(null);
            editState.set({});
            msgState.set("");
            errState.set("");
            selState.set(name);
            setEd(name, { newName: name });
            statusState.set(p);
            try { TOAST("已创建 " + name + "，可点击名称直接改"); } catch (_e) {}
        }
    }
    // 删除确认：点图标弹窗「确认删除 / 取消」，确定后才真正删。
    // 不用卡片内联确认条（之前那条只写了「取消」、没有确认按钮，等于删不掉）。
    // 也不用「同一按钮点两次」：上膛状态寄托在跨重渲染的 delState 上，切页面/刷新后
    // 快照与真实状态不同步，会出现「图标看着复位了、一点却直接删」。
    function opAskDelete(a) {
        delState.set(a.name);
    }
    function opCancelDelete() {
        delState.set("");
    }
    function opDoDelete(name) {
        var n = String(name || "");
        delState.set("");
        if (!n) return;
        // 正在看这个账号的详情页就退出去，否则删完还停在一个已经不存在的账号上
        if (pageState.value === n) pageState.set("");
        return call("bridge_core:bridge_accounts", { action: "remove", account: n }, n + " 已删除").then(function () {
            if (selState.value === n) selState.set("");
            return refresh();
        });
    }

    function opRegenConfirm(a) {
        if (regState.value !== a.name) {
            regState.set(a.name);
            try { TOAST("再点一次确认重新生成令牌"); } catch (_e) {}
            return;
        }
        regState.set("");
        return opRegenToken(a);
    }

    function opTokenClear(a) {
        const wasOpen = String(a.expose || "local") !== "local";
        // 先本地清掉，令牌区/按钮立刻给反馈；没密钥就不能对外，档位同步显示回本机
        try { setAccLocal(a.name, { tokenReady: false, hasToken: false, tokenFull: "", accessTokenPreview: "", tokenLen: 0, token: "", expose: "local", allowPublic: false }); } catch (eL) { }
        return call("bridge_core:bridge_token", { account: a.name, clear: true }, "令牌已清除，可自定义").then(function (p) {
            if (wasOpen) TOAST("密钥已清除，已自动切回仅本机");
            void watchGw("密钥已清除，网关正在重启…");
            return p;
        });
    }
    function opRename(a) {
        const nn = String(ed(a.name).newName || "").trim();
        if (!nn) { try { TOAST("请先输入新名称"); } catch (_e) {} errState.set("请填写新名称"); return; }
        if (nn === a.name) { renameState.set(""); return; }
        return call("bridge_core:bridge_accounts", { action: "rename", account: a.name, new_name: nn }, "已改名为 " + nn).then(function (p) {
            setEd(a.name, { newName: "" });
            if (p) { try { TOAST("已改名为 " + nn); } catch (_e) {} }
            selState.set("");
            return refresh();
        });
    }
    function opTest(a) {
        setTst(a.name, { busy: true, text: "测试中…" });
        msgState.set("正在测试 " + a.name + " …");
        return RPC("bridge_core:bridge_test", { account: a.name }).then(function (r) {
            const p = parse(r);
            if (p && p.success !== false) {
                setTst(a.name, { busy: false, ok: !!p.ok, text: String(p.detail || ""), steps: p.steps || [] });
                msgState.set(a.name + " → " + String(p.detail || "测试完成"));
            } else {
                setTst(a.name, { busy: false, ok: false, text: (p && (p.error || p.message)) || "测试失败" });
            }
            return refresh();
        }).catch(function (e) {
            setTst(a.name, { busy: false, ok: false, text: String(e && e.message ? e.message : e) });
            errState.set("测试异常：" + String(e && e.message ? e.message : e));
        });
    }
    // 切档位：本机/局域网一次点按直接生效（没密钥就顺手生成一个），公网风险最高仍弹确认。
    function setExposeLocal(name, mode) { setAccLocal(name, { expose: mode, allowPublic: (mode === "public") }); }
    function setAccLocal(name, patch) {
        const st = statusState.value;
        if (!st || !Array.isArray(st.accounts)) return;
        const nx = Object.assign({}, st);
        nx.accounts = st.accounts.map(function (x) {
            return (x.name === name) ? Object.assign({}, x, patch) : x;
        });
        statusState.set(nx);
    }
    function accByName(name) {
        const list = (statusState.value && statusState.value.accounts) || [];
        for (let i = 0; i < list.length; i++) if (list[i].name === name) return list[i];
        return null;
    }
    function uilog(msg) { try { RPC("bridge_core:bridge_uilog", { msg: String(msg) }).catch(function () { }); } catch (e) { } }
    function opAskExpose(a, mode) {
        const m = String(mode || "local");
        uilog("tap expose " + a.name + " want=" + m + " cur=" + String(a.expose || "local"));
        if (m === String(a.expose || "local")) return Promise.resolve(null);
        // 公网：把「谁能连上来」说清楚再确认
        if (m === "public") { exposeAskState.set({ name: a.name, mode: m, needKey: !a.tokenReady }); return Promise.resolve(null); }
        return doExposeNow(a.name, m);
    }
    // 网关重启是后台做的：先看后端有没有排上任务（gwPending）或正在跑（gwApplying），
    // 有就等它跑完再收弹窗；都没有就直接返回，不多做轮询。
    async function watchGw(label, quiet) {
        let p0 = null;
        try { p0 = parse(await RPC("bridge_core:bridge_status", {})); } catch (e0) { p0 = null; }
        if (!p0 || (!p0.gwApplying && !p0.gwPending)) { if (p0 && p0.accounts) statusState.set(p0); return; }
        let started = !!p0.gwApplying;
        for (let i = 0; i < 10 && !started; i++) {
            await delay(200);
            let p = null;
            try { p = parse(await RPC("bridge_core:bridge_status", {})); } catch (e1) { p = null; }
            if (!p) continue;
            if (p.accounts) statusState.set(p);
            if (p.gwApplying) started = true;
            if (!p.gwApplying && !p.gwPending) break;   // 任务已经跑完了
        }
        if (!started) return;
        gwBusyState.set(String(label || "正在重启网关，稍等一下…"));
        let finished = false;
        for (let i = 0; i < 24; i++) {
            await delay(300);
            let p = null;
            try { p = parse(await RPC("bridge_core:bridge_status", {})); } catch (e1) { p = null; }
            if (!p) continue;
            if (p.accounts) statusState.set(p);
            if (!p.gwApplying) { finished = true; break; }
        }
        gwBusyState.set(null);
        if (!quiet) TOAST(finished ? "网关已重启" : "重启比平时慢，稍后到状态里确认一下");
    }
    // 真正下发配置。本机/局域网直接走这里，公网由弹窗确认后也走这里。
    async function doExposeNow(name, mode, tokenIn) {
        let token = String(tokenIn || "");
        if (!token) {
            const acc = accByName(name);
            if (acc && !acc.tokenReady) {
                const p = await call("bridge_core:bridge_token", { account: name }, null);
                token = String((p && p.token) || "");
                if (!token) { errState.set("生成访问令牌失败，请重试"); return; }
            }
        }
        setExposeLocal(name, mode);   // 先让界面立刻跟着动，不用等重启完
        const txt = mode === "lan" ? "已切到局域网" : (mode === "public" ? "已切到公网" : "已切到仅本机");
        const r = await call("bridge_core:bridge_config", { account: name, config: JSON.stringify({ expose: mode }) }, txt);
        uilog("expose applied " + name + " " + mode + " ok=" + !!r);
        if (!r) { await refresh(); return; }
        await refresh();
        if (token) {
            // 先等网关重启走完，再弹「已生成访问令牌」；两个弹窗同时出来会互相盖住
            await watchGw("正在切换监听范围，网关重启中…", true);
            exposeAskState.set({ step: "key", name: name, token: token, mode: mode });
        } else {
            void watchGw("正在切换监听范围，网关重启中…");
            TOAST(txt);
        }
    }
    async function doExpose() {
        const s = exposeAskState.value;
        if (!s) return;
        exposeAskState.set(null);
        await doExposeNow(s.name, s.mode, "");
    }
    function exposeDialog() {
        const s = exposeAskState.value;
        if (!s) return null;
        if (s.step === "key") {
            return ctx.UI.AlertDialog({
                title: "已生成访问令牌",
                text: "开放成功。调用方必须带上这个令牌：\n\n" + s.token + "\n\n离开弹窗后，可以在账号页的「令牌」区再次复制。",
                confirmText: "知道了",
                onConfirm: function () { exposeAskState.set(null); },
                onDismiss: function () { exposeAskState.set(null); },
                onDismissRequest: function () { exposeAskState.set(null); }
            });
        }
        const tail = s.needKey
            ? "当前还没有访问令牌，确认后会自动生成一个；没有令牌的请求一律拒绝。"
            : "调用方必须带上访问令牌；没有令牌的请求一律拒绝。";
        return ctx.UI.AlertDialog({
            title: "开放公网访问？",
            text: "网关会对任何能连上来的 IP 开放，通常还要配合路由器端口映射。\n\n" + tail,
            confirmText: s.needKey ? "生成令牌并开放" : "确认开放",
            dismissText: "取消",
            onConfirm: function () { return doExpose(); },
            onDismiss: function () { exposeAskState.set(null); },
            onDismissRequest: function () { exposeAskState.set(null); }
        });
    }
    function gwDialog() {
        const t = gwBusyState.value;
        if (!t) return null;
        return ctx.UI.AlertDialog({
            title: "正在应用设置",
            text: String(t),
            confirmText: "好",
            onConfirm: function () { gwBusyState.set(null); },
            onDismiss: function () { gwBusyState.set(null); },
            onDismissRequest: function () { gwBusyState.set(null); }
        });
    }
    async function doPurge(dirs) {
        purgeAskState.set(null);
        const list = (dirs || []).filter(Boolean);
        if (!list.length) return;
        try {
            const r = await RPC("bridge_core:trash_purge", { dirs: list.join(",") });
            const p = parse(r);
            if (p && p.success === false) { errState.set(String(p.error || "删除失败")); return; }
            tickState.set({});
            await loadTrash();
        } catch (eP) {
            errState.set("删除失败：" + String((eP && eP.message) || eP));
        }
    }
    function purgeDialog() {
        const dirs = purgeAskState.value;
        if (!dirs || !dirs.length) return null;
        return ctx.UI.AlertDialog({
            title: "永久删除",
            text: "确认把这 " + dirs.length + " 个账号从回收站彻底删除？\n\n删除后无法恢复。",
            confirmText: "永久删除",
            dismissText: "取消",
            onConfirm: function () { return doPurge(dirs); },
            onDismiss: function () { purgeAskState.set(null); },
            onDismissRequest: function () { purgeAskState.set(null); }
        });
    }
    function delDialog() {
        const nm = delState.value;
        if (!nm) return null;
        return ctx.UI.AlertDialog({
            title: "删除账号",
            text: "确认删除「" + nm + "」？\n\n删除后会进回收站，可以恢复。",
            confirmText: "确认删除",
            dismissText: "取消",
            onConfirm: function () { return opDoDelete(nm); },
            onDismiss: function () { opCancelDelete(); },
            onDismissRequest: function () { opCancelDelete(); }
        });
    }
    // ── 二级确认 ──
    // 删除 / 移除 / 解绑 / 清令牌 这类「按错了会心疼」的操作，统一过一道弹窗。
    // 只存一份「动作描述」而不存函数：万一平台对状态做了序列化，函数会丢。
    const cfmState = useS(ctx, "cfm", null);
    function askCfm(o) { cfmState.set(o); }
    function findAcc(nm) {
        var st = statusState.value || {};
        var list = st.accounts || [];
        for (var i = 0; i < list.length; i++) { if (list[i] && list[i].name === nm) return list[i]; }
        return null;
    }
    function cfmRun() {
        var c = cfmState.value;
        if (!c) return;
        cfmState.set(null);
        var acc = findAcc(c.account);
        if (c.kind === "sess_unbind") {
            var _cl = { account: c.account, chat_id: "" };
            if (c.group) _cl.group = c.group; else _cl.peer = c.peer;
            return call("bridge_core:bridge_bind", _cl, "已解绑").then(refresh);
        }
        if (c.kind === "sess_hide") {
            return call("bridge_core:bridge_session_hide", { account: c.account, key: c.key },
                "已移除，等它下次来消息再出现").then(refresh);
        }
        if (c.kind === "allow_on" || c.kind === "allow_off") {
            if (!acc) return;
            return opAllowItem(acc, c.item, c.kind === "allow_on");
        }
        if (c.kind === "unbind") { if (acc) return opUnbind(acc); return; }
        if (c.kind === "rebuild_chat") { if (acc) return opRebuild(acc); return; }
        if (c.kind === "token_clear") { if (acc) return opTokenClear(acc); return; }
        if (c.kind === "log_clear") return opClearLog();
    }
    function cfmDialog() {
        var c = cfmState.value;
        if (!c) return null;
        return ctx.UI.AlertDialog({
            title: c.title || "确认",
            text: c.text || "",
            confirmText: c.ok || "确认",
            dismissText: "取消",
            onConfirm: function () { return cfmRun(); },
            onDismiss: function () { cfmState.set(null); },
            onDismissRequest: function () { cfmState.set(null); }
        });
    }
    async function opLoadRoles() {
        try {
            const p = parse(await RPC("bridge_core:bridge_roles", {}));
            rolesState.set((p && Array.isArray(p.roles)) ? p.roles : []);
            if (p && p.error) errState.set(String(p.error));
        } catch (e) {
            rolesState.set([]);
            errState.set("读角色卡失败：" + String((e && e.message) || e));
        }
    }

    // 角色卡选择：数据来自主程序的 bridge_roles（内部调 com.operit.character_cards）。
    // 选中后写进账号的 charSel，这个账号以后新建的对话都会带上这张卡。
    function rolesPick(a) {
        const list = rolesState.value;
        const cur = String(a.charSel || "");
        if (list === null) {
            return ROW([HINT("还没读取角色卡", { weight: 1 }), BTN({ onClick: function () { return opLoadRoles(); } }, [TXT({ text: "读取" })])]);
        }
        if (!list.length) return HINT("没读到角色卡（确认角色卡插件已启用）");
        if (typeof ctx.UI.DropdownMenu === "function") {
            let idx = -1;
            for (let i = 0; i < list.length; i++) if (list[i].selection === cur) idx = i;
            return ctx.UI.DropdownMenu({
                key: "charSel", label: "角色卡", text: idx >= 0 ? list[idx].name : "不绑定",
                enabled: !busyState.value, fillMaxWidth: true,
                onClick: function (i) { return opSetOption(a, { charSel: i <= 0 ? "" : list[i - 1].selection }); }
            }, [ctx.UI.Text({ text: "不绑定", paddingVertical: 8 })].concat(list.map(function (r) {
                return ctx.UI.Text({ text: r.name, paddingVertical: 8 });
            })));
        }
        return HINT("当前绑定：" + (cur || "不绑定"));
    }

    function opSetOption(a, patch) {
        return call("bridge_core:bridge_config", { account: a.name, config: JSON.stringify(patch) }, "已保存").then(refresh);
    }
    // 白名单增删：item 形如 role:owner / role:admin / id:xxx
    // [fix] 名单里的 openid 有两种存法：裸 ID（老配置、手改配置）和 id: 前缀（界面新加的）。
    // 原来只用 indexOf 精确比对，点「移除」传的是 "id:xxx" 而库里是 "xxx"，
    // 匹配不到 → 什么都不删、也不报错，表现就是「点了移除没反应」。
    // 这里两种写法互相兼容，增和删都能对上。
    function opAllowItem(a, item, add) {
        var cur = (a.qqAllow || []).slice();
        var alt = "";
        if (item.indexOf("id:") === 0) alt = item.slice(3);
        else if (item.indexOf("role:") !== 0) alt = "id:" + item;
        var idx = -1;
        for (var i = 0; i < cur.length; i++) {
            var v = String(cur[i] || "").trim();
            if (v === item || (alt && v === alt)) { idx = i; break; }
        }
        if (add) { if (idx < 0) cur.push(item); }
        else if (idx >= 0) cur.splice(idx, 1);
        if (cur.length > 200) { errState.set("最多 200 项"); return null; }
        setAccLocal(a.name, { qqAllow: cur });
        return call("bridge_core:bridge_config", { account: a.name, config: JSON.stringify({ qqAllow: cur }) },
            add ? "已加入名单" : "已移出名单").then(refresh);
    }
    // 手动添加：把输入框里的 openid 补进名单
    function opAllowAdd(a) {
        const e = ed(a.name);
        const raw = String(e.qqAllowNew || "").trim();
        if (!raw) { errState.set("先填一个 openid"); return null; }
        const item = (raw.indexOf("id:") === 0) ? raw : ("id:" + raw);
        setEd(a.name, { qqAllowNew: "" });
        return opAllowItem(a, item, true);
    }
    // 附件等待窗口：填秒数、点保存生效。这个值是账号运行时读的，改完会把该账号重启一次。
    function opSaveWait(a) {
        const e = ed(a.name);
        const curMs = Number(a.attachWaitMs) || 5000;
        const raw = (e.attachWait !== undefined && String(e.attachWait).trim() !== "") ? String(e.attachWait).trim() : "";
        const sec = raw ? Number(raw) : (curMs / 1000);
        if (!isFinite(sec) || !(sec > 0)) { errState.set("等待时长要填大于 0 的秒数"); return null; }
        if (sec < 1 || sec > 30) { errState.set("等待时长只能填 1~30 秒"); return null; }
        const ms = Math.round(sec * 1000);
        setEd(a.name, { attachWait: undefined });
        if (ms === Math.round(curMs)) { TOAST("等待窗口没变，还是 " + sec + " 秒"); return null; }
        setAccLocal(a.name, { attachWaitMs: ms });
        return call("bridge_core:bridge_config", { account: a.name, config: JSON.stringify({ attachWaitMs: ms }) },
            "等待窗口已设为 " + sec + " 秒，账号重启后生效").then(refresh);
    }
    function opSaveTagSuffix(a) {
        const e = ed(a.name);
        if (e.tagSuffix === undefined) { TOAST("后缀没有改动"); return null; }
        // 去掉换行（会把正文顶开）、限长 60；空串就是清掉，回到纯默认标记。
        const v = String(e.tagSuffix || "").replace(/[\r\n]+/g, " ").trim().slice(0, 60);
        setEd(a.name, { tagSuffix: undefined });
        if (v === String(a.tagSuffix || "")) { TOAST(v ? "后缀没变" : "后缀本来就是空的"); return null; }
        setAccLocal(a.name, { tagSuffix: v });
        return call("bridge_core:bridge_config", { account: a.name, config: JSON.stringify({ tagSuffix: v }) },
            v ? "后缀已保存，下一轮消息就带上" : "后缀已清空").then(refresh);
    }
    function opRegenToken(a) {
        return call("bridge_core:bridge_token", { account: a.name }, "已生成新令牌").then(function (p) {
            setEd(a.name, {});
            if (p && p.token) revealState.set({ name: a.name, token: String(p.token) });
            void watchGw("新密钥已生成，网关正在重启…");
            return refresh();
        });
    }
    async function opLoadChats() {
        const p = await call("bridge_core:bridge_list_chats", {}, null);
        if (p && p.chats) { chatsState.set(p.chats); msgState.set("已加载 " + p.chats.length + " 个对话"); }
        else { errState.set("加载对话列表失败"); }
    }

    function opPickChat(a, c) {
        // 会话列表里选中了某一项：值是 "group:<group_openid>" 或 "c2c:<openid>"。
        // 两种都走同一个 bridge_bind，只是参数名不同（group / peer）。
        // 不检查重复：同一个对话可以绑给多个会话，由用户自己决定。
        var sf = String(sessBindState.value || "");
        if (sf) {
            var _i = sf.indexOf(":");
            var _k = (_i > 0) ? sf.slice(0, _i) : "c2c";
            var _v = (_i > 0) ? sf.slice(_i + 1) : sf;
            var _args = { account: a.name, chat_id: c.id, chat_title: c.title };
            if (_k === "group") _args.group = _v; else _args.peer = _v;
            return call("bridge_core:bridge_bind", _args, (_k === "group") ? "该群聊已换绑" : "该私聊已换绑")
                .then(function () { sessBindState.set(""); })
                .then(refresh);
        }
        setEd(a.name, { chatId: c.id });
        return call("bridge_core:bridge_bind", { account: a.name, chat_id: c.id, chat_title: c.title }, a.name + " 已绑定「" + c.title + "」").then(refresh);
    }

    function opBind(a) {
        const v = String(ed(a.name).chatId || "").trim();
        if (!v) { errState.set("请填对话 ID"); return; }
        return call("bridge_core:bridge_bind", { account: a.name, chat_id: v, chat_title: v.slice(0, 24) }, a.name + " 已绑定").then(refresh);
    }
    function opUnbind(a) {
        return call("bridge_core:bridge_unbind", { account: a.name }, "已解绑").then(refresh);
    }
    // 「重新建对话」= 把这个账号名下的对话绑定全部作废，按当前角色卡立刻建一个新的。
    // 主程序里三张会话表（QQ 私聊/群、飞书）会一起清掉，不是只换主对话；
    // 旧对话本身不会被删除，在对话列表里还能找回来看历史。
    function opRebuild(a) {
        return call("bridge_core:bridge_unbind", { account: a.name, rebuild: true }, "已按当前设置重建对话").then(refresh);
    }
    function opClearLog() {
        return call("bridge_core:bridge_log", { action: "clear" }, "日志已清理").then(refresh);
    }
    // 只读查询，不能走 call()：call() 会把回包当成状态快照去覆盖 statusState。
    // 之前这里就是这样把整页状态覆盖成空的，点一下「最近消息」页面就没了。
    //
    // 现在只有一个入口：通道页底部的下拉、账号详情页的按钮、刷新时的自动加载
    // 全都走这里。原来每个账号各绑一个按钮，点开的结果还共用同一个文本框，
    // 看第二个就把第一个顶掉了。
    async function opLogs(a) {
        return opLogsByName(a && a.name);
    }
    async function opLogsByName(name) {
        if (!name) return;
        msgsAccState.set(name);
        logBusyState.set(true);
        logState.set("");
        try {
            const p = parse(await RPC("bridge_core:bridge_poll", { account: name }));
            const row = (p && Array.isArray(p.list)) ? p.list[0] : null;
            const msgs = (row && Array.isArray(row.messages)) ? row.messages : [];
            if (!msgs.length) { logState.set("（" + name + " 还没收到消息）"); return; }
            logState.set(msgs.map(function (m) {
                return "[" + String(m.msg_id || "").slice(0, 8) + "] " + String(m.from || "") + "：" + String(m.text || "");
            }).join("\n"));
        } catch (e) {
            logState.set("读取失败：" + String(e && e.message ? e.message : e));
        } finally {
            logBusyState.set(false);
        }
    }

    // 扫码登录：防重入 + 明确的加载态（不清空提示）
    async function opGetQr(a) {
        qrBusyState.set(true);
        __qrWatch = false;
        errState.set("");
        // 立刻切到 loading 视图，并给出可见提示（不让 call() 清空）
        qrState.set({ account: a.name, url: "", id: "", step: "loading", img: "" });
        msgState.set("正在向微信申请二维码…");
        __qrLoading = true;
        (async function () {
            for (let s3 = 1; s3 <= 60; s3++) {
                await delay(1000);
                if (!__qrLoading) return;
                msgState.set("正在向微信申请二维码… 已等待 " + s3 + " 秒");
            }
        })();
        try {
            let p = null;
            try {
                p = await RPC("wechat_claude_bridge:setup_bridge", { show_qrcode: true, account: a.name });
                p = parse(p);
            } catch (e1) {
                p = null;
                errState.set("获取二维码失败：" + String(e1 && e1.message ? e1.message : e1));
            }
            if (p && p.success === false) {
                qrState.set(null);
                msgState.set("");
                errState.set(String(p.error || p.message || "获取二维码失败"));
                return;
            }
            if (!p || !p.qrcode_url) {
                qrState.set(null);
                msgState.set("");
                errState.set("获取二维码失败，请重试");
                return;
            }
            qrState.set({ account: a.name, url: p.qrcode_url, id: p.qrcode_id, step: "waiting", img: "" });
            msgState.set("请用微信扫码");
            // 二维码就绪：自动开始轮询，扫完自动登录
            opAutoWatch(a, p.qrcode_id);
        } finally {
            __qrLoading = false;
            qrBusyState.set(false);
        }
    }
    // 复制走三级：UI 上下文自带方法 → 平台开放的 System.setClipboardText → 主运行时 bridge_clip。
    // 之前只探测 ctx.copyToClipboard（平台没有这个方法），失败后静默落到终端方案，所以点了没反应。
    async function opCopy(t) {
        const x = String(t || "");
        if (!x) { TOAST("没有可复制的内容"); return; }
        try { if (ctx && typeof ctx.copyToClipboard === "function") { await ctx.copyToClipboard(x); TOAST("已复制到剪贴板"); return; } } catch (e0) { }
        try {
            if (typeof Tools !== "undefined" && Tools && Tools.System && typeof Tools.System.setClipboardText === "function") {
                await Tools.System.setClipboardText(x);
                TOAST("已复制到剪贴板");
                return;
            }
        } catch (e1) { }
        try {
            const p = parse(await RPC("bridge_core:bridge_clip", { text: x }));
            if (p && p.success) { TOAST("已复制到剪贴板"); return; }
            if (p && p.error) { TOAST("复制失败：" + p.error); return; }
        } catch (e2) { }
        TOAST("自动复制失败，请长按选中复制");
    }
    async function opAutoWatch(a, qid) {
        if (__qrWatch) return;
        __qrWatch = true;
        try {
            for (let round = 0; round < 60; round++) {
                await delay(2500);
                let p2 = null;
                try {
                    const r2 = await RPC("bridge_core:bridge_status", {});
                    p2 = parse(r2);
                } catch (e1) { p2 = null; }
                const accs2 = (p2 && p2.accounts) ? p2.accounts : [];
                let hit = null;
                for (let i2 = 0; i2 < accs2.length; i2++) if (accs2[i2].name === a.name) hit = accs2[i2];
                if (hit && hit.tokenReady) {
                    __qrWatch = false;
                    qrState.set(null);
                    await refresh();
                    clearEd(a.name);
                    msgState.set("微信登录成功，Token 已保存");
                    return;
                }
            }
        } finally {
            __qrWatch = false;
        }
    }


    function clearEd(n) {
        const m = Object.assign({}, editState.value || {});
        m[n] = {};
        editState.set(m);
    }

    // 参数既可以是账号对象，也可以是类型字符串。原来只认对象：传 "feishu" 进来
    // 会取到 "feishu".type === undefined，PLAT_OF 兜到 PLAT.public，于是显示成
    // 「公开接口」—— 回收站那个 bug 就是这么来的（那一处还另写了个更硬的版本）。
    function typeLabel(a) {
        var t = (a && typeof a === "object") ? a.type : a;
        return PLAT_OF(t).name;
    }

    function opSaveCred(a) {
        const e = ed(a.name);
        let cfg = {};
        const emptyKeys = [];
        if (a.type === "qq" || a.type === "feishu") {
            if (e.appId !== undefined) cfg.appId = String(e.appId).trim();
            if (e.appSecret !== undefined) cfg.appSecret = String(e.appSecret).trim();
            if (!Object.keys(cfg).length) { TOAST("输入框没有改动（开关和档位点一下就已保存）"); return; }
            if (!cfg.appId) { errState.set((a.type === "feishu" ? "飞书 " : "QQ ") + "AppID 不能为空"); return; }
            // AppSecret 在界面上只显示「已保存（不可见）」，用户改别的字段时拿不到原值，不能要求他重填
            if (!cfg.appSecret && !a.appSecretSet) { errState.set("首次配置要把 AppID 和 AppSecret 都填上"); return; }
            if (cfg.appSecret === "") delete cfg.appSecret;
        } else if (a.type === "wechat") {
            if (e.token !== undefined) {
                const tk = String(e.token).trim();
                if (tk && tk.length < 10) { errState.set("Token 太短（至少 10 字符），请重新扫码或粘贴完整 Token"); return; }
                if (tk) cfg.token = tk;
            }
            if (e.baseUrl !== undefined) { const v = String(e.baseUrl).trim(); if (v) cfg.baseUrl = v; else emptyKeys.push("BaseUrl"); }
            if (e.wechatAccountId !== undefined) { const v = String(e.wechatAccountId).trim(); if (v) cfg.wechatAccountId = v; else emptyKeys.push("Bot ID"); }
            if (e.wechatUserId !== undefined) { const v = String(e.wechatUserId).trim(); if (v) cfg.wechatUserId = v; else emptyKeys.push("User ID"); }
            if (!Object.keys(cfg).length) {
                if (emptyKeys.length) errState.set(emptyKeys.join("、") + " 不能为空，未保存");
                else TOAST("输入框没有改动（开关和档位点一下就已保存）");
                return;
            }
            if (emptyKeys.length) errState.set(emptyKeys.join("、") + " 为空，这几项没有保存");
        } else {
            if (e.port !== undefined && String(e.port).trim()) {
                const pn = Number(String(e.port).trim());
                if (!pn || pn < 1024 || pn > 65535) { errState.set("端口需在 1024-65535 之间"); return; }
                cfg.port = pn;
            }
            if (e.token !== undefined && String(e.token).trim()) {
                const tk = String(e.token).trim();
                if (!/^sk-/.test(tk) || tk.length < 20) { errState.set("令牌需以 sk- 开头且至少 20 字符"); return; }
                cfg.token = tk;
            }
            if (!Object.keys(cfg).length) { TOAST("输入框没有改动（开关和档位点一下就已保存）"); return; }
        }
        return call("bridge_core:bridge_config", { account: a.name, config: JSON.stringify(cfg) }, a.name + " 已保存").then(function (p) {
            clearEd(a.name);
            return refresh().then(function () { return p; });
        });
    }

    function accountCard(a, asPage) {
        const e = ed(a.name);
        const t = tst(a.name);
        const renaming = renameState.value === a.name;
        const rows = [];

        if (asPage) {
            rows.push(ctx.UI.Row({ verticalAlignment: "center", spacing: 10 }, [
                BTN({ onClick: function () { pageState.set(""); } }, [TXT({ text: "← 返回" })]),
                TILE(a.type, 30),
                TXT({ text: a.name, style: "titleMedium", fontWeight: "bold", weight: 1 }),
                HINT(typeLabel(a))
            ]));
        } else {
            // 列表卡片压成三行薄行：① 名字+状态 ② 一行摘要 ③ 一排文字动作。
            // 原来左边 42×42 色块、右边三行小字、下面再一行通栏大按钮，一张卡占半屏。
            var _stt = STATE_OF(a);
            var _pl0 = PLAT_OF(a.type);
            var _b1 = "";
            if (a.type === "qq") _b1 = (a.appId || "AppID 未填") + " · " + (a.appSecretSet ? "密钥已配" : "密钥未配");
            else if (a.type === "wechat") _b1 = (a.tokenReady ? "已登录" : "未登录") + (a.wechatAccountId ? (" · " + a.wechatAccountId) : "");
            else if (a.type === "feishu") _b1 = (a.appId || "AppID 未填") + " · " + (a.appSecretSet ? "密钥已配" : "密钥未配");
            else _b1 = "端口 " + (a.port || "8789") + " · " + (a.tokenReady ? "密钥已配" : "密钥未配");
            var _b2 = a.chatId ? ("对话 " + (a.chatTitle || String(a.chatId).slice(0, 8))) : "对话未绑定";
            rows.push(ROW([
                DOT(a.type),
                renaming
                    ? ctx.UI.TextField({ value: e.newName || "", placeholder: a.name, onValueChange: function (v) { setEd(a.name, { newName: v }); }, singleLine: true, weight: 1 })
                    : TXT({ text: a.name, style: "bodyLarge", fontWeight: "bold", weight: 1 }),
                BADGE(_stt.text, _stt.tone),
                ctx.UI.Switch({ checked: a.enabled !== false, onCheckedChange: function (v) { return opToggle(a, v); } })
            ]));
            // 摘要合成一行；窄屏直接省略号，不再换行把卡片顶高
            rows.push(TXT({
                text: _pl0.name + " · " + _b1 + " · " + _b2,
                style: "labelSmall", color: a.chatId ? "onSurfaceVariant" : "error", maxLines: 1
            }));
            // 动作一排文字按钮：形态统一、不混图标。改名时换成「保存 / 取消」。
            var _tBusy = !!(t && t.busy);
            rows.push(ctx.UI.Row({ spacing: 16, verticalAlignment: "center" }, renaming ? [
                TBTN("保存", function () { return opRename(a); }),
                TBTN("取消", function () { renameState.set(""); })
            ] : [
                TBTN("设置", function () { pageState.set(a.name); }),
                TBTN(_tBusy ? "测试中" : "测试", function () { return opTest(a); }, !_tBusy),
                TBTN("改名", function () { setEd(a.name, { newName: a.name }); renameState.set(a.name); delState.set(""); }),
                TBTN("删除", function () { return opAskDelete(a); }, true, "error")
            ]));
            if (t && t.steps && t.steps.length) {
                var _stv = [];
                t.steps.forEach(function (st) {
                    _stv.push(TXT({ text: (st.ok ? "✓ " : "✗ ") + st.name + "：" + st.detail, style: "labelSmall", color: st.ok ? "primary" : "error" }));
                });
                rows.push(ctx.UI.Column({ spacing: 2 }, _stv));
            } else if (t && t.text) {
                rows.push(TXT({ text: t.text, style: "labelSmall", color: t.ok ? "primary" : "error" }));
            }
        }

        if (asPage) {
            const d = [];
            if (a.type === "qq" || a.type === "feishu") {
                var _isFs = (a.type === "feishu");
                d.push(BTN({ onClick: function () { setEd(a.name, { __ed_qq: !e.__ed_qq }); } }, [TXT({ text: e.__ed_qq ? "收起" : ("修改 " + (_isFs ? "飞书" : "QQ") + " 凭证") })]));
                d.push(lockField(a, e, "qq", "appId", "AppID", a.appId, "1905874015"));
                d.push(lockField(a, e, "qq", "appSecret", "AppSecret", a.appSecretSet ? "已保存（不可见）" : "", "机器人密钥"));
                d.push(TXT({
                    text: _isFs
                        ? "飞书用「企业自建应用 + 长连接」：开放平台里开机器人能力、事件订阅选「使用长连接接收事件」、订 im.message.receive_v1 并发布版本，再把 AppID / AppSecret 填到这里（不需要公网地址）"
                        : "QQ 不支持扫码：先在 q.qq.com 创建机器人，再填 AppID / AppSecret",
                    style: "labelSmall", color: "onSurfaceVariant"
                }));
            } else if (a.type === "wechat") {
                const q = qrState.value;
                if (q && q.account === a.name && q.step === "loading") {
                    d.push(ctx.UI.Card({ fillMaxWidth: true }, [
                        ctx.UI.Column({ padding: 20, spacing: 8, horizontalAlignment: "center" }, [
                            TXT({ text: "正在向微信申请二维码…", style: "bodyMedium", fontWeight: "bold" }),
                            TXT({ text: msgState.value || "通常 3-10 秒，请稍候", style: "labelSmall", color: "primary" }),
                            BTN({ fillMaxWidth: true, onClick: function () { qrBusyState.set(false); qrState.set(null); msgState.set(""); } }, [TXT({ text: "取消" })])
                        ])
                    ]));
                } else if (q && q.account === a.name) {
                    d.push(ctx.UI.Card({ fillMaxWidth: true }, [
                        ctx.UI.Column({ padding: 10, spacing: 8, horizontalAlignment: "center" }, [
                            TXT({ text: "请用微信扫码登录", style: "bodySmall", fontWeight: "bold" }),
                            HINT("扫完自动保存，本页没变化就返回列表再看"),
                            q.url
                                ? WEBVIEW({
                                    url: q.url,
                                    height: 420,
                                    fillMaxWidth: true,
                                    javaScriptEnabled: true,
                                    domStorageEnabled: true,
                                    supportZoom: true
                                })
                                : ctx.UI.Column({ height: 240, fillMaxWidth: true, contentAlignment: "center" }, [TXT({ text: "二维码生成中…", style: "labelSmall" }) ]),
                            ctx.UI.TextField({ value: q.url, label: "扫码链接（只读，可长按选中复制）", onValueChange: function () {}, readOnly: true, singleLine: false, maxLines: 3, fillMaxWidth: true }),
                            ctx.UI.Row({ spacing: 8 }, [
                                IBTN({ icon: "content_copy", onClick: function () { return opCopy(q.url); } }),
                            ]),
                            BTN({ fillMaxWidth: true, onClick: function () { qrState.set(null); } }, [TXT({ text: "取消" })])
                        ])
                    ]));
                } else {
                    const qbusy = qrBusyState.value;
                    d.push(BTN({ fillMaxWidth: true, enabled: !qbusy, onClick: function () { return opGetQr(a); } }, [TXT({ text: qbusy ? "正在获取二维码，请稍候…" : "扫码登录微信" })]));
                    if (qbusy) {
                        d.push(HINT("正在向微信申请二维码，通常需 3-10 秒，请勿重复点击。"));
                    }
                }
                d.push(BTN({ onClick: function () { setEd(a.name, { __ed_wechat: !e.__ed_wechat }); } }, [TXT({ text: e.__ed_wechat ? "收起" : "修改微信凭证" })]));
                d.push(lockField(a, e, "wechat", "token", "Token", a.tokenReady ? (a.token || "已配置") : "", "扫码后自动填入，或手动粘贴"));
                d.push(lockField(a, e, "wechat", "wechatAccountId", "Bot ID", a.wechatAccountId, "如 abc123@im.bot"));
                d.push(lockField(a, e, "wechat", "wechatUserId", "User ID", a.wechatUserId, "如 o9cq80xxx@im.wechat"));
                d.push(lockField(a, e, "wechat", "baseUrl", "BaseUrl", a.baseUrl || "https://ilinkai.weixin.qq.com", "https://ilinkai.weixin.qq.com"));
            } else {
                d.push(ctx.UI.TextField({
                    value: e.port || String(a.port || ""),
                    label: "监听端口（仅数字）",
                    placeholder: "8789",
                    onValueChange: function (v) { setEd(a.name, { port: String(v).replace(/[^0-9]/g, "") }); },
                    singleLine: true,
                    keyboardType: "number"
                }));
                d.push(TXT({ text: "监听范围", style: "bodyMedium", fontWeight: "bold" }));
                const _exp = a.expose || "local";
                // 用底色区分当前档位，文字保持 2~3 字，窄屏不会挤成两行
                const _expBtn = function (key, label) {
                    return SEG(_exp === key, label, function () { return opAskExpose(a, key); }, "labelLarge");
                };
                d.push(ctx.UI.Row({ spacing: 6, fillMaxWidth: true }, [
                    _expBtn("local", "本机"),
                    _expBtn("lan", "局域网"),
                    _expBtn("public", "公网")
                ]));
                d.push(TXT({
                    text: _exp === "local"
                        ? "只监听 127.0.0.1，手机以外的设备连不进来（推荐）"
                        : (_exp === "lan" ? "监听 0.0.0.0，同一局域网内可访问，必须带密钥" : "监听 0.0.0.0，任何能连上来的 IP 都可访问，必须带密钥"),
                    style: "labelSmall", color: _exp === "public" ? "error" : "onSurfaceVariant"
                }));
                if (_exp !== "local" && !a.tokenReady) {
                    d.push(TXT({ text: "⚠ 还没配密钥：这种状态下网关会退回只监听本机，先生成访问令牌再开放", style: "labelSmall", color: "error" }));
                }
                var _apiUrl = "http://127.0.0.1:" + (e.port || a.port || 8789) + "/v1";
                d.push(HINT("接口地址：" + _apiUrl + (_exp === "local" ? "（仅本机可调用）" : "（把 127.0.0.1 换成手机局域网 IP）")));
                d.push(IBTN({ icon: "content_copy", onClick: function () { return opCopy(_apiUrl); } }));
                if (a.tokenReady) {
                    var _rv = revealState.value;
                    if (_rv && _rv.name === a.name && _rv.token) {
                        d.push(ctx.UI.TextField({ value: _rv.token, label: "完整令牌（只读，可长按选中复制）", onValueChange: function () {}, readOnly: true, singleLine: false, maxLines: 2, fillMaxWidth: true }));
                        d.push(ctx.UI.Row({ spacing: 8 }, [
                            BTN({ weight: 1, onClick: function () { return opCopy(_rv.token); } }, [TXT({ text: "复制令牌" })]),
                            BTN({ weight: 1, onClick: function () { revealState.set(null); } }, [TXT({ text: "收起" })]),
                        ]));
                    } else {
                        d.push(ctx.UI.TextField({ value: a.tokenFull || a.accessTokenPreview || "", label: "访问令牌（只读，可长按选中复制）", onValueChange: function () {}, readOnly: true, singleLine: false, maxLines: 2, fillMaxWidth: true }));
                        if (a.tokenFull) { d.push(IBTN({ icon: "content_copy", onClick: function () { return opCopy(a.tokenFull); } })); }
                    }
                    d.push(ctx.UI.Row({ spacing: 8 }, [
                        BTN({ weight: 1, onClick: function () { return opRegenConfirm(a); } }, [TXT({ text: regState.value === a.name ? "确认刷新？" : "令牌刷新" })]),
                        BTN({ weight: 1, onClick: function () {
                            askCfm({
                                kind: "token_clear", account: a.name,
                                title: "清除令牌",
                                text: "清除「" + a.name + "」的访问令牌？\n\n清除后外部程序带着旧令牌会被拒绝；如果网关正对外开放，会自动切回仅本机。",
                                ok: "清除"
                            });
                        } }, [TXT({ text: "清除令牌" })])
                    ]));
                    d.push(HINT("清除后可手动自定义令牌"));
                } else {
                    d.push(BTN({ onClick: function () { setEd(a.name, { __ed_pub: !e.__ed_pub }); } }, [TXT({ text: e.__ed_pub ? "收起" : "手动填写令牌" })]));
                                        d.push(lockField(a, e, "pub", "token", "自定义访问令牌", a.token || "", "手动输入或点随机生成"));
                    d.push(ctx.UI.Row({ spacing: 8 }, [
                        BTN({ weight: 1, onClick: function () { return opRegenConfirm(a); } }, [TXT({ text: regState.value === a.name ? "确认生成？" : "随机生成" })]),
                        BTN({ weight: 1, onClick: function () { setEd(a.name, { token: "" }); } }, [TXT({ text: "清除" })])
                    ]));
                }
            }

            // 回复与接收：默认收起。策略项多，展开会把这些不常用的设置顶在常用项前面。
            var _recvOpen = (e.__recv === true);
            d.push(SECT("回复与接收", _recvOpen, function () { setEd(a.name, { __recv: !_recvOpen }); }));
            if (_recvOpen) {
            d.push(ROW([
                TXT({ text: "Waifu 切条（按插件分句发送）", style: "bodyMedium", weight: 1 }),
                ctx.UI.Switch({ checked: a.waifuSplit === true, onCheckedChange: function (v) { return opSetOption(a, { waifuSplit: !!v }); } })
            ]));
            d.push(TXT({
                text: a.waifuSplit ? "已开启：回复交给 Waifu 模式插件切句，逐条气泡发送；没装或调用失败时自动回退" : "已关闭：只有超过 1500 字时才按标点机械切分",
                style: "labelSmall", color: "onSurfaceVariant"
            }));

            // 角色卡：这个账号新建对话时用哪张卡（拿的是 Operit 的角色卡插件）。
            // 只有「新建对话」那一刻生效，已存在的对话不受影响 —— 想换就解绑后重新建。
            d.push(rolesPick(a));
            d.push(HINT(String(a.charSel || "") ? "已绑定 " + String(a.charSel).replace(/^(card|group):/, "") + "：这个账号新建的对话会用这张卡" : "不绑定：对话用默认身份。选了之后只对新建对话生效"));

            // 通道标记：决定注入对话的正文末尾带不带 [QQ qq-1] 这一行。
            // 和「回复与接收」一样收在开关下面：打开后再逐项勾选要显示什么。
            d.push(ROW([
                TXT({ text: "消息带通道标记", style: "bodyMedium", weight: 1 }),
                ctx.UI.Switch({ checked: a.chanTag !== false, onCheckedChange: function (v) { return opSetOption(a, { chanTag: !!v }); } })
            ]));
            if (a.chanTag === false) {
                d.push(HINT("已关闭：只把对方原话交给对话，末尾不加任何标记"));
            } else {
                var _tagOnOf = function (k) { return (k === "tagId") ? (a.tagId === true) : (a[k] !== false); };
                var _tagOpts = [["tagChan", "通道"], ["tagAcc", "账号名"], ["tagScene", "群聊/私聊"], ["tagId", "对方 ID"]];
                // 2×2 勾选网格。原来是一排 4 个分段按钮：字数不齐时会被压成一条细条，
                // 跟上下那些「开关 + 一行说明」的排版也不统一。勾选框更贴合
                // 「先打开总开关、再选要显示哪几段」的语义。
                var _tagCells = [];
                for (var _ti = 0; _ti < _tagOpts.length; _ti++) {
                    (function (k, lb) {
                        _tagCells.push(ctx.UI.Row({ weight: 1, verticalAlignment: "center", spacing: 2, paddingVertical: 2 }, [
                            CHK(_tagOnOf(k), function () {
                                var np = {}; np[k] = !_tagOnOf(k);
                                return opSetOption(a, np);
                            }),
                            TXT({ text: lb, style: "bodyMedium" })
                        ]));
                    })(_tagOpts[_ti][0], _tagOpts[_ti][1]);
                }
                for (var _tg = 0; _tg < _tagCells.length; _tg += 2) {
                    var _pair = [_tagCells[_tg]];
                    if (_tagCells[_tg + 1]) _pair.push(_tagCells[_tg + 1]);
                    d.push(ctx.UI.Row({ spacing: 4, fillMaxWidth: true }, _pair));
                }
                // 自定义后缀：接在自动标记后面。把上面四段全部关掉、只填这里，
                // 就得到完全自定义的一行（等于把默认标记整个换掉）。
                d.push(ctx.UI.Row({ spacing: 8, verticalAlignment: "center" }, [
                    ctx.UI.TextField({
                        value: (e.tagSuffix !== undefined) ? String(e.tagSuffix) : String(a.tagSuffix || ""),
                        label: "自定义后缀（可留空）",
                        placeholder: "如 ——来自QQ，或 {chan}·{acc}",
                        onValueChange: function (v) { setEd(a.name, { tagSuffix: String(v) }); },
                        singleLine: true,
                        weight: 1
                    }),
                    IBTN({ icon: "save", onClick: function () { return opSaveTagSuffix(a); } })
                ]));
                d.push(HINT("可用占位符：{chan} 通道名、{acc} 账号、{scene} 群聊/私聊、{id} 对方 ID"));
                var _tpv = [];
                if (_tagOnOf("tagChan")) _tpv.push(typeLabel(a));
                if (_tagOnOf("tagAcc")) _tpv.push(a.name);
                // QQ 的群聊 / 私聊由消息来源决定，预览里先用「群聊」占位，实际按对方从哪来替换。
                if (_tagOnOf("tagScene") && (a.type === "qq" || a.type === "feishu")) _tpv.push("群聊");
                if (_tagOnOf("tagId")) _tpv.push("对方ID");
                // 预览把自定义后缀也算进去：改的时候能直接看到最终长什么样。
                var _sfxPrev = String((e.tagSuffix !== undefined) ? e.tagSuffix : (a.tagSuffix || "")).trim()
                    .replace(/\{chan\}/g, typeLabel(a))
                    .replace(/\{acc\}/g, String(a.name || ""))
                    .replace(/\{scene\}/g, "群聊")
                    .replace(/\{id\}/g, "对方ID");
                var _prevLine = (_tpv.length ? ("[" + _tpv.join(" ") + "]") : "")
                    + (_sfxPrev ? ((_tpv.length ? " " : "") + _sfxPrev) : "");
                d.push(TXT({
                    text: _prevLine
                        ? ("效果：正文下一行显示  " + _prevLine)
                        : "全都关掉了，等于不加标记",
                    style: "labelSmall", color: _prevLine ? "primary" : "error"
                }));
                var _tips = [];
                if (_tagOnOf("tagScene")) _tips.push((a.type === "qq" || a.type === "feishu") ? "群聊/私聊按消息来源自动替换" : "这个通道拿不到群聊/私聊信息");
                if (_tagOnOf("tagId")) _tips.push("对方 ID 是发消息人的 openid，不是机器人 AppID");
                if (_tips.length) d.push(HINT(_tips.join("；")));
            }

            // QQ：两个维度 —— 什么消息算（只认 @）、谁能触发（白名单，角色或具体成员）
            if (a.type === "qq") {
                d.push(ROW([
                    TXT({ text: "只在 @ 我时回复", style: "bodyMedium", weight: 1 }),
                    ctx.UI.Switch({ checked: a.qqAtOnly !== false, onCheckedChange: function (v) { return opSetOption(a, { qqAtOnly: !!v }); } })
                ]));
                d.push(TXT({
                    text: a.qqAtOnly === false
                        ? "已关闭：群里所有消息都会接收并回复，不要求 @（人多时会很吵、也费额度）"
                        : "已开启：只有 @ 机器人 的消息才处理，其余消息只在日志里留一行",
                    style: "labelSmall", color: a.qqAtOnly === false ? "error" : "onSurfaceVariant"
                }));

                                // 白名单整块已移到下面独立区域（可展开/收起），这里留个占位
            }

            // 附件等待窗口：QQ/微信经常把图和文字拆成两条发，附件那条会先到。
            // 先等这么久把文字等上来，一起交给 AI；到点还没文字就单独把附件发过去。
            d.push(TXT({ text: "附件等待窗口（秒）", style: "bodyMedium", fontWeight: "bold" }));
            var _awCur = Number(a.attachWaitMs) || 5000;
            var _awSecTxt = String(Math.round(_awCur / 100) / 10);
            d.push(ctx.UI.Row({ spacing: 8, verticalAlignment: "center" }, [
                ctx.UI.TextField({
                    value: (e.attachWait !== undefined) ? String(e.attachWait) : _awSecTxt,
                    label: "秒（1~30）",
                    placeholder: "5",
                    onValueChange: function (v) { setEd(a.name, { attachWait: String(v).replace(/[^0-9.]/g, "") }); },
                    singleLine: true,
                    keyboardType: "number",
                    weight: 1
                }),
                IBTN({ icon: "save", onClick: function () { return opSaveWait(a); } })
            ]));
            d.push(TXT({
                text: "只发附件、没带文字时先等 " + _awSecTxt + " 秒，等对方把话打上来一起交给 AI；超时就单独把附件发过去。"
                    + "窗口内又发来消息会自动顺延，总时长封顶在两倍。保存后该账号重启一次生效。",
                style: "labelSmall", color: "onSurfaceVariant"
            }));

            }   // if (_recvOpen)


            // 对话绑定：整块收进二级区域，默认收起。里面三块都是同一套绑定通道，
            // 区别只在绑定键：群聊用 账号 + group_openid，私聊用 账号 + openid，
            // 剩下的（微信/公开接口、以及第一个群的种子）用账号级默认对话。
            var _bindOpen = (e.__bind === true);
            d.push(SECT("对话绑定", _bindOpen, function () { setEd(a.name, { __bind: !_bindOpen }); }));
            if (_bindOpen) {
            // 会话列表：群和私聊混在一张表里，每项都能单独绑一个对话。
            // 绑定键就是 kind + key；把同一个对话绑给多个会话不做去重，用户自己决定。
            if (a.type === "qq") {
                var _ss = Array.isArray(a.qqSessions) ? a.qqSessions : [];
                d.push(ROW([
                    TXT({ text: "会话" + (_ss.length ? "（" + _ss.length + "）" : ""), style: "bodyMedium", fontWeight: "bold", weight: 1 }),
                    IBTN({ icon: "refresh", onClick: function () { msgState.set("已刷新"); return refresh(); } })
                ]));
                if (!_ss.length) {
                    d.push(HINT("还没有会话，等群或私聊来一条消息"));
                } else {
                    _ss.forEach(function (ss) {
                        var _isG = (ss.kind === "group");
                        var _sk = (_isG ? "group:" : "c2c:") + String(ss.key);
                        var _bnd = String(ss.chatId || "");
                        // 一行装完：[绑定/解绑] [删除] 账号名 类型 绑定的对话 ID 尾部
                        // 绑定态用链条图标：未绑 = link（点它去连），已绑 = link_off（点它断开）。
                        // 图标名是 Material 的 link / link_off，两个按钮都是固定尺寸，不再挤行。
                        var _act = _bnd
                            ? IBTN({
                                icon: "link_off",
                                tint: "onSurfaceVariant",
                                onClick: function () {
                                    askCfm({
                                        kind: "sess_unbind",
                                        account: a.name,
                                        group: _isG ? ss.key : "",
                                        peer: _isG ? "" : ss.key,
                                        title: "解除绑定",
                                        text: "把「" + _nm + "」和对话「" + (_bnd ? _bnd.slice(0, 8) : "") + "」断开？\n\n"
                                            + "断开后这个会话再来消息会新建一个对话，旧对话本身不会被删除。",
                                        ok: "解除绑定"
                                    });
                                }
                            })
                            : IBTN({
                                icon: "link",
                                tint: "primary",
                                onClick: function () {
                                    sessBindState.set(_sk);
                                    chatsForState.set("session");
                                    msgState.set("在下面挑一个对话");
                                    return opLoadChats();
                                }
                            });
                        var _nm = _isG
                            ? ("群 " + String(ss.key).slice(0, 8))
                            : String(ss.nick || String(ss.key).slice(0, 8));
                        var _st = _isG ? "群聊" : ((ss.allowed === false) ? "未授权" : "私聊");
                        var _stC = (_isG || ss.allowed !== false) ? "primary" : "error";
                        var _rm = IBTN({
                            icon: "delete",
                            tint: "error",
                            onClick: function () {
                                askCfm({
                                    kind: "sess_hide",
                                    account: a.name,
                                    key: _sk,
                                    title: "移除会话",
                                    text: "把「" + _nm + "」从列表里移除？\n\n"
                                        + "移除期间它的消息仍按白名单规则处理；等它下次发来消息，这个会话会自动回到列表。已绑定的对话不会解绑。",
                                    ok: "移除"
                                });
                            }
                        });
                        d.push(ctx.UI.Row({ verticalAlignment: "center", spacing: 4, padding: 3, background: "surfaceVariant" }, [
                            _act,
                            _rm,
                            TXT({ text: _nm, style: "labelSmall", weight: 1 }),
                            TXT({ text: _st, style: "labelSmall", color: _stC }),
                            TXT({ text: _bnd ? ("→" + _bnd.slice(0, 6)) : "", style: "labelSmall", color: "onSurfaceVariant" }),
                            HINT("…" + String(ss.key).slice(-6))
                        ]));
                    });
                }
                // 移除是永久的，不提供手动恢复：等它下次来消息时，记 ID 那一步会把它重新加回列表
                // （和「最近说过话的人」同一套逻辑：先拿到 ID，再决定要不要过滤）
                // 共用的对话选择区：点某个会话的「绑定」后出现在这里
                var _sfNow = String(sessBindState.value || "");
                if (_sfNow) {
                    var _sfName = _sfNow;
                    for (var _si = 0; _si < _ss.length; _si++) {
                        var _s0 = _ss[_si] || {};
                        if (((_s0.kind === "group" ? "group:" : "c2c:") + String(_s0.key)) !== _sfNow) continue;
                        _sfName = (_s0.kind === "group") ? ("群 " + String(_s0.key).slice(0, 8)) : String(_s0.nick || _s0.key);
                        break;
                    }
                    d.push(TXT({ text: "给「" + _sfName + "」选一个对话：", style: "labelSmall", color: "primary" }));
                    d.push(BTN({ fillMaxWidth: true, onClick: function () { sessBindState.set(""); chatsForState.set(""); } }, [TXT({ text: "取消" })]));
                    var _cl2 = (chatsForState.value === "session") ? chatsState.value : null;
                    if (_cl2 && _cl2.length) {
                        _cl2.forEach(function (c) {
                            d.push(ctx.UI.Row({ verticalAlignment: "center", spacing: 6, padding: 4, background: "surfaceVariant" }, [
                                TXT({ text: (c.title || "(no title)") + "  |  " + String(c.id).slice(0, 8), style: "labelSmall", weight: 1 }),
                                IBTN({ icon: "link", tint: "primary", onClick: function () { return opPickChat(a, c); } })
                            ]));
                        });
                    } else if (_cl2) {
                        d.push(HINT("（对话列表是空的）"));
                    } else {
                        d.push(HINT("（正在加载对话列表…）"));
                    }
                }
                d.push(TXT({ text: "默认对话（微信 / 公开接口用）", style: "bodyMedium", fontWeight: "bold" }));
            } else {
                d.push(TXT({ text: "当前对话", style: "bodyMedium", fontWeight: "bold" }));
            }
            if (a.chatId) {
                d.push(ctx.UI.Column({ spacing: 2 }, [
                    TXT({ text: a.chatTitle || "（无标题）", style: "bodySmall", fontWeight: "bold" }),
                    HINT("ID: " + a.chatId),
                    IBTN({
                        icon: "link_off",
                        tint: "onSurfaceVariant",
                        onClick: function () {
                            askCfm({
                                kind: "unbind",
                                account: a.name,
                                title: "解除绑定",
                                text: "断开「" + a.name + "」的默认对话？\n\n微信和公开接口都靠这个对话，断开后它们收到消息会新建一个对话。",
                                ok: "解除绑定"
                            });
                        }
                    })
                ]));
            }
            d.push(ctx.UI.Row({ spacing: 8, verticalAlignment: "center" }, [
                ctx.UI.TextField({ value: e.chatId || "", label: "对话 ID（手工输入）", placeholder: "粘贴 chatId", onValueChange: function (v) { setEd(a.name, { chatId: v }); }, singleLine: true, weight: 1 }),
                IBTN({ icon: "link", tint: "primary", onClick: function () { return opBind(a); } })
            ]));
            d.push(BTN({ fillMaxWidth: true, onClick: function () { sessBindState.set(""); chatsForState.set("default"); return opLoadChats(); } }, [TXT({ text: "选择已有对话" })]));
            // 角色卡（以及别的对话级设置）只在「新建对话」那一刻生效，已存在的对话改不了。
            // 所以换卡之后必须换一个对话；给个一键入口，省得让人自己去对话列表删。
            d.push(BTN({
                fillMaxWidth: true,
                onClick: function () {
                    askCfm({
                        kind: "rebuild_chat",
                        account: a.name,
                        title: "重新建对话",
                        text: "把「" + a.name + "」名下的对话绑定全部作废，按当前设置新建一个对话？\n\n"
                            + "· 旧对话不会被删除，在对话列表里还能翻到\n"
                            + "· QQ 的每个私聊/群、飞书的每个会话，下次来消息都会各自新建对话（上下文从头开始）\n"
                            + "· 新对话会带上角色卡：" + (String(a.charSel || "") ? String(a.charSel).replace(/^(card|group):/, "") : "（当前没选，用默认身份）"),
                        ok: "重建"
                    });
                }
            }, [TXT({ text: "按当前设置重新建对话" })]));
            if (String(a.charSel || "")) {
                d.push(HINT("换了角色卡要重建对话才会生效：角色卡只在新建对话时注入，旧对话改不了。"));
            }
            var _dl = (chatsForState.value === "default") ? chatsState.value : null;
            if (_dl && _dl.length) {
                _dl.forEach(function (c) {
                    d.push(ctx.UI.Row({ verticalAlignment: "center", spacing: 6, padding: 4, background: "surfaceVariant" }, [
                        TXT({ text: (c.title || "(no title)") + "  |  " + String(c.id).slice(0, 8), style: "labelSmall", weight: 1 }),
                        IBTN({ icon: "link", tint: "primary", onClick: function () { return opPickChat(a, c); } })
                    ]));
                });
            } else if (_dl) {
                d.push(HINT("（对话列表是空的）"));
            } else {
                d.push(HINT("（点上方按钮加载对话列表）"));
            }
            d.push(BTN({ fillMaxWidth: true, onClick: function () { return opSaveCred(a); } }, [TXT({ text: "保存" })]));
            }   // if (_bindOpen)
            // 白名单：单独一块，可展开/收起。开关关掉 = 谁都能用，打开 = 只认名单里的。
            if (a.type === "qq") {
                var _qqAllow = (a.qqAllow || []).slice();
                var _qqHas = function (it) { return _qqAllow.indexOf(it) >= 0; };
                var _qqAllowOn = (a.qqAllowOn !== false);
                var _allowOpen = (e.__allow === true);
                // 数据源跟下面「对话绑定」完全同一份：那边显示全部（群 + 私聊），
                // 这里只挑 kind=c2c 的个人，群不参与白名单（群消息的触发权看的是发消息的人）。
                var _ssW = Array.isArray(a.qqSessions) ? a.qqSessions : [];
                var _c2cList = [];
                for (var _wi = 0; _wi < _ssW.length; _wi++) {
                    if (_ssW[_wi] && _ssW[_wi].kind === "c2c") _c2cList.push(_ssW[_wi]);
                }
                d.push(SECT("白名单", _allowOpen, function () { setEd(a.name, { __allow: !_allowOpen }); },
                    (_qqAllowOn ? ("开 · " + _qqAllow.length + " 项") : "关 · 全部放行")));
                if (_allowOpen) {
                    d.push(ROW([
                        TXT({ text: "只接受名单里的人", style: "bodyMedium", weight: 1 }),
                        ctx.UI.Switch({ checked: _qqAllowOn, onCheckedChange: function (v) { return opSetOption(a, { qqAllowOn: !!v }); } })
                    ]));
                    d.push(TXT({
                        text: _qqAllowOn
                            ? "已打开：群聊和私聊都只认名单里的人或角色，其他人的消息直接丢弃。名单为空 = 谁都不放行。"
                            : "已关闭：谁发来的消息都收，不限制发送者（群聊仍受上面「只在 @ 我时回复」约束）。",
                        style: "labelSmall", color: _qqAllowOn ? "onSurfaceVariant" : "error"
                    }));
                    if (_qqAllowOn && !_qqAllow.length) {
                        d.push(TXT({ text: "⚠ 名单是空的，现在谁都不放行。从下面「最近说过话的人」点「加入」补上", style: "labelSmall", color: "error" }));
                    }
                    var _qqRoleBtn = function (key, label) {
                        var _on = _qqHas("role:" + key);
                        return SEG(_on, label, function () {
                            // 加上是「放行」，不用确认；取消是「收回权限」，走弹窗
                            if (!_on) return opAllowItem(a, "role:" + key, true);
                            askCfm({
                                kind: "allow_off", account: a.name, item: "role:" + key,
                                title: "取消「" + label + "」",
                                text: "不再按「" + label + "」身份放行？\n\n取消后，只有名单里写明的具体 ID 能进来。",
                                ok: "取消放行"
                            });
                        }, "labelLarge");
                    };
                    d.push(ctx.UI.Row({ spacing: 6, fillMaxWidth: true }, [
                        _qqRoleBtn("owner", "群主"),
                        _qqRoleBtn("admin", "管理员")
                    ]));

                    // 已允许的成员：名单里可能有界面上还没见过的人（手填的），所以按名单遍历
                    var _qqIds = [];
                    for (var _qa = 0; _qa < _qqAllow.length; _qa++) {
                        var _qs0 = String(_qqAllow[_qa] || "");
                        if (_qs0.indexOf("role:") === 0) continue;
                        _qqIds.push(_qs0.indexOf("id:") === 0 ? _qs0.slice(3) : _qs0);
                    }
                    if (_qqIds.length) {
                        d.push(HINT("已允许的成员（" + _qqIds.length + "）"));
                        for (var _qb = 0; _qb < _qqIds.length; _qb++) {
                            (function (rawId) {
                                var show = String(rawId).slice(0, 8) + "…";
                                for (var _qc = 0; _qc < _c2cList.length; _qc++) {
                                    if (String(_c2cList[_qc].key) === rawId) {
                                        show = (String(_c2cList[_qc].nick || "无昵称")) + " · " + String(rawId).slice(0, 8) + "…";
                                        break;
                                    }
                                }
                                d.push(ctx.UI.Row({ verticalAlignment: "center", spacing: 6, padding: 4, background: "surfaceVariant" }, [
                                    TXT({ text: show, style: "labelSmall", weight: 1 }),
                                    IBTN({ icon: "delete", tint: "error", onClick: function () {
                                        askCfm({
                                            kind: "allow_off", account: a.name, item: "id:" + rawId,
                                            title: "移出白名单",
                                            text: "把「" + show + "」移出白名单？\n\n白名单开着时，他发来的消息会被直接丢弃。",
                                            ok: "移出"
                                        });
                                    } })
                                ]));
                            })(_qqIds[_qb]);
                        }
                    }

                    // 可以加进名单的人：和「对话绑定」同一份数据里的私聊项，只显示个人 ID
                    d.push(HINT("最近说过话的人"));
                    if (!_c2cList.length) {
                        d.push(HINT("（还没记录，让对方先发一条消息，这里就会出现）"));
                    } else {
                        for (var _qd = 0; _qd < _c2cList.length; _qd++) {
                            (function (p) {
                                if (!p || !p.key) return;
                                var inList = (p.allowed === true) || _qqHas("id:" + p.key);
                                d.push(ctx.UI.Row({ verticalAlignment: "center", spacing: 6 }, [
                                    TXT({ text: String(p.nick || "无昵称") + " · " + String(p.key).slice(0, 8) + "…", style: "labelSmall", weight: 1 }),
                                    inList
                                        ? IBTN({ icon: "delete", tint: "error", onClick: function () {
                                            askCfm({
                                                kind: "allow_off", account: a.name, item: "id:" + p.key,
                                                title: "移出白名单",
                                                text: "把「" + String(p.nick || p.key) + "」移出白名单？\n\n白名单开着时，他发来的消息会被直接丢弃。",
                                                ok: "移出"
                                            });
                                        } })
                                        : IBTN({ icon: "check", tint: "primary", onClick: function () { return opAllowItem(a, "id:" + p.key, true); } })
                                ]));
                            })(_c2cList[_qd]);
                        }
                    }

                    // 手动添加：从别处拿到 openid 时用
                    d.push(ctx.UI.Row({ spacing: 8, verticalAlignment: "center" }, [
                        ctx.UI.TextField({
                            value: (e.qqAllowNew !== undefined) ? String(e.qqAllowNew) : "",
                            label: "手动添加 openid",
                            placeholder: "F0C0AF5E91E4420CC6285B9C05F128BC",
                            onValueChange: function (v) { setEd(a.name, { qqAllowNew: String(v) }); },
                            singleLine: true,
                            weight: 1
                        }),
                        IBTN({ icon: "check", tint: "primary", onClick: function () { return opAllowAdd(a); } })
                    ]));
                    d.push(HINT("改动会保存并重启该账号，断开几秒后自动重连"));
                }   // if (_allowOpen)
            }
            rows.push(__sectify(d));
        }

        // 详情页每段自己就是一张卡，外层不再套卡，否则卡里套卡、边框叠边框。
        if (asPage) return ctx.UI.Column({ spacing: 12 }, rows);
        // 列表卡内边距收紧：内容已经是三行薄行，不需要那么大的留白
        return ctx.UI.Card({ fillMaxWidth: true }, [ctx.UI.Column({ padding: 10, spacing: 6 }, rows)]);
    }

    function chanHeader() {
        const cnt = function (t) { return cur.filter(function (a) { return a.type === t; }).length; };
        const on = cur.filter(function (a) { return a.enabled !== false; }).length;
        const run = cur.filter(function (a) { return !!a.running; }).length;
        const bound = cur.filter(function (a) { return !!a.chatId; }).length;
        const ready = cur.filter(function (a) { return a.tokenReady; }).length;
        const mix = [];
        __chList().forEach(function (c) {
            const n = cnt(c.type);
            if (n) mix.push(c.name + " " + n);
        });
        return ctx.UI.Card({ fillMaxWidth: true }, [
            ctx.UI.Column({ padding: 14, spacing: 6 }, [
                ROW([
                    TXT({ text: "通道", style: "titleMedium", fontWeight: "bold" })
                ]),
                TXT({ text: "共 " + cur.length + " 个通道" + (mix.length ? "（" + mix.join(" · ") + "）" : ""), style: "bodyLarge", fontWeight: "bold", color: "primary" }),
                HINT("启用 " + on + " · 运行 " + run + " · 已绑定 " + bound + " · 凭证就绪 " + ready)
            ])
        ]);
    }

    function tabOverview() {
        // 类型只在「新建」这一步出现。选项来自主程序下发的通道清单，
        // 不在这里写死几种 —— 以后加通道只改 main.js 那张表，这个下拉自动多一项。
        const chList = __chList();
        let pickOne = null;
        for (let ci = 0; ci < chList.length; ci++) if (chList[ci].type === pickState.value) { pickOne = chList[ci]; break; }
        if (!pickOne) pickOne = chList[0];
        const pick = addState.value ? ctx.UI.Card({ fillMaxWidth: true }, [
            ctx.UI.Column({ padding: 12, spacing: 8 }, [
                TXT({ text: "选择通道类型", style: "bodyMedium", fontWeight: "bold" }),
                (function () {
                    if (typeof ctx.UI.DropdownMenu === "function") {
                        return ctx.UI.DropdownMenu({
                            key: "chanType", label: "通道类型", text: pickOne.name,
                            enabled: !busyState.value, fillMaxWidth: true,
                            onClick: function (i) { if (chList[i]) pickState.set(chList[i].type); }
                        }, chList.map(function (c) { return ctx.UI.Text({ text: c.name, paddingVertical: 8 }); }));
                    }
                    // 宿主没有下拉组件时退回一排按钮：宁可样式朴素，也不能整页渲染失败。
                    return ctx.UI.Row({ spacing: 6, fillMaxWidth: true }, chList.map(function (c) {
                        return BTN({ weight: 1, enabled: !busyState.value, onClick: function () { pickState.set(c.type); } }, [TXT({ text: c.name })]);
                    }));
                })(),
                pickOne.hint ? HINT(pickOne.hint) : null,
                ctx.UI.Row({ spacing: 8, fillMaxWidth: true }, [
                    KBTN({ kind: "primary", text: "创建「" + pickOne.name + "」通道", weight: 1, enabled: !busyState.value, onClick: function () { return opAdd(pickOne.type); } })
                ])
            ])
        ]) : null;
        return ctx.UI.Column({ spacing: 12 }, [
            chanHeader(),
            ctx.UI.Row({ spacing: 8 }, [
                BTN({ weight: 1, enabled: !busyState.value, onClick: function () { addState.set(!addState.value); } }, [TXT({ text: addState.value ? "取消" : "＋ 新建通道" })]),
                BTN({ weight: 1, onClick: function () { return refresh(); } }, [TXT({ text: "刷新" })])
            ]),
            pick,
            cur.length
                ? ctx.UI.Column({ spacing: 8 }, cur.map(function (a) { return accountCard(a, false); }))
                : ctx.UI.Card({ fillMaxWidth: true }, [
                    ctx.UI.Column({ padding: 16, spacing: 4 }, [
                        TXT({ text: "还没有通道", style: "bodyMedium", color: "onSurfaceVariant" }),
                        HINT("点上方「新建通道」，先选类型再创建")
                    ])
                ])
        ]);
    }

    function tabMsgs() {
        if (!cur.length) return null;
        // 这一块原来是「每个账号一行 + 一个最近消息按钮」。通道列表在上方已经把
        // 账号全列过一遍了，底部再来一遍纯属重复；通道一多，屏幕上就是一整片按钮，
        // 而且每看一个都要单独点一次。现在收成一个下拉：选谁看谁，选中即加载。
        var names = [];
        for (var mi = 0; mi < cur.length; mi++) names.push(String(cur[mi].name || ""));
        var picked = String(msgsAccState.value || "");
        if (names.indexOf(picked) < 0) picked = names[0] || "";
        var head = null;
        if (typeof ctx.UI.DropdownMenu === "function") {
            head = ctx.UI.DropdownMenu({
                key: "msgsAcc", label: "查看通道", text: picked || "（没有通道）",
                enabled: !logBusyState.value, fillMaxWidth: true,
                onClick: function (i) { if (names[i]) return opLogsByName(names[i]); }
            }, names.map(function (n) { return ctx.UI.Text({ text: n, paddingVertical: 8 }); }));
        } else {
            // 宿主没有下拉组件时退回一行：一个文字按钮，不比原来更难看。
            head = ROW([
                HINT("当前：" + (picked || "—"), { weight: 1 }),
                BTN({ enabled: !logBusyState.value, onClick: function () { return opLogsByName(picked); } }, [TXT({ text: "读取" })])
            ]);
        }
        var body = logBusyState.value ? "正在读取…" : (logState.value || "（进页面会自动读一次，也可以点右上角刷新）");
        return ctx.UI.Card({ fillMaxWidth: true }, [ctx.UI.Column({ padding: 14, spacing: 8 }, [
            ROW([
                TXT({ text: "最近收到", style: "titleSmall", fontWeight: "bold", weight: 1 }),
                HINT(logBusyState.value ? "" : "最多 12 条"),
                IBTN({ icon: "refresh", enabled: !logBusyState.value, onClick: function () { return opLogsByName(picked); } })
            ]),
            head,
            HINT(body)
        ])]);
    }

    function tabMaintain() {
        return ctx.UI.Column({ spacing: 12 }, [
            // ══ 自动转发（事件驱动）══
            ctx.UI.Card({ fillMaxWidth: true }, [
                ctx.UI.Column({ padding: 14, spacing: 8 }, [
                    ROW([
                        TXT({ text: "自动转发", style: "titleSmall", fontWeight: "bold", weight: 1 }),
                        TXT({ text: "事件驱动", style: "labelSmall", color: "primary" })
                    ]),
                    HINT("不使用定时器。每当对话进入空闲状态时，自动检查各账号队列并送入对话。"),
                    HINT("· 对话空闲 → 检查队列 → 有新消息才注入"),
                    HINT("· 微信/QQ 接收器与公开接口在需要时自动拉起"),
                    HINT("· 回复越快，检查越频繁；不占用后台资源")
                ])
            ]),
            ctx.UI.Card({ fillMaxWidth: true }, [
                ctx.UI.Column({ padding: 14, spacing: 8 }, [
                    TXT({ text: "全局操作", style: "titleSmall", fontWeight: "bold" }),
                    BTN({ fillMaxWidth: true, onClick: function () { return refresh(); } }, [TXT({ text: "刷新全部状态" })]),
                    BTN({ fillMaxWidth: true, onClick: function () {
                        askCfm({
                            kind: "log_clear",
                            title: "清理日志",
                            text: "清空运行日志？\n\n清理后之前的收发记录查不到了；正在排查问题时建议先备份。",
                            ok: "清理"
                        });
                    } }, [TXT({ text: "清理日志" })])
                ])
            ]),
            ctx.UI.Card({ fillMaxWidth: true }, [
                ctx.UI.Column({ padding: 14, spacing: 8 }, [
                    TXT({ text: "批量测试", style: "titleSmall", fontWeight: "bold" }),
                    cur.length
                        ? BTN({ fillMaxWidth: true, onClick: async function () { const list = cur.slice(); for (let i = 0; i < list.length; i++) { await opTest(list[i]); } } }, [TXT({ text: "测试本渠道全部账号" })])
                        : HINT("本渠道暂无账号")
                ])
            ]),
            ctx.UI.Card({ fillMaxWidth: true }, [
                ctx.UI.Column({ padding: 14, spacing: 4 }, [
                    TXT({ text: "运行环境", style: "titleSmall", fontWeight: "bold" }),
                    HINT("数据目录：" + ((statusState.value && statusState.value.hubDir) || "-")),
                    TXT({ text: "账号索引：" + (((statusState.value && statusState.value.indexList) || []).join(", ") || "-"), style: "labelSmall", color: "onSurfaceVariant" }),
                    HINT("核心版本：" + ((statusState.value && statusState.value.ver) || "-"))
                ])
            ])
        ]);
    }

    function tabPaths() {
        const pub = (statusState.value && statusState.value.publicCfg) || {};
        return ctx.UI.Column({ spacing: 12 }, [
            ctx.UI.Card({ fillMaxWidth: true }, [
                ctx.UI.Column({ padding: 14, spacing: 4 }, [
                    TXT({ text: "全局设置", style: "titleSmall", fontWeight: "bold" }),
                    HINT("以下配置对所有渠道统一生效")
                ])
            ]),
            ctx.UI.Card({ fillMaxWidth: true }, [
                ctx.UI.Column({ padding: 14, spacing: 4 }, [
                    TXT({ text: "说明", style: "bodyMedium", fontWeight: "bold" }),
                    HINT("· 账号凭证 / 端口 / 对话绑定在「概览」点账号的「账号设置」配"),
                    HINT("· 微信扫码登录；QQ 填 AppID+AppSecret；公开接口用随机令牌"),
                    HINT("· 这里只放跨账号通用配置")
                ])
            ])
        ]);
    }

    // [重构] 旧的四标签已取消：通用设置置顶，渠道各自独立

    const trashState = useS(ctx, "trashItems", null);
    const tickState = useS(ctx, "ticks", {});
    const purgeAskState = useS(ctx, "purgeAsk", null);
    const trashLoaded = useS(ctx, "trashLoaded", false);

    async function loadTrash() {
        try {
            const r = await RPC("bridge_core:trash_list", {});
            const p = parse(r);
            if (p && Array.isArray(p.items)) trashState.set(p.items);
            else if (p && p.success === false) errState.set(String(p.error || "回收站读取失败"));
        } catch (e) { errState.set("读取回收站失败：" + String(e && e.message ? e.message : e)); }
    }

    function CHK(on, onTap) {
        if (typeof ctx.UI.Checkbox === "function") {
            try { return ctx.UI.Checkbox({ checked: !!on, onCheckedChange: function () { return onTap(); } }); } catch (eC) { }
        }
        return IBTN({ icon: on ? "check_box" : "check_box_outline_blank", tint: on ? "primary" : "onSurfaceVariant", onClick: onTap });
    }


    function aboutLink(label, url) {
        const copyIt = function () { return opCopy(url); };
        return ctx.UI.Row({ verticalAlignment: "center", spacing: 8, fillMaxWidth: true }, [
            TXT({ text: label, style: "bodyMedium", color: "onSurfaceVariant" }),
            TXT({ text: url, style: "labelSmall", color: "onSurfaceVariant", weight: 1 }),
            BTN({ onClick: copyIt }, [TXT({ text: "复制" })])
        ]);
    }

    function tabHome() {
        const all = accounts;
        const cnt = function (t) { return all.filter(function (x) { return x.type === t; }).length; };
        const run = function (t) { return all.filter(function (x) { return x.type === t && x.running; }).length; };
        const st = statusState.value || {};
        const lines = (st.logs || []).slice(-3);
        const stat = function (label, n, r) {
            return ctx.UI.Row({ verticalAlignment: "center", spacing: 8, fillMaxWidth: true }, [
                TXT({ text: label, style: "bodyMedium", weight: 1 }),
                TXT({ text: n + " 个号", style: "bodyMedium", color: "primary", fontWeight: "bold" }),
                TXT({ text: "运行 " + r, style: "labelSmall", color: r > 0 ? "primary" : "onSurfaceVariant" })
            ]);
        };
        return ctx.UI.Column({ spacing: 12 }, [
            ctx.UI.Card({ fillMaxWidth: true }, [
                ctx.UI.Column({ padding: 16, spacing: 10 }, [
                    ROW([
                        TXT({ text: st.running ? "●" : "○", style: "bodyLarge", color: st.running ? "primary" : "onSurfaceVariant" }),
                        TXT({ text: st.running ? "引擎运行中" : "引擎已停止", style: "titleMedium", fontWeight: "bold", weight: 1 })
                    ]),
                    ctx.UI.Row({ spacing: 16 }, [
                        TXT({ text: "收到 " + (st.received || 0), style: "bodyMedium", color: "onSurfaceVariant" }),
                        TXT({ text: "回复 " + (st.replied || 0), style: "bodyMedium", color: "onSurfaceVariant" })
                    ])
                ])
            ]),
            ctx.UI.Card({ fillMaxWidth: true }, [
                ctx.UI.Column({ padding: 16, spacing: 12 }, [
                    TXT({ text: "通道", style: "titleSmall", fontWeight: "bold" })
                ].concat((function () {
                    // 原来是手写的三行（微信 / QQ / 公开接口），加飞书的时候漏了这里，
                    // 于是飞书账号在概览里完全看不见。改成按通道表生成，以后加通道不用改界面。
                    var out = [];
                    var list = __chList();
                    for (var i = 0; i < list.length; i++) {
                        if (!list[i] || !list[i].type) continue;
                        out.push(stat(list[i].name, cnt(list[i].type), run(list[i].type)));
                    }
                    return out;
                })()))
            ]),
            ctx.UI.Card({ fillMaxWidth: true }, [
                ctx.UI.Column({ padding: 16, spacing: 8 }, [
                    TXT({ text: "最近日志", style: "titleSmall", fontWeight: "bold" }),
                    HINT(lines.length ? lines.join(String.fromCharCode(10)) : "（暂无）")
                ])
            ]),
            ctx.UI.Card({ fillMaxWidth: true }, [
                ctx.UI.Column({ padding: 16, spacing: 10 }, [
                    TXT({ text: "关于", style: "titleSmall", fontWeight: "bold" }),
                    TXT({ text: "桥 · 多通道聚合", style: "bodyMedium", fontWeight: "bold" }),
                    HINT("作者 lihe233"),
                    HINT("版 本 " + ((st && st.ver) || "-")),
                    HINT("把微信 / QQ / 飞书 / 本机 API 四类通道接入 Operit 对话，统一收发与回复回传，并对外提供 OpenAI 兼容网关。"),
                    aboutLink("项目", "https://github.com/lihe233/bridge-hub"),
                    aboutLink("主页", "https://github.com/lihe233"),
                    aboutLink("B 站", "https://b23.tv/vqqqZLO")
                ])
            ])
        ]);
    }

    function tabTrash() {
        // 首次进回收站就自动取数，不用先点一次「刷新」
        if (!trashLoaded.value) { trashLoaded.set(true); void loadTrash(); }
        const items = trashState.value || [];
        const ticks = tickState.value || {};
        const chosen = items.filter(function (x) { return ticks[x.dir]; }).map(function (x) { return x.dir; });
        // 这里原本有一个局部 typeLabel，只认 wechat / qq，其余一律「公开接口」——
        // 飞书、公开接口在回收站里全显示成「公开接口」，而且它把外层那个统一的
        // typeLabel 遮蔽了。现在统一走 PLAT_OF（名字来自主程序下发的通道表）。
        const rows = [];
        rows.push(ROW([
            TXT({ text: "回收站（" + items.length + "）", style: "titleSmall", weight: 1 }),
            IBTN({ icon: "refresh", onClick: function () { return loadTrash(); } })
        ]));
        if (!items.length) {
            rows.push(HINT(trashState.value === null ? "点右上「刷新」加载回收站" : "（空）"));
        }
        items.forEach(function (it) {
            const on = !!ticks[it.dir];
            const d = new Date(it.deletedAt || 0);
            const ts = (d.getMonth() + 1) + "-" + d.getDate() + " " + d.getHours() + ":" + ("0" + d.getMinutes()).slice(-2);
            rows.push(ROW([
                CHK(on, function () { const m = Object.assign({}, ticks); if (on) delete m[it.dir]; else m[it.dir] = true; tickState.set(m); }),
                TXT({ text: "[" + PLAT_OF(it.type).name + "] " + it.name + "　" + ts, style: "labelSmall", weight: 1 })
            ]));
        });
        rows.push(ctx.UI.Row({ spacing: 8 }, [
            BTN({ weight: 1, enabled: chosen.length > 0, onClick: async function () {
                const r = await RPC("bridge_core:trash_restore", { dirs: chosen.join(",") });
                const p = parse(r); if (p && p.success === false) { errState.set(String(p.error || "恢复失败")); return; }
                tickState.set({}); await loadTrash(); await refresh();
            } }, [TXT({ text: "恢复" })]),
            BTN({ weight: 1, onClick: function () { const m = {}; items.forEach(function (x) { m[x.dir] = true; }); tickState.set(m); } }, [TXT({ text: "全选" })]),
            BTN({ weight: 1, onClick: function () { tickState.set({}); } }, [TXT({ text: "取消" })]),
            BTN({ weight: 1, enabled: chosen.length > 0, onClick: function () { purgeAskState.set(chosen.slice()); } }, [TXT({ text: "删除" })])
        ]));
        return ctx.UI.Column({ spacing: 8 }, rows);
    }

    return ctx.UI.Box({ fillMaxSize: true }, [
        ctx.UI.LazyColumn({
        onLoad: async function () {
            try {
                pageState.set(""); selState.set(""); delState.set(""); renameState.set(""); regState.set(""); qrState.set(null);
                await refresh();
            } catch (_e) {}
        },
        fillMaxSize: true,
        padding: 16,
        spacing: 12
    }, [
        pageAcc ? null : ROW([
            TXT({ text: "桥", style: "titleLarge", fontWeight: "bold", weight: 1 }),
            IBTN({ icon: "refresh", onClick: function () { return refresh(); } })
        ]),
        msgState.value ? TXT({ text: msgState.value, color: "primary", style: "labelSmall" }) : null,
        errState.value ? TXT({ text: errState.value, color: "error", style: "labelSmall" }) : null,

        // ═══ 一级导航：概览 / 通道 / 设置 ═══
        pageAcc ? null : ctx.UI.Row({ spacing: 6, fillMaxWidth: true }, [
            { key: "home", label: "概览" },
            { key: "channels", label: "通道" },
            { key: "settings", label: "设置" }
        ].map(function (c) {
            return SEG(navState.value === c.key, c.label, function () {
                navState.set(c.key); selState.set(""); qrState.set(null); delState.set("");
                if (c.key === "trash") void loadTrash();
            }, "bodyMedium");
        })),

        // ═══ 通道：列表 / 回收站（平台不再分栏） ═══
        (pageAcc || navState.value !== "channels") ? null : ctx.UI.Row({ spacing: 4, fillMaxWidth: true }, [
            SEG(chanState.value !== "trash", "通道列表", function () {
                chanState.set(""); selState.set(""); qrState.set(null); delState.set(""); addState.set(false);
            }, "labelSmall"),
            SEG(chanState.value === "trash", "回收站", function () {
                chanState.set("trash"); selState.set(""); qrState.set(null); delState.set("");
                void loadTrash();
            }, "labelSmall")
        ]),

        // ═══ 内容 ═══
        pageAcc
            ? ctx.UI.Column({ spacing: 12 }, [accountCard(pageAcc, true)])
            : navState.value === "home"
                ? ctx.UI.Column({ spacing: 12 }, [tabHome()])
                : navState.value === "settings"
                    ? ctx.UI.Column({ spacing: 12 }, [tabPaths(), tabMaintain()])
                    : (chanState.value === "trash"
                        ? ctx.UI.Column({ spacing: 12 }, [tabTrash()])
                        : ctx.UI.Column({ spacing: 12 }, [tabOverview(), tabMsgs()]))
    ].filter(Boolean)),
        exposeDialog(),
        delDialog(),
        purgeDialog(),
        cfmDialog(),
        gwDialog()
    ].filter(Boolean));
}