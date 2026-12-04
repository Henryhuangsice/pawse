import './settings.css';
import { invoke } from '@tauri-apps/api/core';
import { emitTo } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  loadConfig, onConfigChange, saveConfig, ACCESSORIES, AI_PROVIDERS, CHAT_DEFAULT_MODEL, CHAT_KEY, CHAT_KEY_SLOT, CHAT_PROVIDERS,
  LAUNCHER_KEY, PET_KINDS, REMINDER_KINDS, ROAM_PRESETS, VOICE_ENGINES, VOICE_KEY,
  type Accessory, type AiProvider, type AppConfig, type ChatProvider, type CustomPetMeta, type EveningCat, type Lang, type PetKind, type Rect01,
} from '../shared/config';
import { chatRequest, explainError, visible } from '../pet/chat';
import { listen } from '@tauri-apps/api/event';
import { locale, setLang, t } from '../shared/i18n';
import { wmoText } from '../pet/evening';
import { Animator } from '../pet/animator';
import { petSVG } from '../pet/art';
import { openCreator } from './creator';

let cfg: AppConfig;
let previews: Animator[] = [];
let saveTimer = 0;
let autostart = false;
let apps: { name: string; path: string }[] = [];
let customs: CustomPetMeta[] = [];
/** id → image data URL, loaded lazily for the thumbnails */
const thumbs = new Map<string, string>();
let keys: Record<string, boolean> = {};
let toast = '';
let memory = { summary: '', upto: 0, pending: 0 };
let testing = false;

const DAYS_ORDER = [1, 2, 3, 4, 5, 6, 0];
const check = (id: string, on: boolean, label: string) =>
  `<label class="check"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}/><span>${label}</span></label>`;
const minutes = (id: string, v: number, min: number, max: number) =>
  `<input type="number" class="num" id="${id}" value="${v}" min="${min}" max="${max}" step="1"/>`;

const app = document.querySelector<HTMLElement>('#app')!;

function render() {
  setLang(cfg.lang);
  document.title = `Pawse · ${t('settings.title')}`;
  const r = cfg.roam;
  app.innerHTML = `
    <header><h1>Pawse <span>爪憩</span></h1><span class="saved" id="saved">${t('settings.saved')} ✓</span></header>

    <section>
      <h2 class="with-action">${t('settings.pet')}<button id="importPack" class="link">${t('settings.importPack')}</button></h2>
      <div class="kinds">
        ${PET_KINDS.map((k) => `
          <button class="kind ${!cfg.pet.custom && k === cfg.pet.kind ? 'on' : ''}" data-kind="${k}">
            <div class="kind-art">${petSVG(k, cfg.pet.custom || k !== cfg.pet.kind ? {} : { hue: cfg.pet.hue, accessory: cfg.pet.accessory })}</div>
            <span>${t(`kind.${k}`)}</span>
          </button>`).join('')}
        ${customs.map((c) => `
          <button class="kind custom ${c.id === cfg.pet.custom ? 'on' : ''}" data-custom="${c.id}">
            <div class="kind-art">${thumbs.has(c.id) ? `<img src="${thumbs.get(c.id)}" alt=""/>` : ''}</div>
            <span>${escapeAttr(c.name)}</span>
          </button>`).join('')}
        <button class="kind new" id="newPet"><div class="kind-art plus">＋</div><span>${t('settings.newPet')}</span></button>
      </div>
      ${activeCustom() ? `
        <div class="row custom-tools">
          <span>${t('settings.renamePet')}</span>
          <input id="customName" maxlength="24" value="${escapeAttr(activeCustom()!.name)}"/>
          <button id="exportPet">${t('settings.exportPack')}</button>
          <button id="deletePet" class="danger">${t('settings.deletePet')}</button>
        </div>` : ''}
      <label class="row">
        <span>${t('settings.name')}</span>
        <input id="name" maxlength="24" value="${escapeAttr(cfg.pet.name)}" placeholder="${escapeAttr(t('settings.namePh', { name: activeCustom()?.name ?? t(`name.${cfg.pet.kind}`) }))}" />
      </label>
      <div class="row">
        <span>${t('settings.hue')}</span>
        <input id="hue" type="range" min="0" max="359" step="1" value="${cfg.pet.hue}" class="hue"/>
        <button id="hueReset" class="mini" ${cfg.pet.hue ? '' : 'disabled'}>${t('settings.hueReset')}</button>
      </div>
      <div class="row">
        <span>${t('settings.accessory')}</span>
        <div class="chips">${availableAccessories().map((a) =>
          `<button data-acc="${a}" class="${a === cfg.pet.accessory ? 'on' : ''}">${t(`acc.${a}`)}</button>`).join('')}</div>
      </div>
      <label class="row">
        <span>${t('settings.size')}</span>
        <input id="scale" type="range" min="0.6" max="1.6" step="0.05" value="${cfg.pet.scale}" />
        <output id="scaleOut">${Math.round(cfg.pet.scale * 100)}%</output>
      </label>
    </section>

    <section>
      <h2>${t('settings.roam')}</h2>
      <p class="desc">${t('settings.roamDesc')}</p>
      <div class="roam">
        <div class="screen" style="aspect-ratio:${screen.width}/${screen.height}">
          <div class="screen-rect" style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%"></div>
        </div>
        <div class="roam-buttons">
          ${(Object.keys(ROAM_PRESETS) as (keyof typeof ROAM_PRESETS)[]).map(
            (k) => `<button data-preset="${k}" class="${sameRect(r, ROAM_PRESETS[k]) ? 'on' : ''}">${t(`roam.${k}`)}</button>`,
          ).join('')}
          <button id="draw" class="primary">${t('settings.roamDraw')}</button>
        </div>
      </div>
    </section>

    ${toast ? `<div class="toast">${escapeAttr(toast)}</div>` : ''}
    ${workSection()}
    ${remindersSection()}
    ${launcherSection()}
    ${eveningSection()}

    <section>
      <h2>${t('settings.general')}</h2>
      ${check('autostart', autostart, t('settings.autostart'))}
      ${check('avoid', cfg.avoidActiveWindow, t('settings.avoid'))}
      <label class="row">
        <span>${t('settings.lang')}</span>
        <select id="lang">
          <option value="auto" ${cfg.lang === 'auto' ? 'selected' : ''}>${t('settings.langAuto')}</option>
          <option value="zh" ${cfg.lang === 'zh' ? 'selected' : ''}>简体中文</option>
          <option value="en" ${cfg.lang === 'en' ? 'selected' : ''}>English</option>
        </select>
      </label>
    </section>

    ${chatSection()}
    ${voiceSection()}
    ${aiSection()}

    <section class="next">
      <h2>${t('settings.next')}</h2>
      <p class="desc">${t('settings.nextDesc')}</p>
    </section>`;

  previews = [...app.querySelectorAll<SVGSVGElement>('.kind-art > svg')].map(
    (svg, i) => new Animator(svg, PET_KINDS[i]),
  );
  bind();
  void loadThumbs();
}

