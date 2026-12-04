/**
 * Voice mode: talk to the pet hands-free.
 *
 * - ⌃⌥V (or the menu, or 🎙 in the chat box) turns it on; ⌃⌥V again, clicking the 🎙 badge,
 *   saying “关闭语音 / 再见 / stop listening”, or a stretch of silence turns it off.
 * - What you say goes through the chat exactly like typed text: local commands first
 *   (打开微信、提醒、天气、地点…), then the chat model. The reply is read aloud, and the
 *   pet listens again once it has finished talking (so it never hears itself).
 * - Speech → text: the WebView's own recognizer when it has one; otherwise the microphone
 *   is watched locally for speech (simple voice-activity detection) and only the sentence
 *   you said is sent to SiliconFlow SenseVoice (free key) or OpenAI. Nothing is recorded or
 *   uploaded while nobody speaks, and the microphone is released when voice mode ends.
 */
import { invoke } from '@tauri-apps/api/core';
import type { AppConfig } from '../shared/config';
import { locale, t } from '../shared/i18n';
import { speakAndWait, stopSpeaking } from './speech';

export type VoiceState = 'off' | 'starting' | 'listening' | 'hearing' | 'thinking' | 'speaking';
type Engine = 'system' | 'siliconflow' | 'openai';

export interface VoiceHost {
  readonly cfg: AppConfig;
  readonly x: number;
  readonly y: number;
  readonly size: number;
  say(text: string, ms?: number): void;
  react(r: 'hop' | 'jump' | 'happy' | 'wave'): void;
  talk(ms: number): void;
  wake(): void;
  /** run what was heard through the chat; resolves with the reply (null = not sent) */
  send(text: string): Promise<string | null>;
}

interface RecEvents {
  onSpeech(): void;
  onInterim(text: string): void;
  /** one finished sentence ('' = heard something, but no words) */
  onFinal(text: string): void;
  onError(code: string): void;
}

interface Recognizer {
  start(): Promise<void>;
  /** stop listening for a moment (while the pet thinks / talks) */
  pause(): void;
  resume(): void;
  stop(): void;
}

const CLOSE_ZH = /^(?:请)?(?:关闭语音|关掉语音|退出语音|结束语音|关闭语音模式|别听了|不聊了|拜拜|再见|没事了|就这样吧?|退下吧?)[。！!，,.]*$/;
const CLOSE_EN = /^(?:please\s+)?(?:stop listening|voice off|turn off voice|goodbye|bye(?: bye)?|that's all|that is all|never mind)[.!]*$/i;
export const isClosePhrase = (s: string) => CLOSE_ZH.test(s.trim()) || CLOSE_EN.test(s.trim());

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------- the WebView's recognizer

type SR = {
  lang: string; continuous: boolean; interimResults: boolean; maxAlternatives: number;
  onstart: (() => void) | null; onend: (() => void) | null; onspeechstart: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  start(): void; stop(): void; abort(): void;
};
const SRClass = (): (new () => SR) | undefined => (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
export const hasSystemRecognizer = () => !!SRClass();

class SystemRecognizer implements Recognizer {
  private rec: SR | null = null;
  private active = false;
  private paused = false;

  constructor(private ev: RecEvents, private lang: string) {}

  start(): Promise<void> {
    const C = SRClass();
    if (!C) return Promise.reject('nosystem');
    this.active = true;
    return new Promise((resolve, reject) => {
      let started = false;
      const rec = new C();
      this.rec = rec;
      rec.lang = this.lang;
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      rec.onstart = () => { if (!started) { started = true; resolve(); } };
      rec.onspeechstart = () => this.ev.onSpeech();
      rec.onresult = (e) => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) this.ev.onFinal(r[0].transcript.trim());
          else interim += r[0].transcript;
        }
        if (interim) this.ev.onInterim(interim);
      };
      rec.onerror = (e) => {
        if (e.error === 'no-speech' || e.error === 'aborted') return;
        if (!started) { started = true; reject(e.error); return; }
        this.ev.onError(e.error);
      };
      // the recognizer stops by itself after a while; keep it going while we're listening
      rec.onend = () => {
        if (this.active && !this.paused) setTimeout(() => { if (this.active && !this.paused) try { rec.start(); } catch { /* already running */ } }, 120);
      };
      try { rec.start(); } catch (err) { reject(String(err)); }
      setTimeout(() => { if (!started) { started = true; reject('timeout'); } }, 4000);
    });
  }

  pause() { this.paused = true; try { this.rec?.abort(); } catch { /* ignore */ } }
  resume() { this.paused = false; try { this.rec?.start(); } catch { /* already running */ } }
  stop() { this.active = false; this.paused = true; try { this.rec?.abort(); } catch { /* ignore */ } this.rec = null; }
}

