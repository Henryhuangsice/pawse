//! Speech → text for voice mode, used when the WebView has no built-in recognizer
//! (the macOS WKWebView doesn't). The frontend cuts one utterance out of the microphone
//! stream (simple voice-activity detection), encodes it as 16 kHz mono WAV and hands it
//! here; nothing is recorded or uploaded while nobody is speaking.
//!
//!   - SiliconFlow SenseVoice — free, good at Chinese; reuses the SiliconFlow chat key
//!   - OpenAI gpt-4o-mini-transcribe — reuses the OpenAI key

use std::time::Duration;

use base64::Engine;
use serde_json::Value;

use crate::genai;

/// 16 kHz × 16 bit × 60 s ≈ 1.9 MB; anything longer is not one sentence
const MAX_BYTES: usize = 4 * 1024 * 1024;

/// (url, model, keychain slot)
pub fn endpoint(provider: &str) -> Result<(&'static str, &'static str, &'static str), String> {
    match provider {
        "siliconflow" => Ok(("https://api.siliconflow.cn/v1/audio/transcriptions", "FunAudioLLM/SenseVoiceSmall", "siliconflow")),
        "openai" => Ok(("https://api.openai.com/v1/audio/transcriptions", "gpt-4o-mini-transcribe", "openai")),
        _ => Err("unknown provider".into()),
    }
}

/// SenseVoice may leave tags such as `<|zh|><|NEUTRAL|><|Speech|>` in front of the text.
pub fn clean(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("<|") {
        out.push_str(&rest[..start]);
        match rest[start..].find("|>") {
            Some(end) => rest = &rest[start + end + 2..],
            None => {
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out.trim().to_string()
}

pub async fn transcribe(provider: &str, wav_base64: &str, lang: &str) -> Result<String, String> {
    let (url, model, slot) = endpoint(provider)?;
    let key = genai::get_key(slot).map_err(|_| "nokey".to_string())?;
    let audio = base64::engine::general_purpose::STANDARD
        .decode(wav_base64.trim())
        .map_err(|e| e.to_string())?;
    if audio.len() < 44 || &audio[..4] != b"RIFF" {
        return Err("badaudio".into());
    }
    if audio.len() > MAX_BYTES {
        return Err("toolong".into());
    }
    let file = reqwest::multipart::Part::bytes(audio)
        .file_name("speech.wav")
        .mime_str("audio/wav")
        .map_err(|e| e.to_string())?;
    let mut form = reqwest::multipart::Form::new().text("model", model).part("file", file);
    if provider == "openai" {
        form = form.text("language", if lang.starts_with("zh") { "zh" } else { "en" });
    }
    let c = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let r = c.post(url).bearer_auth(key).multipart(form).send().await.map_err(|e| format!("unreachable: {e}"))?;
    let status = r.status();
    let body = r.text().await.unwrap_or_default();
    if !status.is_success() {
        let code = if status.as_u16() == 401 || status.as_u16() == 403 { "auth" } else { "http" };
        let msg = serde_json::from_str::<Value>(&body)
            .ok()
            .and_then(|v| v.pointer("/error/message").or(v.get("message")).and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| body.chars().take(160).collect());
        return Err(format!("{code} {}: {msg}", status.as_u16()));
    }
    let v: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    Ok(clean(v.get("text").and_then(Value::as_str).unwrap_or("")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_tags() {
        assert_eq!(clean("<|zh|><|NEUTRAL|><|Speech|><|withitn|>明天北京天气怎么样？"), "明天北京天气怎么样？");
        assert_eq!(clean("  hello <|en|>world "), "hello world");
        assert_eq!(clean("broken <|tag"), "broken");
        assert_eq!(clean("普通文本"), "普通文本");
    }

    #[test]
    fn endpoints() {
        assert_eq!(endpoint("siliconflow").unwrap().2, "siliconflow");
        assert_eq!(endpoint("openai").unwrap().1, "gpt-4o-mini-transcribe");
        assert!(endpoint("x").is_err());
    }

    #[test]
    fn rejects_non_wav() {
        let e = tauri::async_runtime::block_on(transcribe("nope", "AAAA", "zh")).unwrap_err();
        assert_eq!(e, "unknown provider");
    }
}
