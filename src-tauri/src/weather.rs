//! Weather from Open-Meteo: free, no key, no account. Used by the after-work picks (M5)
//! and by "今天天气怎么样 / 明天北京会下雨吗" in chat and voice.
//! Only a city name is sent (to geocode it); results are cached for 30 minutes.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

const GEO: &str = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST: &str = "https://api.open-meteo.com/v1/forecast";
const TTL: Duration = Duration::from_secs(30 * 60);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Place {
    pub name: String,
    pub country: String,
    /// ISO code, e.g. "CN" — decides which sites the links go to
    pub country_code: String,
    pub lat: f64,
    pub lon: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Weather {
    pub place: Place,
    pub temp: f64,
    pub feels: f64,
    /// WMO weather code
    pub code: i64,
    /// highest chance of rain over the next 6 hours, 0–100
    pub rain_chance: i64,
    pub precipitation: f64,
    pub wind: f64,
    pub is_day: bool,
    /// today, tomorrow, the day after
    pub daily: Vec<Day>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Day {
    /// "2026-12-04"
    pub date: String,
    /// WMO weather code
    pub code: i64,
    pub max: f64,
    pub min: f64,
    /// 0–100
    pub rain_chance: i64,
}

static CACHE: Mutex<Option<HashMap<String, (Instant, Weather)>>> = Mutex::new(None);
static PLACES: Mutex<Option<HashMap<String, Place>>> = Mutex::new(None);

/// "上海市" → "上海"; geocoding knows cities by their short name
pub fn clean_city(city: &str) -> String {
    let c = city.trim();
    let c = c.strip_suffix('市').filter(|s| s.chars().count() >= 2).unwrap_or(c);
    c.chars().take(60).collect()
}

pub fn parse_place(v: &Value) -> Option<Place> {
    let r = v.get("results")?.get(0)?;
    Some(Place {
        name: r.get("name")?.as_str()?.to_string(),
        country: r.get("country").and_then(Value::as_str).unwrap_or("").to_string(),
        country_code: r.get("country_code").and_then(Value::as_str).unwrap_or("").to_string(),
        lat: r.get("latitude")?.as_f64()?,
        lon: r.get("longitude")?.as_f64()?,
    })
}

pub fn parse_weather(place: Place, v: &Value) -> Option<Weather> {
    let c = v.get("current")?;
    let f = |k: &str| c.get(k).and_then(Value::as_f64);
    let rain_chance = v
        .pointer("/hourly/precipitation_probability")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_i64).max().unwrap_or(0))
        .unwrap_or(0);
    let daily = parse_daily(v);
    Some(Weather {
        place,
        temp: f("temperature_2m")?,
        feels: f("apparent_temperature").or(f("temperature_2m"))?,
        code: c.get("weather_code").and_then(Value::as_i64).unwrap_or(0),
        rain_chance,
        precipitation: f("precipitation").unwrap_or(0.0),
        wind: f("wind_speed_10m").unwrap_or(0.0),
        is_day: c.get("is_day").and_then(Value::as_i64).unwrap_or(1) == 1,
        daily,
    })
}

fn parse_daily(v: &Value) -> Vec<Day> {
    let Some(d) = v.get("daily") else { return vec![] };
    let col = |k: &str| d.get(k).and_then(Value::as_array).cloned().unwrap_or_default();
    let (dates, codes, maxs, mins, rain) =
        (col("time"), col("weather_code"), col("temperature_2m_max"), col("temperature_2m_min"), col("precipitation_probability_max"));
    dates
        .iter()
        .enumerate()
        .filter_map(|(i, t)| {
            Some(Day {
                date: t.as_str()?.to_string(),
                code: codes.get(i).and_then(Value::as_i64).unwrap_or(0),
                max: maxs.get(i)?.as_f64()?,
                min: mins.get(i)?.as_f64()?,
                rain_chance: rain.get(i).and_then(Value::as_i64).unwrap_or(0),
            })
        })
        .collect()
}

async fn get_json(c: &reqwest::Client, url: &str, q: &[(&str, String)]) -> Result<Value, String> {
    let r = c.get(url).query(q).send().await.map_err(|_| "unreachable".to_string())?;
    if !r.status().is_success() {
        return Err(format!("http {}", r.status().as_u16()));
    }
    r.json().await.map_err(|e| e.to_string())
}