const activeCustom = () => customs.find((c) => c.id === cfg.pet.custom);
/** a plain picture has no known eye line, so only hats fit */
const availableAccessories = (): Accessory[] =>
  cfg.pet.custom ? ACCESSORIES.filter((a) => ['none', 'crown', 'bow'].includes(a)) : ACCESSORIES;

async function loadThumbs() {
  const missing = customs.filter((c) => !thumbs.has(c.id));
  if (!missing.length) return;
  for (const c of missing) {
    try {
      const p = await invoke<{ image: string }>('get_custom_pet', { id: c.id });
      thumbs.set(c.id, p.image);
    } catch { /* skip broken entries */ }
  }
  render();
}

function aiSection() {
  const ai = cfg.ai;
  const p = ai.provider;
  const def = p === 'dashscope' ? 'wan2.2-t2i-flash' : 'gpt-image-1';
  return `
    <section id="aiSection">
      <h2>${t('settings.ai')}</h2>
      <p class="desc">${t('settings.aiDesc')}</p>
      <div class="chips providers-row">${AI_PROVIDERS.map((x) =>
        `<button data-aiprov="${x}" class="${x === p ? 'on' : ''}">${t(`ai.${x}`)} ${keys[x] ? '✓' : ''}</button>`).join('')}</div>
      <div class="row">
        <span>${t('settings.aiKey')}</span>
        <input id="aiKey" type="password" autocomplete="off" placeholder="${escapeAttr(keys[p] ? t('settings.aiKeySaved') + ' ✓' : t('settings.aiKeyPh'))}"/>
        <button id="aiKeySave" class="mini">${t('settings.aiKeySave')}</button>
        ${keys[p] ? `<button id="aiKeyClear" class="mini">${t('settings.aiKeyClear')}</button>` : ''}
      </div>
      ${p === 'dashscope' ? `
        <label class="row"><span>${t('settings.aiRegion')}</span>
          <select id="aiRegion">
            <option value="cn" ${ai.dashscope.region === 'cn' ? 'selected' : ''}>${t('settings.aiRegionCn')}</option>
            <option value="intl" ${ai.dashscope.region === 'intl' ? 'selected' : ''}>${t('settings.aiRegionIntl')}</option>
          </select></label>` : ''}
      <label class="row"><span>${t('settings.aiModel')}</span>
        <input id="aiModel" maxlength="64" value="${escapeAttr(p === 'dashscope' ? ai.dashscope.model : ai.openai.model)}" placeholder="${escapeAttr(t('settings.aiModelPh', { model: def }))}"/></label>
    </section>`;
}

const EVE_CATS: EveningCat[] = ['eat', 'drink', 'move', 'show', 'stroll', 'home'];