// ---------------------------------------------------------------- microphone + cloud recognizer

const TARGET_RATE = 16000;

/** Float32 PCM at `rate` → 16 kHz mono 16-bit WAV, base64 */
export function encodeWav(chunks: Float32Array[], rate: number): string {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const ratio = rate / TARGET_RATE;
  const outLen = Math.floor(total / ratio);
  const pcm = new Int16Array(outLen);
  // flatten once, then average each window (cheap low-pass + decimate)
  const all = new Float32Array(total);
  let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.length; }
  for (let i = 0; i < outLen; i++) {
    const a = Math.floor(i * ratio), b = Math.max(a + 1, Math.floor((i + 1) * ratio));
    let s = 0;
    for (let j = a; j < b && j < total; j++) s += all[j];
    const v = clamp(s / (b - a), -1, 1);
    pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  const buf = new ArrayBuffer(44 + pcm.byteLength);
  const dv = new DataView(buf);
  const str = (off: number, s: string) => [...s].forEach((ch, i) => dv.setUint8(off + i, ch.charCodeAt(0)));
  str(0, 'RIFF'); dv.setUint32(4, 36 + pcm.byteLength, true); str(8, 'WAVE');
  str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, TARGET_RATE, true); dv.setUint32(28, TARGET_RATE * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  str(36, 'data'); dv.setUint32(40, pcm.byteLength, true);
  new Int16Array(buf, 44).set(pcm);
  let bin = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * Voice-activity detection on RMS energy with an adaptive noise floor:
 * speech starts after ~130 ms above the threshold, ends after ~0.9 s of quiet.
 */
export class Vad {
  noise = 0.008;
  speaking = false;
  private loud = 0;
  private quietMs = 0;
  private speechMs = 0;

  constructor(private frameMs: number, private endQuietMs = 900, private maxMs = 20_000) {}

  /** → 'start' | 'end' | 'drop' (too short to be words) | null */
  push(rms: number): 'start' | 'end' | 'drop' | null {
    const thr = Math.max(0.012, this.noise * 3);
    if (!this.speaking) {
      this.noise = clamp(this.noise * 0.97 + rms * 0.03, 0.002, 0.05);
      this.loud = rms > thr ? this.loud + 1 : 0;
      if (this.loud * this.frameMs >= 130) {
        this.speaking = true;
        this.quietMs = 0;
        this.speechMs = this.loud * this.frameMs;
        return 'start';
      }
      return null;
    }
    this.speechMs += this.frameMs;
    this.quietMs = rms < thr * 0.7 ? this.quietMs + this.frameMs : 0;
    if (this.quietMs >= this.endQuietMs || this.speechMs >= this.maxMs) {
      this.speaking = false;
      this.loud = 0;
      return this.speechMs - this.quietMs < 350 ? 'drop' : 'end';
    }
    return null;
  }

  reset() { this.speaking = false; this.loud = 0; this.quietMs = 0; this.speechMs = 0; }
}

class CloudRecognizer implements Recognizer {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private proc: ScriptProcessorNode | null = null;
  private paused = false;
  private chunks: Float32Array[] = [];
  private preroll: Float32Array[] = [];

  constructor(private ev: RecEvents, private provider: 'siliconflow' | 'openai', private lang: 'zh' | 'en') {}

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) throw 'nomic';
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (e) {
      throw (e as DOMException)?.name === 'NotAllowedError' ? 'not-allowed' : 'nomic';
    }
    const ctx = new AudioContext();
    this.ctx = ctx;
    const size = 2048;
    const frameMs = (size / ctx.sampleRate) * 1000;
    const vad = new Vad(frameMs);
    const keep = Math.ceil(300 / frameMs);
    const src = ctx.createMediaStreamSource(this.stream);
    const proc = ctx.createScriptProcessor(size, 1, 1);
    this.proc = proc;
    proc.onaudioprocess = (e) => {
      if (this.paused) return;
      const x = new Float32Array(e.inputBuffer.getChannelData(0));
      let sum = 0;
      for (let i = 0; i < x.length; i++) sum += x[i] * x[i];
      const step = vad.push(Math.sqrt(sum / x.length));
      if (vad.speaking || step === 'end') this.chunks.push(x);
      else {
        this.preroll.push(x);
        if (this.preroll.length > keep) this.preroll.shift();
      }
      if (step === 'start') {
        this.chunks = [...this.preroll, ...this.chunks];
        this.preroll = [];
        this.ev.onSpeech();
      } else if (step === 'drop') {
        this.chunks = [];
      } else if (step === 'end') {
        const audio = encodeWav(this.chunks, ctx.sampleRate);
        this.chunks = [];
        vad.reset();
        this.pause();
        this.ev.onInterim('…');
        invoke<string>('stt_transcribe', { provider: this.provider, audio, lang: this.lang })
          .then((text) => this.ev.onFinal(text.trim()), (err) => this.ev.onError(String(err)));
      }
    };
    src.connect(proc);
    // a ScriptProcessor only runs while connected to the output; it writes silence
    proc.connect(ctx.destination);
    if (ctx.state === 'suspended') await ctx.resume();
  }

  pause() { this.paused = true; this.chunks = []; this.preroll = []; }
  resume() { this.paused = false; }
  stop() {
    this.paused = true;
    this.proc?.disconnect();
    this.stream?.getTracks().forEach((tr) => tr.stop());
    void this.ctx?.close().catch(() => {});
    this.proc = null; this.stream = null; this.ctx = null;
  }
}

