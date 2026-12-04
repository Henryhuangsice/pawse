# 语音对话 · 查天气 · 查地点 — 技术文档

> Voice mode, weather and place lookup — technical notes (in Chinese; code identifiers are in English).

本文说明三个功能的整体设计、数据流、接口、配置和测试方法，方便以后维护和扩展。

- **语音对话**：全局快捷键 ⌃⌥V 随时开关。开着时可以直接对宠物说话，它会回答并朗读出来。
- **查天气**：可以问今天、明天、后天，任意城市都行。
- **查地点**：可以查地标、地址，或者“附近的 XX”。

三者共用聊天的那条处理链路：说出来的话转成文字以后，和打字输入走完全一样的流程。

---

## 1. 总体架构

```
          ┌──────────────── 前端（WebView，TypeScript）────────────────┐
⌃⌥V ───▶ │ voice.ts  Voice 状态机                                      │
(Rust     │   ├─ SystemRecognizer  ← Web Speech API（有就用）           │
 全局快捷键│   └─ CloudRecognizer   ← getUserMedia + VAD → WAV ──────────┼──▶ stt_transcribe ─▶ 硅基流动 / OpenAI
 emit      │          │ 文字                                             │
 toggle-   │          ▼                                                  │
 voice)    │ chat.ts  Chat.send(text)                                    │
           │   ├─ intents.ts parseIntent()  本地识别（不花 token）        │
           │   │     ├─ weather ─▶ lookup.ts lookWeather ────────────────┼──▶ weather_now  ─▶ Open-Meteo
           │   │     └─ place   ─▶ lookup.ts lookPlace  ────────────────┼──▶ places_search ─▶ Nominatim / 高德
           │   └─ 否则 → chat_send（模型），工具 get_weather / search_places 同上 │
           │          │ 回复文字                                         │
           │          ▼                                                  │
           │ speech.ts speakAndWait() ──────────────────────────────────┼──▶ tts_speak / tts_speaking（macOS say）
           │   读完 → Voice 恢复收音                                      │
           └─────────────────────────────────────────────────────────────┘
```

设计原则：

1. **能本地就本地。** 常用说法用正则在本地识别，不调用模型。朗读用系统自带的声音。识别优先用系统自带的。
2. **只发必要的数据。** 查天气只发城市名；查地点只发搜索词和城市名；云端识别只发“说话的那一句”。语音模式关着时，不会打开麦克风。
3. **Key 只放在 Rust 里。** 所有 API Key 都存在系统钥匙串，请求从 Rust 发出，Key 不会进入 WebView。

---

## 2. 文件一览

| 文件 | 作用 |
|---|---|
| `src/pet/voice.ts` | 语音模式：`Voice` 状态机、两种识别器、VAD、WAV 编码、关闭语句、🎙 徽标 |
| `src/pet/speech.ts` | 朗读；新增 `speakAndWait()`，等读完再返回 |
| `src/pet/lookup.ts` | 天气、地点结果 → 回复文字和地图链接卡片 |
| `src/pet/intents.ts` | 本地意图识别；新增 `weather` / `place` |
| `src/pet/chat.ts` | 接入新意图和模型工具；`send()` 返回回复文字；卡片渲染；🎙 按钮 |
| `src/pet/main.ts` | 创建 `Voice`、右键菜单项、`toggle-voice` 事件、徽标的命中区域 |
| `src/shared/config.ts` | `voice` 配置、`VOICE_KEY`、`VOICE_ENGINES` |
| `src/settings/main.ts` | 设置页的“语音对话”区块和高德 Key |
| `src-tauri/src/stt.rs` | 云端语音识别（multipart 上传 WAV） |
| `src-tauri/src/places.rs` | 地点搜索（Nominatim / 高德）、距离计算 |
| `src-tauri/src/weather.rs` | 新增逐日预报、多城市缓存，以及共用的 `geocode()` / `client()` |
| `src-tauri/src/tts.rs` | 新增 `speaking()` |
| `src-tauri/src/chat.rs` | 模型工具新增 `get_weather` / `search_places` |
| `src-tauri/src/lib.rs` | 新命令、⌃⌥V 快捷键 |
| `src-tauri/src/genai.rs` | 钥匙串新增 `amap` 一栏 |
| `src-tauri/Info.plist` | 麦克风和语音识别的权限说明（Tauri 打包时自动合并） |
| `src/dev/browserShim.ts` | 浏览器预览里模拟新命令 |