function eveningSection() {
  const e = cfg.evening;
  return `
    <section>
      <h2>${t('settings.evening')}</h2>
      <p class="desc">${t('settings.eveningDesc')}</p>
      ${check('eveOn', e.enabled, t('settings.eveningOn'))}
      <fieldset ${e.enabled ? '' : 'disabled'}>
        <div class="row">
          <span>${t('settings.eveningCity')}</span>
          <input id="eveCity" maxlength="60" value="${escapeAttr(e.city)}" placeholder="${escapeAttr(t('settings.eveningCityPh'))}"/>
          <button id="eveCheck" class="mini">${t('settings.eveningCheck')}</button>
        </div>
        <label class="row"><span>${t('settings.eveningMarket')}</span>
          <select id="eveMarket">
            ${(['auto', 'cn', 'intl'] as const).map((m) => `<option value="${m}" ${e.market === m ? 'selected' : ''}>${t(`settings.eveningMarket${m === 'auto' ? 'Auto' : m === 'cn' ? 'Cn' : 'Intl'}`)}</option>`).join('')}
          </select></label>
        <p class="hint">${t('settings.eveningLikes')}</p>
        <div class="chips">${EVE_CATS.map((c) => `<button data-evecat="${c}" class="${e.likes.includes(c) ? 'on' : ''}">${t(`eveCat.${c}`)}</button>`).join('')}</div>
        ${check('eveOffer', e.offerAtClockOut, t('settings.eveningOffer'))}
        <p class="hint">${t('settings.eveningHint')}</p>
      </fieldset>
      <div class="row">
        <span>${t('settings.amapKey')}</span>
        <input id="amapKey" type="password" autocomplete="off" placeholder="${escapeAttr(keys.amap ? t('settings.aiKeySaved') + ' ✓' : t('settings.aiKeyPh'))}"/>
        <button id="amapKeySave" class="mini">${t('settings.aiKeySave')}</button>
        ${keys.amap ? `<button id="amapKeyClear" class="mini">${t('settings.aiKeyClear')}</button>` : ''}
      </div>
      <p class="hint">${t('settings.amapHint')}</p>
    </section>`;
}

function voiceSection() {
  const v = cfg.voice;
  const engineLabel = (e: (typeof VOICE_ENGINES)[number]) => {
    const slot = e === 'siliconflow' || e === 'openai' ? e : null;
    return `${t(`settings.voiceEngine.${e}`)}${slot && keys[slot] ? ' ✓' : ''}`;
  };
  return `
    <section id="voiceSection">
      <h2>🎙 ${t('menu.voice')}</h2>
      <p class="desc">${t('settings.voiceDesc', { key: VOICE_KEY })}</p>
      ${check('voiceOn', v.enabled, t('settings.voiceOn', { key: VOICE_KEY }))}
      <fieldset ${v.enabled ? '' : 'disabled'}>
        <label class="row"><span>${t('settings.voiceEngine')}</span>
          <select id="voiceEngine">
            ${VOICE_ENGINES.map((e) => `<option value="${e}" ${v.engine === e ? 'selected' : ''}>${escapeAttr(engineLabel(e))}</option>`).join('')}
          </select></label>
        <p class="hint">${t('settings.voiceEngineHint')}</p>
        <div class="proactive-row">${t('settings.voiceIdle', { n: minutes('voiceIdle', v.idleSec, 15, 300) })}</div>
      </fieldset>
    </section>`;
}

function bindVoice() {
  const $in = <T extends HTMLElement = HTMLInputElement>(id: string) => app.querySelector<T>(`#${id}`);
  const vo = (patch: Partial<AppConfig['voice']>, rerender = false) => update({ voice: { ...cfg.voice, ...patch } }, rerender);
  $in('voiceOn')?.addEventListener('change', (e) => vo({ enabled: (e.target as HTMLInputElement).checked }, true));
  $in('voiceEngine')?.addEventListener('change', (e) => vo({ engine: (e.target as HTMLSelectElement).value as AppConfig['voice']['engine'] }));
  $in('voiceIdle')?.addEventListener('change', (e) => vo({ idleSec: clampNum(e.target as HTMLInputElement, 15, 300) }));

  const keyIn = $in('amapKey');
  const saveKey = async (key: string) => {
    try {
      await invoke('set_api_key', { provider: 'amap', key });
      keys = await invoke<Record<string, boolean>>('api_key_status');
      flashToast(key ? t('settings.aiKeySaved') : t('settings.saved'));
    } catch (e) {
      flashToast(String(e));
    }
  };
  $in('amapKeySave')?.addEventListener('click', () => keyIn?.value.trim() && void saveKey(keyIn.value));
  keyIn?.addEventListener('keydown', (e) => e.key === 'Enter' && keyIn.value.trim() && void saveKey(keyIn.value));
  $in('amapKeyClear')?.addEventListener('click', () => void saveKey(''));
}