// ---------------------------------------------------------------- voice mode

export class Voice {
  readonly el: HTMLDivElement;
  state: VoiceState = 'off';
  private rec: Recognizer | null = null;
  private lastHeard = 0;
  private idleTimer = 0;
  private heard = '';
  /** bumps every start/stop so late callbacks from an old session are ignored */
  private session = 0;

  constructor(private host: VoiceHost) {
    this.el = document.createElement('div');
    this.el.className = 'voice-badge hidden';
    this.el.setAttribute('role', 'status');
    this.el.addEventListener('click', () => this.onBadgeClick());
    document.body.appendChild(this.el);
  }

  get on() { return this.state !== 'off'; }

  toggle() { if (this.on) this.stop('manual'); else void this.start(); }

  async start() {
    if (this.on) return;
    const cfg = this.host.cfg;
    if (!cfg.voice.enabled) { this.host.say(t('voice.disabled')); return; }
    const session = ++this.session;
    this.setState('starting');
    this.host.wake();
    const lang = locale() === 'zh' ? 'zh' : 'en';
    const keys = await invoke<Record<string, boolean>>('api_key_status').catch(() => ({} as Record<string, boolean>));
    const cloud: Engine | null = cfg.voice.engine === 'siliconflow' || cfg.voice.engine === 'openai'
      ? cfg.voice.engine
      : keys.siliconflow ? 'siliconflow' : keys.openai ? 'openai' : null;
    const order: Engine[] = cfg.voice.engine === 'system' ? ['system']
      : cfg.voice.engine === 'auto' ? [...(hasSystemRecognizer() ? ['system' as const] : []), ...(cloud ? [cloud] : [])]
      : [cfg.voice.engine];

    let lastErr = order.length ? '' : 'nokey';
    for (const engine of order) {
      if (engine !== 'system' && !keys[engine]) { lastErr = 'nokey'; continue; }
      const rec = engine === 'system'
        ? new SystemRecognizer(this.events(session), lang === 'zh' ? 'zh-CN' : 'en-US')
        : new CloudRecognizer(this.events(session), engine, lang);
      try {
        await rec.start();
        if (session !== this.session) { rec.stop(); return; }
        this.rec = rec;
        lastErr = '';
        break;
      } catch (e) {
        rec.stop();
        lastErr = String(e);
        // the system recognizer may exist but be blocked: fall through to the cloud one
      }
    }
    if (session !== this.session) return;
    if (!this.rec) {
      this.setState('off');
      this.host.say(this.explain(lastErr, cfg.voice.engine), 6000);
      return;
    }
    this.lastHeard = Date.now();
    this.idleTimer = window.setInterval(() => this.checkIdle(), 1000);
    this.setState('listening');
    this.host.react('hop');
    this.host.say(t('voice.on'), 2500);
  }