---

## 3. 语音对话

### 3.1 开关方式

| 操作 | 效果 |
|---|---|
| ⌃⌥V（Windows：Ctrl+Alt+V） | 开 / 关。Rust 端发出 `toggle-voice` 事件 |
| 右键菜单“🎙 语音对话 / 关闭语音” | 开 / 关 |
| 聊天框标题栏的 🎙 | 开 / 关 |
| 点击宠物下方的 🎙 徽标 | 宠物正在说话时跳过朗读，其他时候关闭 |
| 说出关闭语句 | 关闭，并回一句“好，有事再叫我～” |
| 静默超过 `voice.idleSec` 秒（默认 45 秒） | 自动关闭 |
| 设置里关闭“语音对话” | 立即关闭 |

关闭语句（`isClosePhrase`）要求整句完全匹配，句尾可以带标点：

- 中文：关闭语音、关掉语音、退出语音、结束语音、关闭语音模式、别听了、不聊了、拜拜、再见、没事了、就这样（吧）、退下（吧）
- 英文：stop listening、voice off、turn off voice、goodbye、bye (bye)、that's all、never mind

像“再见了我的朋友”这样的长句不算关闭，会照常交给聊天处理。

### 3.2 状态机

```
off ──start()──▶ starting ──识别器就绪──▶ listening ◀──────────────┐
                    │ 失败（无 Key / 无权限）                     │
                    ▼                                             │
                   off（气泡提示原因）                             │
listening ──检测到说话──▶ hearing ──整句结束──▶ thinking ──有回复──▶ speaking
                                                  │ 无回复             │ 读完
                                                  └────────────────────┴──▶ listening
任意状态 ──stop()──▶ off
```

- 进入 `thinking` / `speaking` 时会调用 `rec.pause()` 暂停收音，读完再 `resume()`，这样不会把自己的声音录进去。
- 每次 `start()` / `stop()` 都会让 `session` 加一。旧会话迟到的回调看到 `session` 不一致，就直接丢弃。这避免了“刚关闭又被一条迟到的识别结果唤醒”的竞态。
- `idleTimer` 每秒检查一次，只在 `listening` 状态下计时，所以宠物思考或说话的时间不算静默。

### 3.3 识别器的选择

`voice.engine`：`auto` | `system` | `siliconflow` | `openai`

| 设置 | 尝试顺序 |
|---|---|
| `auto` | WebView 有 `SpeechRecognition` 就先试系统识别；不行再用云端：有硅基流动 Key 用硅基流动，否则有 OpenAI Key 用 OpenAI |
| `system` | 只用系统识别 |
| `siliconflow` / `openai` | 只用对应的云端服务，需要先在聊天设置里填好 Key |

在 `auto` 模式下，如果系统识别存在但启动失败（`not-allowed`、`service-not-allowed`、4 秒超时），会自动换用云端。macOS 的 WKWebView 通常没有这个 API，所以打包后的 App 实际上走的是云端识别。

### 3.4 SystemRecognizer（Web Speech API）

- `continuous = true`，`interimResults = true`。中间结果实时显示在徽标上，最终结果交给 `onFinal`。
- 浏览器会自己定时结束识别，所以在 `onend` 里只要仍在收音、也没有暂停，就 120 ms 后重新 `start()`。
- `no-speech` / `aborted` 两种错误直接忽略；其他错误通过 `onError` 上报。