function bindEvening() {
  const $in = <T extends HTMLElement = HTMLInputElement>(id: string) => app.querySelector<T>(`#${id}`);
  const ev = (patch: Partial<AppConfig['evening']>, rerender = false) => update({ evening: { ...cfg.evening, ...patch } }, rerender);
  $in('eveOn')?.addEventListener('change', (e) => ev({ enabled: (e.target as HTMLInputElement).checked }, true));
  $in('eveOffer')?.addEventListener('change', (e) => ev({ offerAtClockOut: (e.target as HTMLInputElement).checked }));
  $in('eveMarket')?.addEventListener('change', (e) => ev({ market: (e.target as HTMLSelectElement).value as AppConfig['evening']['market'] }));
  const city = $in('eveCity');
  city?.addEventListener('change', () => ev({ city: city.value.trim() }));
  app.querySelectorAll<HTMLButtonElement>('[data-evecat]').forEach((b) => b.addEventListener('click', () => {
    const c = b.dataset.evecat as EveningCat;
    const likes = cfg.evening.likes.includes(c) ? cfg.evening.likes.filter((x) => x !== c) : [...cfg.evening.likes, c];
    ev({ likes }, true);
  }));
  $in('eveCheck')?.addEventListener('click', async () => {
    const name = city?.value.trim() ?? '';
    if (!name) return;
    ev({ city: name });
    try {
      const w = await invoke<{ place: { name: string; country: string }; temp: number; code: number }>('weather_now', { city: name, lang: locale() });
      flashToast(t('settings.eveningCityOk', { place: `${w.place.name}${w.place.country ? `, ${w.place.country}` : ''} · ${Math.round(w.temp)}°C ${wmoText(w.code, locale() === 'zh')}` }));
    } catch (e) {
      flashToast(String(e) === 'notfound' ? t('evening.cityNotFound', { city: name }) : t('evening.noWeather'));
    }
  });
}

function chatSection() {
  const c = cfg.chat;
  const p = c.provider;
  const slot = CHAT_KEY_SLOT[p];
  const model = CHAT_DEFAULT_MODEL[p];
  const persona = c.persona;
  return `
    <section id="chatSection">
      <h2>${t('settings.chat')}</h2>
      <p class="desc">${t('settings.chatDesc')}</p>
      ${check('chatOn', c.enabled, t('settings.chatOn', { key: CHAT_KEY }))}
      <fieldset ${c.enabled ? '' : 'disabled'}>
        <div class="chips providers-row">${CHAT_PROVIDERS.map((x) => {
          const sl = CHAT_KEY_SLOT[x];
          return `<button data-chatprov="${x}" class="${x === p ? 'on' : ''}">${t(`chatProv.${x}`)}${sl && sl !== 'custom' && keys[sl] ? ' ✓' : ''}</button>`;
        }).join('')}</div>
        ${p === 'ollama' ? `<p class="hint">${escapeAttr(t('settings.chatOllamaHint', { model: c.models.ollama || model }))}</p>` : ''}
        ${p === 'custom' ? `<p class="hint">${t('settings.chatCustomHint')}</p>` : ''}
        ${p === 'qwen' ? `<p class="hint">${t('settings.chatQwenKey')}</p>` : ''}
        ${p === 'zhipu' ? `<p class="hint">${escapeAttr(t('settings.chatZhipuHint', { model: c.models.zhipu || model }))}</p>` : ''}
        ${p === 'siliconflow' ? `<p class="hint">${escapeAttr(t('settings.chatSfHint', { model: c.models.siliconflow || model }))}</p>` : ''}
        ${p === 'zhipu' || p === 'siliconflow' ? `<p class="hint">${t('settings.chatFreeNote')}</p>` : ''}
        ${p === 'ollama' || p === 'custom' ? `
          <label class="row"><span>${t('settings.chatUrl')}</span>
            <input id="chatUrl" maxlength="300" value="${escapeAttr(p === 'ollama' ? c.ollamaUrl : c.customUrl)}" placeholder="https://…/v1"/></label>` : ''}
        ${slot ? `
          <div class="row">
            <span>${t('settings.aiKey')}</span>
            <input id="chatKey" type="password" autocomplete="off" placeholder="${escapeAttr(keys[slot] ? t('settings.aiKeySaved') + ' ✓' : t('settings.aiKeyPh'))}"/>
            <button id="chatKeySave" class="mini">${t('settings.aiKeySave')}</button>
            ${keys[slot] ? `<button id="chatKeyClear" class="mini">${t('settings.aiKeyClear')}</button>` : ''}
          </div>` : ''}
        ${p === 'qwen' ? `
          <label class="row"><span>${t('settings.aiRegion')}</span>
            <select id="chatRegion">
              <option value="cn" ${c.qwenRegion === 'cn' ? 'selected' : ''}>${t('settings.aiRegionCn')}</option>
              <option value="intl" ${c.qwenRegion === 'intl' ? 'selected' : ''}>${t('settings.aiRegionIntl')}</option>
            </select></label>` : ''}
        <div class="row">
          <span>${t('settings.aiModel')}</span>
          <input id="chatModel" maxlength="80" value="${escapeAttr(c.models[p])}" placeholder="${escapeAttr(model ? t('settings.aiModelPh', { model }) : '')}"/>
          <button id="chatTest" class="mini" ${testing ? 'disabled' : ''}>${testing ? t('settings.chatTesting') : t('settings.chatTest')}</button>
        </div>

        <h3>${t('settings.voice')}</h3>
        ${check('chatSpeak', c.speak, t('settings.chatSpeak'))}
        <p class="hint">${t('settings.chatSpeakHint')}</p>

        <h3>${t('settings.persona')}</h3>
        <p class="desc">${t('settings.personaDesc')}</p>
        <label class="row"><span>${t('settings.personaTraits')}</span><input id="pTraits" maxlength="200" value="${escapeAttr(persona.traits)}"/></label>
        <label class="row"><span>${t('settings.personaStyle')}</span><input id="pStyle" maxlength="200" value="${escapeAttr(persona.style)}"/></label>
        <label class="row"><span>${t('settings.personaTaboo')}</span><input id="pTaboo" maxlength="200" value="${escapeAttr(persona.taboo)}" placeholder="${escapeAttr(t('settings.personaTabooPh'))}"/></label>

        <h3>${t('settings.memory')}</h3>
        ${check('memOn', c.memory, t('settings.memoryOn'))}
        <textarea id="memSummary" rows="4" maxlength="1500" placeholder="${escapeAttr(t('settings.memorySummaryPh'))}" ${c.memory ? '' : 'disabled'}>${escapeAttr(memory.summary)}</textarea>
        <div class="row-btns">
          <button id="memSave" class="mini" ${c.memory ? '' : 'disabled'}>${t('settings.memorySave')}</button>
          <button id="memClear" class="mini danger">${t('settings.memoryClear')}</button>
        </div>

        <h3>${t('settings.proactive')}</h3>
        <div class="proactive-row">${t('settings.proactiveRow', { n: minutes('proactive', c.proactivePerDay, 0, 6) })}</div>
        <p class="hint">${t('settings.proactiveHint')}</p>
      </fieldset>
    </section>`;
}

