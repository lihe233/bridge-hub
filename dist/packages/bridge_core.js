/* METADATA
{
    "name": "bridge_core",
    "display_name": { "zh": "桥核心", "en": "Bridge Core" },
    "description": { "zh": "桥的核心控制：账号、绑定、凭证、队列、测试（API 2.0 移植版，接口与原版一致）。", "en": "Bridge core (API 2.0 port, same tool surface)." },
    "tools": [
        { "name": "bridge_status", "parameters": [] },
        { "name": "bridge_accounts", "parameters": [ { "name": "action", "type": "string", "required": false }, { "name": "account", "type": "string", "required": false }, { "name": "type", "type": "string", "required": false }, { "name": "new_name", "type": "string", "required": false } ] },
        { "name": "bridge_roles", "description": { "zh": "列出 Operit 里的角色卡与角色组（selection 形如 card:xx / group:xx）。要给某个通道账号绑定角色卡时，先用它查可选值，再用 bridge_config 下发 charSel。", "en": "List available character cards and card groups. Use the returned selection values with bridge_config charSel." }, "parameters": [] },
        { "name": "bridge_send_file", "description": { "zh": "把本机文件主动推给对方（图片/视频/语音/普通文件都能发）。需要主动发文件时直接调它，不用等用户索要。path 必须是绝对路径；account 留空就用最近收到消息的那个账号；to / scene 留空时按该账号最近一条消息的对端推断。", "en": "Push a local file to the current peer over the bound channel (image/video/voice/document). path must be absolute; account defaults to the most recently active one; to/scene are inferred from the last inbound message." }, "parameters": [ { "name": "path", "type": "string", "required": true, "description": { "zh": "要发送的文件绝对路径，例如 /storage/emulated/0/Download/a.png", "en": "Absolute file path" } }, { "name": "account", "type": "string", "required": false, "description": { "zh": "通道账号名，如 qq-1；留空自动选", "en": "Account name, e.g. qq-1" } }, { "name": "to", "type": "string", "required": false, "description": { "zh": "目标 openid 或群号；留空用最近一条消息的对端", "en": "Target openid / group id" } }, { "name": "scene", "type": "string", "required": false, "description": { "zh": "c2c 或 group；留空沿用最近一条消息", "en": "c2c or group" } } ] },
        { "name": "bridge_bind", "parameters": [ { "name": "account", "type": "string", "required": true }, { "name": "chat_id", "type": "string", "required": true }, { "name": "chat_title", "type": "string", "required": false }, { "name": "peer", "type": "string", "required": false }, { "name": "group", "type": "string", "required": false } ] },
        { "name": "bridge_unbind", "description": { "zh": "断开某个通道账号的对话绑定。默认只解绑「默认对话」（微信/公开接口用的那个）；rebuild=true 会把这个账号名下所有会话的绑定一起作废（QQ 私聊/群、飞书的每个会话），并按当前角色卡立刻新建一个对话。换了角色卡要让新卡生效，就用 rebuild；旧对话本身不会被删除。", "en": "Unbind an account's chat. With rebuild=true, drop every per-session binding and immediately create a fresh chat using the current character card (the old chat is kept)." }, "parameters": [ { "name": "account", "type": "string", "required": true }, { "name": "rebuild", "type": "boolean", "required": false } ] },
        { "name": "bridge_config", "parameters": [ { "name": "account", "type": "string", "required": true }, { "name": "config", "type": "string", "required": true } ] },
        { "name": "bridge_public_cfg", "parameters": [ { "name": "action", "type": "string", "required": true }, { "name": "allow_chat", "type": "string", "required": false }, { "name": "remove_chat", "type": "string", "required": false }, { "name": "clear_allowed", "type": "boolean", "required": false } ] },
        { "name": "bridge_token", "parameters": [ { "name": "account", "type": "string", "required": false }, { "name": "clear", "type": "boolean", "required": false } ] },
        { "name": "bridge_list_chats", "parameters": [] },
        { "name": "bridge_poll", "parameters": [ { "name": "account", "type": "string", "required": false } ] },
        { "name": "bridge_qr", "parameters": [ { "name": "text", "type": "string", "required": true } ] },
        { "name": "bridge_test", "parameters": [ { "name": "account", "type": "string", "required": true }, { "name": "attach", "type": "string", "required": false }, { "name": "mode", "type": "string", "required": false } ] },
        { "name": "bridge_wechat_import", "parameters": [ { "name": "account", "type": "string", "required": true } ] },
        { "name": "bridge_session_hide", "parameters": [ { "name": "account", "type": "string", "required": true }, { "name": "key", "type": "string", "required": true }, { "name": "hide", "type": "boolean", "required": false } ] }
                            ]
}
*/

Object.defineProperty(exports, "__esModule", { value: true });

var CHANNEL = "bridge_hub.service";
function call(name, params) { return ToolPkg.ipc.call(CHANNEL, { action: "tool", tool: name, params: params || {} }, { targetRuntime: "main" }); }

function mk(n) { return function (params) { return call(n, params); }; }

var NAMES = ["bridge_status","bridge_accounts","bridge_send_file","bridge_roles","bridge_bind","bridge_unbind","bridge_config","bridge_public_cfg","bridge_token","bridge_list_chats","bridge_poll","bridge_qr","bridge_test","bridge_wechat_import","bridge_session_hide"];
for (var i = 0; i < NAMES.length; i++) { exports[NAMES[i]] = mk(NAMES[i]); }