### 3.5 CloudRecognizer（麦克风 + VAD + 云端识别）

音频链路：

```
getUserMedia({echoCancellation, noiseSuppression, autoGainControl})
  → AudioContext → ScriptProcessor(2048, 单声道)
  → 每帧算 RMS → Vad.push(rms)
  → 截出一句话的 Float32 帧 → encodeWav() → base64
  → invoke('stt_transcribe', {provider, audio, lang})
```

这里没有用 AudioWorklet，因为它需要单独的模块文件，而 ScriptProcessor 在 WKWebView 和 WebView2 上都能用。ScriptProcessor 必须接到 `destination` 才会运行，它输出的是静音，不会出声。

**VAD 参数**（`Vad` 类，可单独测试）：

| 参数 | 值 | 说明 |
|---|---|---|
| 帧长 | 2048 / 采样率 | 48 kHz 下约 42.7 ms |
| 底噪 | 初始 0.008，不说话时 `noise = 0.97·noise + 0.03·rms`，限制在 0.002～0.05 | 自动适应环境噪声 |
| 阈值 | `max(0.012, noise × 3)` | |
| 开始说话 | 连续超过阈值 ≥ 130 ms | 输出 `start` |
| 结束说话 | 低于 0.7 × 阈值，持续 ≥ 900 ms | 输出 `end` |
| 最长一句 | 20 s | 到了就强制 `end` |
| 太短丢弃 | 有效语音 < 350 ms | 输出 `drop`（咳嗽、敲键盘之类） |
| 预录 | 300 ms | 开头的字不会被截掉 |

**WAV 编码**（`encodeWav`）：先平均降采样到 16 kHz，单声道，16-bit PCM，写入标准的 44 字节 RIFF 头，然后转成 base64。1 秒音频大约 32 KB。

### 3.6 云端识别（Rust：`stt.rs`）

命令：`stt_transcribe(provider, audio: base64 WAV, lang) -> String`

| provider | 接口 | 模型 | 钥匙串 |
|---|---|---|---|
| `siliconflow` | `https://api.siliconflow.cn/v1/audio/transcriptions` | `FunAudioLLM/SenseVoiceSmall`（免费） | `siliconflow` |
| `openai` | `https://api.openai.com/v1/audio/transcriptions` | `gpt-4o-mini-transcribe`，额外带 `language` | `openai` |

- 用 multipart 上传：`model` 加上 `file=speech.wav (audio/wav)`。
- 会先检查是否以 `RIFF` 开头，以及大小是否 ≤ 4 MB。
- SenseVoice 有时会在文字前面带上 `<|zh|><|NEUTRAL|>…` 这类标签，由 `clean()` 去掉。
- 错误码：`nokey`、`badaudio`、`toolong`、`unreachable: …`、`auth 401: …`、`http 4xx: …`。前端在 `Voice.explain()` 里把它们翻译成宠物能说的话。

### 3.7 朗读与“读完再听”

- macOS：`tts_speak` 启动 `say` 子进程；`tts_speaking` 用 `Child::try_wait()` 判断它是否还在运行。
- 其他平台和浏览器：用 `speechSynthesis`，看 `speaking` 属性。
- `speakAndWait()` 先等 250 ms 让声音起来，然后每 150 ms 轮询一次，最长等 60 秒。
- 语音模式下，回复**总是**会朗读，不受聊天框 🔈 开关的影响。这时 `Chat.handsFree = true`，聊天框自己不再朗读，避免读两遍。

### 3.8 界面

- 🎙 徽标显示在宠物**下方**（宠物上方是说话气泡）；下方放不下时才挪到上方。它也加入了 `set_hit_regions`，所以可以点击。
- 徽标按状态显示：🎙 在听（呼吸动画）→ 🎙 正在说话（快速闪动，显示中间结果）→ 💭 思考（显示你说的话）→ 🔊 宠物说话中。
- 设置了 `prefers-reduced-motion` 时不播放动画。