function bindChat() {
  const $in = <T extends HTMLElement = HTMLInputElement>(id: string) => app.querySelector<T>(`#${id}`);
  const chat = (patch: Partial<AppConfig['chat']>, rerender = false) => update({ chat: { ...cfg.chat, ...patch } }, rerender);
  $in('chatOn')?.addEventListener('change', (e) => chat({ enabled: (e.target as HTMLInputElement).checked }, true));
  app.querySelectorAll<HTMLButtonElement>('[data-chatprov]').forEach((b) =>
    b.addEventListener('click', () => chat({ provider: b.dataset.chatprov as ChatProvider }, true)));
  $in('chatUrl')?.addEventListener('change', (e) => {
    const v = (e.target as HTMLInputElement).value.trim();
    chat(cfg.chat.provider === 'ollama' ? { ollamaUrl: v } : { customUrl: v });
  });
  $in('chatSpeak')?.addEventListener('change', (e) => chat({ speak: (e.target as HTMLInputElement).checked }));
  $in('chatRegion')?.addEventListener('change', (e) => chat({ qwenRegion: (e.target as HTMLSelectElement).value as 'cn' | 'intl' }));
  $in('chatModel')?.addEventListener('change', (e) =>
    chat({ models: { ...cfg.chat.models, [cfg.chat.provider]: (e.target as HTMLInputElement).value.trim() } }));

  const slot = CHAT_KEY_SLOT[cfg.chat.provider];
  const keyIn = $in('chatKey');
  const saveKey = async (key: string) => {
    if (!slot) return;
    try {
      await invoke('set_api_key', { provider: slot, key });
      keys = await invoke<Record<string, boolean>>('api_key_status');
      flashToast(key ? t('settings.aiKeySaved') : t('settings.saved'));
    } catch (e) {
      flashToast(String(e));
    }
  };
  $in('chatKeySave')?.addEventListener('click', () => keyIn?.value.trim() && void saveKey(keyIn.value));
  keyIn?.addEventListener('keydown', (e) => e.key === 'Enter' && keyIn.value.trim() && void saveKey(keyIn.value));
  $in('chatKeyClear')?.addEventListener('click', () => void saveKey(''));

  $in('chatTest')?.addEventListener('click', async () => {
    testing = true;
    render();
    try {
      const zh = cfg.lang === 'zh' || (cfg.lang === 'auto' && navigator.language.startsWith('zh'));
      const r = await invoke<{ text: string }>('chat_send', chatRequest(cfg, `t${Date.now().toString(36)}`, [
        { role: 'system', content: zh ? '用不超过 10 个字回复。' : 'Reply in under 8 words.' },
        { role: 'user', content: zh ? '你好，能听到吗？' : 'Hi, can you hear me?' },
      ], { tools: false, stream_events: false, max_tokens: 60 }));
      testing = false;
      flashToast(t('settings.chatTestOk', { reply: visible(r.text).trim().slice(0, 40) || '✓' }));
    } catch (e) {
      testing = false;
      flashToast(explainError(cfg, e));
    }
  });

  const persona = (k: keyof AppConfig['chat']['persona']) => (e: Event) =>
    chat({ persona: { ...cfg.chat.persona, [k]: (e.target as HTMLInputElement).value } });
  $in('pTraits')?.addEventListener('change', persona('traits'));
  $in('pStyle')?.addEventListener('change', persona('style'));
  $in('pTaboo')?.addEventListener('change', persona('taboo'));

  $in('memOn')?.addEventListener('change', (e) => chat({ memory: (e.target as HTMLInputElement).checked }, true));
  $in('memSave')?.addEventListener('click', async () => {
    const v = $in<HTMLTextAreaElement>('memSummary')!.value;
    await invoke('memory_set', { summary: v, upto: null });
    memory = { ...memory, summary: v.trim() };
    flashToast(t('settings.memorySaved'));
  });
  $in('memClear')?.addEventListener('click', async () => {
    if (!confirm(t('settings.memoryClearConfirm'))) return;
    await invoke('memory_clear');
    memory = { summary: '', upto: 0, pending: 0 };
    flashToast(t('settings.memoryCleared'));
  });
  $in('proactive')?.addEventListener('change', (e) =>
    chat({ proactivePerDay: clampNum(e.target as HTMLInputElement, 0, 6) }));
}