  /** reason: manual (shortcut / badge), said (a goodbye phrase), idle (silence), error */
  stop(reason: 'manual' | 'said' | 'idle' | 'error' = 'manual', note = '') {
    if (!this.on) return;
    this.session++;
    this.rec?.stop();
    this.rec = null;
    clearInterval(this.idleTimer);
    if (reason === 'manual') stopSpeaking();
    this.setState('off');
    const msg = note || (reason === 'idle' ? t('voice.offIdle') : reason === 'said' ? '' : t('voice.off'));
    if (msg) this.host.say(msg, 3500);
  }

  private events(session: number): RecEvents {
    const live = () => session === this.session;
    return {
      onSpeech: () => { if (live() && this.state === 'listening') { this.lastHeard = Date.now(); this.setState('hearing'); } },
      onInterim: (text) => { if (live()) { this.lastHeard = Date.now(); this.heard = text; this.setState('hearing'); } },
      onFinal: (text) => { if (live()) void this.onFinal(text, session); },
      onError: (code) => {
        if (!live()) return;
        if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') this.stop('error', this.explain(code, this.host.cfg.voice.engine));
        else { this.host.say(this.explain(code, this.host.cfg.voice.engine), 4000); this.listenAgain(session); }
      },
    };
  }

  private async onFinal(text: string, session: number) {
    this.lastHeard = Date.now();
    if (!text) { this.listenAgain(session); return; }
    if (isClosePhrase(text)) { this.stop('said', t('voice.bye')); return; }
    this.rec?.pause();
    this.heard = text;
    this.setState('thinking');
    const reply = await this.host.send(text).catch(() => null);
    if (session !== this.session) return;
    if (reply) {
      this.setState('speaking');
      this.host.say(reply, clamp(reply.length * 220, 3000, 12000));
      this.host.talk(clamp(reply.length * 90, 800, 6000));
      await speakAndWait(reply, locale() === 'zh' ? 'zh' : 'en');
    }
    this.listenAgain(session);
  }

  private listenAgain(session: number) {
    if (session !== this.session || !this.rec) return;
    this.heard = '';
    this.lastHeard = Date.now();
    this.rec.resume();
    this.setState('listening');
  }

  private checkIdle() {
    if (this.state !== 'listening') return;
    if (Date.now() - this.lastHeard > this.host.cfg.voice.idleSec * 1000) this.stop('idle');
  }

  /** click the badge: skip the reply that's being read, otherwise turn voice mode off */
  private onBadgeClick() {
    if (this.state === 'speaking') { stopSpeaking(); return; }
    this.stop('manual');
  }

  private explain(code: string, engine: AppConfig['voice']['engine']): string {
    if (code === 'not-allowed' || code === 'service-not-allowed') return t('voice.err.denied');
    if (code === 'nomic' || code === 'audio-capture') return t('voice.err.nomic');
    if (code === 'nokey') return t('voice.err.nokey');
    if (code === 'nosystem') return t('voice.err.nosystem');
    if (code.startsWith('auth')) return t('voice.err.auth');
    if (code.startsWith('unreachable') || code === 'network') return t('voice.err.network');
    return t('voice.err.other', { detail: `${engine}: ${code}`.slice(0, 120) });
  }

  private setState(s: VoiceState) {
    this.state = s;
    this.el.classList.toggle('hidden', s === 'off');
    this.el.dataset.state = s;
    const label = s === 'hearing' || s === 'thinking' ? this.heard || t('voice.hearing') : t(`voice.state.${s === 'off' ? 'listening' : s}`);
    const icon = s === 'thinking' ? '💭' : s === 'speaking' ? '🔊' : '🎙';
    this.el.innerHTML = `<span class="vb-icon">${icon}</span><span class="vb-text">${esc(label)}</span>`;
    this.el.title = t('voice.badgeTip');
    this.position();
  }

  /** float just under the pet, where the speech bubble isn't (called every frame while on) */
  position() {
    if (!this.on) return;
    const { x, y, size: s } = this.host;
    const w = this.el.offsetWidth, h = this.el.offsetHeight;
    const left = clamp(x + s / 2 - w / 2, 8, window.innerWidth - w - 8);
    const below = y + s + 4;
    const top = below + h + 8 <= window.innerHeight ? below : clamp(y - h - 6, 8, window.innerHeight - h - 8);
    this.el.style.transform = `translate(${left.toFixed(0)}px, ${top.toFixed(0)}px)`;
  }
}