---

## 4. 查天气

### 4.1 数据（Rust：`weather.rs`）

命令：`weather_now(city, lang) -> Weather`（原有命令，现在多返回一个 `daily` 字段）

```
Open-Meteo Geocoding  /v1/search?name=城市&count=1&language=zh|en
Open-Meteo Forecast   /v1/forecast?latitude&longitude
    current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,is_day
    hourly=precipitation_probability&forecast_hours=6
    daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=3
    timezone=auto
```

返回结构：

```ts
Weather {
  place: { name, country, country_code, lat, lon }
  temp, feels, code /* WMO */, rain_chance /* 未来 6 小时最大值 */, precipitation, wind, is_day
  daily: [{ date: "YYYY-MM-DD", code, max, min, rain_chance }]  // 今天、明天、后天
}
```

缓存：

- 天气：按 `语言:城市` 缓存 30 分钟，可以同时缓存多个城市；写入时顺便清掉过期的。
- 地理编码：`geocode()` 在整个运行期间缓存，查地点时也用它。

`weather::client()` 是共用的 HTTP 客户端：连接超时 8 秒，总超时 15 秒，并带上 `User-Agent: Pawse/版本 (+仓库地址)`。Nominatim 的使用政策要求必须带 User-Agent。

### 4.2 回复（`lookup.ts`）

- `day = 0`：说当前温度、天气和体感，再说今天的最高最低温和降雨概率。
- `day = 1 / 2`：说那一天的最高最低温、天气和降雨概率。
- 附加一句提示：降雨概率 ≥ 50% 时提醒带伞；最高温 ≥ 32°C 提醒防暑；最低温 ≤ 5°C 提醒多穿。
- 没说城市时，用设置里“下班去哪儿 → 城市”；那里也没填，就提示用户说出城市或者去设置里填。

---

## 5. 查地点

### 5.1 数据（Rust：`places.rs`）

命令：`places_search(query, city, lang, market) -> PlaceResult`

```ts
PlaceResult { pois: Poi[], source: 'amap' | 'osm', city: Place | null }
Poi { name, address, lat, lon, kind, tel, distance /* 米，到城市中心 */ }
```

流程：

1. 如果填了城市，先 `geocode` 得到城市中心坐标。
2. 判断是不是国内：`market` 为 `cn` / `intl` 时直接按它来；为 `auto` 时看城市的国家代码，没有城市就看界面语言。
3. 如果在国内，并且钥匙串里有 `amap` Key，就调用**高德** `/v3/place/text?keywords&city&offset=5`。
4. 否则调用 **Nominatim** `/search?q&format=jsonv2`：
   - 有城市时，用城市中心 ±0.25°（约 25 km）作为 `viewbox`，并设 `bounded=1`，取 20 条结果，按距离排序后保留前 5 条。
   - 范围内什么都没找到（比如搜的是外地地标），就去掉范围限制再搜一次。
   - 两次请求之间至少间隔 1.1 秒，遵守 Nominatim 每秒最多一次请求的规定。
5. 计算每个地点到城市中心的距离（haversine 公式）。

高德的坑：空字段返回的是 `[]` 而不是 `""`，由 `amap_str()` 统一处理；`status != "1"` 表示出错，如果 `info` 里含 `KEY`，就当作 `auth` 错误。

### 5.2 地图链接与坐标系

| 情况 | 地点链接 | “更多结果”链接 |
|---|---|---|
| 国内 | `uri.amap.com/marker?position=lon,lat&name=…`；数据来自 OSM 时加 `&coordinate=wgs84` | `uri.amap.com/search?keyword=…&city=…` |
| 海外 | `google.com/maps/search/?api=1&query=名称 地址` | `google.com/maps/search/?api=1&query=… in 城市` |

注意：OSM 用的是 WGS-84 坐标，高德用的是 GCJ-02，两者在国内相差约 500 米。所以 OSM 的坐标放进高德链接时，必须声明 `coordinate=wgs84`。