function flashToast(msg: string) {
  toast = msg;
  render();
  setTimeout(() => { if (toast === msg) { toast = ''; render(); } }, 2400);
}

function workSection() {
  const w = cfg.work;
  return `
    <section>
      <h2>${t('settings.work')}</h2>
      <p class="desc">${t('settings.workDesc')}</p>
      ${check('workOn', w.enabled, t('settings.workOn'))}
      <fieldset ${w.enabled ? '' : 'disabled'}>
        <div class="row"><span>${t('settings.days')}</span>
          <div class="days">${DAYS_ORDER.map((d) =>
            `<button data-day="${d}" class="${w.days.includes(d) ? 'on' : ''}">${t(`day.${d}` as 'day.0')}</button>`).join('')}</div>
        </div>
        <div class="row"><span>${t('settings.hours')}</span>
          <input type="time" id="start" value="${w.start}"/> ${t('settings.to')} <input type="time" id="end" value="${w.end}"/></div>
        <div class="row"><span>${t('settings.lunch')}</span>
          <input type="time" id="lunchStart" value="${w.lunchStart}"/> ${t('settings.to')} <input type="time" id="lunchEnd" value="${w.lunchEnd}"/></div>
      </fieldset>
    </section>`;
}

function remindersSection() {
  const r = cfg.reminders;
  return `
    <section>
      <h2>${t('settings.reminders')}</h2>
      <p class="desc">${t('settings.remindersDesc')}</p>
      ${REMINDER_KINDS.map((k) => `
        <div class="row reminder">
          ${check(`r-${k}`, r[k].enabled, t(`settings.${k}`))}
          <span class="every">${t('settings.every', { n: minutes(`every-${k}`, r[k].every, 5, 240) })}</span>
        </div>`).join('')}
      <div class="row wide"><span>${t('settings.away')}</span>${minutes('awayMin', r.awayMin, 1, 60)} ${t('settings.min')}</div>
      <div class="row wide"><span>${t('settings.snooze')}</span>${minutes('snoozeMin', r.snoozeMin, 1, 60)} ${t('settings.min')}</div>
      <h3>${t('settings.dnd')}</h3>
      ${check('dndMeetings', cfg.dnd.meetings, t('settings.dndMeetings'))}
      ${check('dndFullscreen', cfg.dnd.fullscreen, t('settings.dndFullscreen'))}
    </section>`;
}

function launcherSection() {
  return `
    <section>
      <h2>${t('settings.launcher')}</h2>
      <p class="desc">${t('settings.launcherDesc', { key: `<kbd>${LAUNCHER_KEY}</kbd>` })}</p>
      <datalist id="apps">${apps.map((a) => `<option value="${escapeAttr(a.name)}"></option>`).join('')}</datalist>
      <div class="launch-list">
        ${cfg.launcher.map((it, i) => `
          <div class="launch-row" data-i="${i}">
            <input class="l-name" maxlength="24" value="${escapeAttr(it.name)}" placeholder="${t('settings.launcherName')}"/>
            <input class="l-target" list="apps" value="${escapeAttr(it.target)}" placeholder="${t('settings.launcherTarget')}"/>
            <button class="l-del" title="${t('settings.launcherRemove')}">✕</button>
          </div>`).join('')}
      </div>
      ${cfg.launcher.length < 12 ? `<button id="l-add">${t('settings.launcherAdd')}</button>` : ''}
    </section>`;
}