pub fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        .user_agent(concat!("Pawse/", env!("CARGO_PKG_VERSION"), " (+https://github.com/Henryhuangsice/pawse)"))
        .build()
        .map_err(|e| e.to_string())
}

/// City name → coordinates (cached for the session; cities don't move).
pub async fn geocode(c: &reqwest::Client, city: &str, lang: &str) -> Result<Place, String> {
    let city = clean_city(city);
    if city.is_empty() {
        return Err("nocity".into());
    }
    let lang = if lang.starts_with("zh") { "zh" } else { "en" };
    let key = format!("{lang}:{city}");
    if let Some(p) = PLACES.lock().unwrap().as_ref().and_then(|m| m.get(&key)) {
        return Ok(p.clone());
    }
    let geo = get_json(c, GEO, &[("name", city.clone()), ("count", "1".into()), ("language", lang.into()), ("format", "json".into())]).await?;
    let place = parse_place(&geo).ok_or("notfound")?;
    PLACES.lock().unwrap().get_or_insert_with(HashMap::new).insert(key, place.clone());
    Ok(place)
}

pub async fn now(city: &str, lang: &str) -> Result<Weather, String> {
    let key = format!("{lang}:{}", clean_city(city));
    if let Some((at, w)) = CACHE.lock().unwrap().as_ref().and_then(|m| m.get(&key)) {
        if at.elapsed() < TTL {
            return Ok(w.clone());
        }
    }
    let c = client()?;
    let place = geocode(&c, city, lang).await?;
    let fc = get_json(
        &c,
        FORECAST,
        &[
            ("latitude", place.lat.to_string()),
            ("longitude", place.lon.to_string()),
            ("current", "temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,is_day".into()),
            ("hourly", "precipitation_probability".into()),
            ("forecast_hours", "6".into()),
            ("daily", "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max".into()),
            ("forecast_days", "3".into()),
            ("timezone", "auto".into()),
        ],
    )
    .await?;
    let w = parse_weather(place, &fc).ok_or("badweather")?;
    let mut cache = CACHE.lock().unwrap();
    let m = cache.get_or_insert_with(HashMap::new);
    m.retain(|_, (at, _)| at.elapsed() < TTL);
    m.insert(key, (Instant::now(), w.clone()));
    Ok(w)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn cleans_and_parses() {
        assert_eq!(clean_city(" 上海市 "), "上海");
        assert_eq!(clean_city("市"), "市");
        assert_eq!(clean_city("London"), "London");
        let p = parse_place(&json!({"results":[{"name":"上海","country":"中国","country_code":"CN","latitude":31.2,"longitude":121.4}]})).unwrap();
        assert_eq!(p.country_code, "CN");
        assert!(parse_place(&json!({"generationtime_ms": 1})).is_none());
        let w = parse_weather(p, &json!({
            "current": {"temperature_2m": 19.0, "apparent_temperature": 18.3, "precipitation": 0.0, "weather_code": 61, "wind_speed_10m": 7.8, "is_day": 0},
            "hourly": {"precipitation_probability": [10, 70, null, 40]},
            "daily": {"time": ["2026-12-04", "2026-12-05"], "weather_code": [61, 3], "temperature_2m_max": [21.5, 18.0],
                      "temperature_2m_min": [14.0, 11.2], "precipitation_probability_max": [80, null]}
        }))
        .unwrap();
        assert_eq!((w.code, w.rain_chance, w.is_day), (61, 70, false));
        assert_eq!(w.daily.len(), 2);
        assert_eq!(w.daily[1], Day { date: "2026-12-05".into(), code: 3, max: 18.0, min: 11.2, rain_chance: 0 });
    }

    /// hits the real Open-Meteo API: `cargo test -- --ignored live_weather`
    #[test]
    #[ignore]
    fn live_weather() {
        let w = tauri::async_runtime::block_on(now("杭州市", "zh")).unwrap();
        assert_eq!(w.place.country_code, "CN");
        assert_eq!(w.daily.len(), 3);
        println!("{w:?}");
    }
}