链接都是 `data-url` 按钮，点击后调用 Rust 的 `launch` 用系统浏览器打开。

---

## 6. 本地意图识别（`intents.ts`）

识别顺序：取消提醒 → 今晚去哪 → **定时提醒** → **天气** → **地点** → 打开应用。输入超过 80 个字时，不做本地识别。

**天气**

- 中文：句子里要有 天气 / 气温 / 下雨 / 冷不冷 / 带伞 / 几度 之类的词，**并且**是在提问（怎么样、吗、查、？、会不会……），或者整句 ≤ 8 个字。这样闲聊里顺口提到“天气”不会被误判。
  - 日期：后天 → 2，明天 / 明早 / 明晚 → 1，其他 → 0。
  - 城市：先去掉时间词和“帮我查一下”这类开头，再取关键词前面 2～14 个字；“外面、这边、我这”之类不算城市。
- 英文：要有 weather / forecast / rain / umbrella… 等词，并且是在提问，或者以 weather / forecast 开头。城市取 `in|for|at <City>`。

**地点**

- 中文：
  - `X附近(有什么)?Y`，查询词是“X Y”，比如“国贸 火锅”。
  - `X在哪(里/儿)`、`去X怎么走`、`X的位置/地址`。
  - `在地图上找X`。
  - 含糊的说法会换成具体的词：好吃的 → 美食，厕所 → 公共厕所，等等。
  - 排除：“我的…”“你的…”、手机、钥匙、文件等，这些是找东西，不是找地点。
- 英文：`where is X`、`how do I get to X`、`X near me / nearby`、`find X in City`。

示例（都写在 §9 的测试脚本里）：

| 输入 | 结果 |
|---|---|
| 北京明天天气怎么样 | `{weather, city:北京, day:1}` |
| 明天要带伞吗 | `{weather, city:'', day:1}` |
| 我今天心情不好，天气也不好，烦死了啊啊啊啊 | `null`（交给聊天模型） |
| weather in Tokyo tomorrow | `{weather, city:Tokyo, day:1}` |
| 附近有什么好吃的 | `{place, query:美食}` |
| 国贸附近的火锅 | `{place, query:国贸 火锅}` |
| 我的钥匙在哪 | `null` |
| find a ramen place in London | `{place, query:ramen place, city:London}` |

## 7. 模型工具（`chat.rs` → `chat.ts runTool`）

```jsonc
get_weather   { city?: string, day?: 0|1|2 }
search_places { query: string, city?: string }
```

系统提示词里规定了：问天气就调用 `get_weather`，找地方就调用 `search_places`，不要自己编天气和地址。工具在前端执行，结果文字接在模型回复后面；地点卡片插在这条回复下方。不支持 `tools` 的小模型会自动去掉工具重试一次（原有逻辑），这时本地意图识别仍然能兜底。

---

## 8. 配置、命令、事件、权限

**配置**（`config.json`，由 `normalizeConfig` 校验）：

```ts
voice: {
  enabled: boolean      // 默认 true
  engine: 'auto' | 'system' | 'siliconflow' | 'openai'   // 默认 auto
  idleSec: number       // 15～300，默认 45
}
evening.city / evening.market   // 天气、地点也用这两项
```

**钥匙串**：新增 `amap`；语音识别复用 `siliconflow` / `openai`。

**新增的 Tauri 命令**：`places_search`、`stt_transcribe`、`tts_speaking`。`weather_now` 的返回值新增了 `daily`。

**事件**：`toggle-voice`（快捷键 ⌃⌥V，Rust 发给 pet 窗口）。

**权限**：`src-tauri/Info.plist` 声明了 `NSMicrophoneUsageDescription` 和 `NSSpeechRecognitionUsageDescription`。

- 打包后：系统会以 Pawse 的名义询问麦克风权限。
- `tauri dev`：权限会算在启动它的终端名下，要在 系统设置 › 隐私与安全性 › 麦克风 里允许“终端 / iTerm”。