function bind() {
  app.querySelectorAll<HTMLButtonElement>('.kind[data-kind]').forEach((b) =>
    b.addEventListener('click', () => update({ pet: { ...cfg.pet, kind: b.dataset.kind as PetKind, custom: '' } }, true)),
  );
  app.querySelectorAll<HTMLButtonElement>('.kind[data-custom]').forEach((b) =>
    b.addEventListener('click', () => {
      const accessory = ['none', 'crown', 'bow'].includes(cfg.pet.accessory) ? cfg.pet.accessory : 'none';
      update({ pet: { ...cfg.pet, custom: b.dataset.custom!, accessory } }, true);
    }),
  );
  app.querySelector('#newPet')!.addEventListener('click', () => newPet());
  const hue = app.querySelector<HTMLInputElement>('#hue')!;
  hue.addEventListener('input', () => update({ pet: { ...cfg.pet, hue: Number(hue.value) } }));
  hue.addEventListener('change', () => render());
  app.querySelector('#hueReset')!.addEventListener('click', () => update({ pet: { ...cfg.pet, hue: 0 } }, true));
  app.querySelectorAll<HTMLButtonElement>('[data-acc]').forEach((b) =>
    b.addEventListener('click', () => update({ pet: { ...cfg.pet, accessory: b.dataset.acc as Accessory } }, true)),
  );
  const customName = app.querySelector<HTMLInputElement>('#customName');
  customName?.addEventListener('change', async () => {
    const c = activeCustom();
    if (!c || !customName.value.trim()) return;
    await invoke('rename_custom_pet', { id: c.id, name: customName.value });
  });
  app.querySelector('#exportPet')?.addEventListener('click', async () => {
    const c = activeCustom();
    if (c && (await invoke<boolean>('export_custom_pet', { id: c.id }).catch(() => false))) flashToast(t('settings.exported'));
  });
  app.querySelector('#deletePet')?.addEventListener('click', async () => {
    const c = activeCustom();
    if (!c || !confirm(t('settings.deleteConfirm', { name: c.name }))) return;
    await invoke('delete_custom_pet', { id: c.id });
    update({ pet: { ...cfg.pet, custom: '' } }, true);
  });
  app.querySelector('#importPack')?.addEventListener('click', async () => {
    try {
      const meta = await invoke<CustomPetMeta | null>('import_pet_pack');
      if (meta) {
        update({ pet: { ...cfg.pet, custom: meta.id } });
        flashToast(t('settings.imported', { name: meta.name }));
      }
    } catch (e) {
      flashToast(String(e));
    }
  });

  // AI provider + key (the key goes straight to the keychain; it is never read back)
  app.querySelectorAll<HTMLButtonElement>('[data-aiprov]').forEach((b) =>
    b.addEventListener('click', () => update({ ai: { ...cfg.ai, provider: b.dataset.aiprov as AiProvider } }, true)),
  );
  const keyIn = app.querySelector<HTMLInputElement>('#aiKey')!;
  const saveKey = async (key: string) => {
    try {
      await invoke('set_api_key', { provider: cfg.ai.provider, key });
      keys = await invoke<Record<string, boolean>>('api_key_status');
      flashToast(key ? t('settings.aiKeySaved') : t('settings.saved'));
    } catch (e) {
      flashToast(String(e));
    }
  };
  app.querySelector('#aiKeySave')!.addEventListener('click', () => keyIn.value.trim() && void saveKey(keyIn.value));
  keyIn.addEventListener('keydown', (e) => e.key === 'Enter' && keyIn.value.trim() && void saveKey(keyIn.value));
  app.querySelector('#aiKeyClear')?.addEventListener('click', () => void saveKey(''));
  app.querySelector<HTMLSelectElement>('#aiRegion')?.addEventListener('change', (e) =>
    update({ ai: { ...cfg.ai, dashscope: { ...cfg.ai.dashscope, region: (e.target as HTMLSelectElement).value as 'cn' | 'intl' } } }),
  );
  const model = app.querySelector<HTMLInputElement>('#aiModel')!;
  model.addEventListener('change', () => {
    const v = model.value.trim();
    update({ ai: cfg.ai.provider === 'dashscope'
      ? { ...cfg.ai, dashscope: { ...cfg.ai.dashscope, model: v } }
      : { ...cfg.ai, openai: { model: v } } });
  });
  app.querySelector<HTMLInputElement>('#name')!.addEventListener('input', (e) =>
    update({ pet: { ...cfg.pet, name: (e.target as HTMLInputElement).value } }),
  );
  const scale = app.querySelector<HTMLInputElement>('#scale')!;
  scale.addEventListener('input', () => {
    app.querySelector('#scaleOut')!.textContent = `${Math.round(Number(scale.value) * 100)}%`;
    update({ pet: { ...cfg.pet, scale: Number(scale.value) } });
  });
  app.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((b) =>
    b.addEventListener('click', () =>
      update({ roam: { ...ROAM_PRESETS[b.dataset.preset as keyof typeof ROAM_PRESETS] } }, true),
    ),
  );
  app.querySelector('#draw')!.addEventListener('click', () => void emitTo('pet', 'edit-roam'));
  app.querySelector<HTMLSelectElement>('#lang')!.addEventListener('change', (e) =>
    update({ lang: (e.target as HTMLSelectElement).value as Lang }, true),
  );

  const $in = (id: string) => app.querySelector<HTMLInputElement>(`#${id}`)!;
  const onChange = (id: string, fn: (el: HTMLInputElement) => void) => $in(id).addEventListener('change', () => fn($in(id)));

  // work hours
  onChange('workOn', (el) => update({ work: { ...cfg.work, enabled: el.checked } }, true));
  app.querySelectorAll<HTMLButtonElement>('[data-day]').forEach((b) => b.addEventListener('click', () => {
    const d = Number(b.dataset.day);
    const days = cfg.work.days.includes(d) ? cfg.work.days.filter((x) => x !== d) : [...cfg.work.days, d];
    update({ work: { ...cfg.work, days } }, true);
  }));
  for (const id of ['start', 'end', 'lunchStart', 'lunchEnd'] as const) {
    onChange(id, (el) => el.value && update({ work: { ...cfg.work, [id]: el.value } }));
  }

  // reminders
  for (const k of REMINDER_KINDS) {
    onChange(`r-${k}`, (el) => update({ reminders: { ...cfg.reminders, [k]: { ...cfg.reminders[k], enabled: el.checked } } }));
    onChange(`every-${k}`, (el) => update({ reminders: { ...cfg.reminders, [k]: { ...cfg.reminders[k], every: clampNum(el, 5, 240) } } }));
  }
  onChange('awayMin', (el) => update({ reminders: { ...cfg.reminders, awayMin: clampNum(el, 1, 60) } }));
  onChange('snoozeMin', (el) => update({ reminders: { ...cfg.reminders, snoozeMin: clampNum(el, 1, 60) } }));
  onChange('dndMeetings', (el) => update({ dnd: { ...cfg.dnd, meetings: el.checked } }));
  onChange('dndFullscreen', (el) => update({ dnd: { ...cfg.dnd, fullscreen: el.checked } }));

  // launcher
  app.querySelectorAll<HTMLDivElement>('.launch-row').forEach((row) => {
    const i = Number(row.dataset.i);
    const edit = (patch: Partial<AppConfig['launcher'][number]>) =>
      update({ launcher: cfg.launcher.map((it, j) => (j === i ? { ...it, ...patch } : it)) });
    const name = row.querySelector<HTMLInputElement>('.l-name')!;
    const target = row.querySelector<HTMLInputElement>('.l-target')!;
    name.addEventListener('input', () => edit({ name: name.value }));
    target.addEventListener('input', () => {
      // picking an installed app fills in the name too
      const hit = apps.find((a) => a.name === target.value);
      if (hit && !name.value.trim()) { name.value = hit.name; edit({ name: hit.name, target: target.value }); }
      else edit({ target: target.value });
    });
    row.querySelector('.l-del')!.addEventListener('click', () =>
      update({ launcher: cfg.launcher.filter((_, j) => j !== i) }, true));
  });
  app.querySelector('#l-add')?.addEventListener('click', () => {
    update({ launcher: [...cfg.launcher, { name: '', target: '' }] }, true);
    app.querySelector<HTMLInputElement>('.launch-row:last-child .l-target')?.focus();
  });

  // general
  onChange('autostart', async (el) => {
    try {
      await invoke('set_autostart', { enabled: el.checked });
      autostart = el.checked;
      flashSaved();
    } catch {
      el.checked = autostart;
    }
  });
  onChange('avoid', (el) => update({ avoidActiveWindow: el.checked }));
  bindChat();
  bindEvening();
  bindVoice();
}

const clampNum = (el: HTMLInputElement, lo: number, hi: number) => {
  const v = Math.round(Math.min(hi, Math.max(lo, Number(el.value) || lo)));
  el.value = String(v);
  return v;
};

function flashSaved() {
  const s = document.querySelector('#saved');
  s?.classList.add('show');
  setTimeout(() => s?.classList.remove('show'), 1200);
}

function newPet() {
  openCreator({
    cfg,
    keys,
    onSaved: (meta) => {
      customs = [...customs.filter((c) => c.id !== meta.id), meta];
      const accessory = ['none', 'crown', 'bow'].includes(cfg.pet.accessory) ? cfg.pet.accessory : 'none';
      update({ pet: { ...cfg.pet, custom: meta.id, accessory } }, true);
    },
    onNeedKey: () => document.querySelector('#aiSection')?.scrollIntoView({ behavior: 'smooth' }),
  });
}

function update(patch: Partial<AppConfig>, rerender = false) {
  cfg = { ...cfg, ...patch };
  if (rerender) render();
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(async () => {
    // half-filled launcher rows stay on screen but aren't saved until they have a target
    await saveConfig(cfg);
    flashSaved();
  }, 180);
}

const sameRect = (a: Rect01, b: Rect01) =>
  ['x', 'y', 'w', 'h'].every((k) => Math.abs(a[k as keyof Rect01] - b[k as keyof Rect01]) < 0.005);
const escapeAttr = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function boot() {
  cfg = await loadConfig();
  [autostart, apps, customs, keys] = await Promise.all([
    invoke<boolean>('get_autostart').catch(() => false),
    invoke<{ name: string; path: string }[]>('list_apps').catch(() => []),
    invoke<CustomPetMeta[]>('list_custom_pets').catch(() => []),
    invoke<Record<string, boolean>>('api_key_status').catch(() => ({})),
  ]);
  memory = await invoke<typeof memory>('memory_get').catch(() => memory);
  render();
  await listen<CustomPetMeta[]>('custom-pets-changed', (e) => {
    customs = e.payload ?? [];
    if (!document.querySelector('.modal-back')) render();
  });
  await onConfigChange((c) => {
    // only re-render for changes made elsewhere (e.g. the on-screen roam editor)
    const focusedInput = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement;
    const roamChanged = !sameRect(c.roam, cfg.roam);
    // the saved config drops launcher rows without a target; keep the drafts being typed here
    const drafts = cfg.launcher.some((it) => !it.target.trim());
    cfg = drafts ? { ...c, launcher: cfg.launcher } : c;
    if (roamChanged || !focusedInput) render();
  });
  const loop = (now: number) => {
    previews.forEach((a) => a.update(1 / 60, now));
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') void getCurrentWindow().close();
  });
}

void boot();