---

## 9. 测试

**Rust 单元测试**（不联网）：

```bash
cd src-tauri && cargo test
```

覆盖：逐日预报解析、高德 / OSM 解析、距离计算、SenseVoice 标签清理、识别接口表。

**联网实测**（真实接口）：

```bash
cd src-tauri && cargo test -- --ignored live_ --nocapture
```

- `live_weather`：杭州天气，检查 `daily` 有 3 天。
- `live_places`：伦敦的咖啡馆（检查按距离排序）和杭州西湖。

**前端**：

```bash
npm run typecheck
```

```bash
npm run build
```

**浏览器预览**（`npm run dev` → http://localhost:1420）：`browserShim.ts` 会模拟所有新命令。可以在控制台里覆盖这些钩子：

| 钩子 | 作用 |
|---|---|
| `window.__shimWeather = (args) => Weather` | 自定义天气 |
| `window.__shimPlaces = (args) => PlaceResult` | 自定义地点 |
| `window.__shimHeard = '明天天气怎么样'` | 云端识别“听到”的内容 |
| 定义 `window.SpeechRecognition` 为假类 | 不用麦克风也能走通整个语音循环（见下例） |

```js
// 在宠物页控制台里模拟一轮语音对话
let rec; window.SpeechRecognition = class { constructor(){ rec = this } start(){ setTimeout(() => this.onstart?.(), 20) } stop(){} abort(){} };
await __TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'toggle-voice', payload: null });
rec.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: '西湖在哪' }], { isFinal: true })] });
```

VAD 和 WAV 编码也可以在控制台里单独测：

```js
const { Vad, encodeWav } = await import('/src/pet/voice.ts')
```

**真机**：

```bash
export SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk   # 只在本机 SDK 有问题时需要
npm run tauri dev
```

1. 先在设置里填：城市、硅基流动 Key；国内可选再填高德 Key。
2. 按 ⌃⌥C 用打字测：“今天天气怎么样”“明天北京会下雨吗”“西湖在哪”“附近的咖啡馆”“我的钥匙在哪”（最后这句应该交给模型，不查地图）。
3. 按 ⌃⌥V 用语音测：问天气、找地点、打开应用、定提醒；再分别用“再见”、⌃⌥V、点徽标、静默超时来关闭。

---

## 10. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| `cargo build` 报 `tapi error: malformed file … MacOSX27.0.sdk` | 本机 Command Line Tools 的 macOS 27 SDK 有问题。先执行 `export SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk`，或者重装 / 更新 Command Line Tools |
| 提示“没有麦克风权限” | 在系统设置里允许 Pawse（开发模式下是允许终端），然后重启 App |
| “语音识别需要一个 Key” | 打包后的 App 没有系统识别，需要在聊天设置里填硅基流动（免费）或 OpenAI 的 Key |
| 说话后一直显示“在听” | 环境太吵，阈值被底噪抬高了；或者说得太短（< 350 ms）被丢弃。试试离麦克风近一点 |
| 国内查地点结果很少 | OSM 的国内数据不全。在设置里填一个高德 Web 服务 Key |
| 地图上的点偏了约 500 米 | 坐标系不对：OSM 坐标放进高德链接时必须带 `coordinate=wgs84` |

## 11. 已知限制与后续

- 没有唤醒词。做唤醒词要么一直在本地离线识别，要么一直上传音频，后者有隐私问题，所以暂时不做。可以考虑接 macOS 原生的 `SFSpeechRecognizer`（设备端识别），或者一个很小的离线 KWS 模型。
- 宠物说话时不能用语音打断（为了防止自己听到自己）；可以点徽标跳过。
- 打包后的 App 里还没有用真实麦克风测过云端识别。Windows（WebView2）上也还没实测。
- 距离是到“城市中心”的距离，不是到用户所在位置。这是有意不读取定位。
