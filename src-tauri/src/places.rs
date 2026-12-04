//! "查地点": find places by name or kind ("西湖在哪", "附近的咖啡馆", "ramen near me").
//!
//! - Default: OpenStreetMap Nominatim — free, no key. Results are biased to the city the
//!   user typed in Settings (never located automatically).
//! - Optional: AMap (高德) web-service key in the keychain — much better data in mainland China.
//!
//! Only the search words and that city name are sent.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

use crate::{genai, weather};

const NOMINATIM: &str = "https://nominatim.openstreetmap.org/search";
const AMAP: &str = "https://restapi.amap.com/v3/place/text";
const LIMIT: usize = 5;
/// Nominatim asks for at most one request per second
static LAST_OSM: Mutex<Option<Instant>> = Mutex::new(None);

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Poi {
    pub name: String,
    pub address: String,
    pub lat: f64,
    pub lon: f64,
    /// "cafe", "餐饮服务;咖啡厅"…
    pub kind: String,
    pub tel: String,
    /// metres from the city centre, when a city is set
    pub distance: Option<f64>,
}

#[derive(Debug, Serialize)]
pub struct PlaceResult {
    pub pois: Vec<Poi>,
    /// "amap" | "osm"
    pub source: &'static str,
    /// the city the search was biased to
    pub city: Option<weather::Place>,
}

/// great-circle distance in metres
pub fn distance(a: (f64, f64), b: (f64, f64)) -> f64 {
    let (la1, lo1, la2, lo2) = (a.0.to_radians(), a.1.to_radians(), b.0.to_radians(), b.1.to_radians());
    let h = ((la2 - la1) / 2.0).sin().powi(2) + la1.cos() * la2.cos() * ((lo2 - lo1) / 2.0).sin().powi(2);
    2.0 * 6_371_000.0 * h.sqrt().asin()
}

/// AMap returns `[]` instead of "" for empty fields
fn amap_str(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or("").trim().to_string()
}

pub fn parse_amap(v: &Value) -> Result<Vec<Poi>, String> {
    if v.get("status").and_then(Value::as_str) != Some("1") {
        let info = amap_str(v.get("info"));
        return Err(if info.contains("KEY") { format!("auth amap: {info}") } else { format!("amap: {info}") });
    }
    Ok(v.get("pois")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|p| {
                    let (lon, lat) = amap_str(p.get("location")).split_once(',').and_then(|(x, y)| Some((x.parse().ok()?, y.parse().ok()?)))?;
                    let district = format!("{}{}", amap_str(p.get("cityname")), amap_str(p.get("adname")));
                    let addr = amap_str(p.get("address"));
                    Some(Poi {
                        name: amap_str(p.get("name")),
                        address: if addr.is_empty() { district } else { format!("{district}{addr}") },
                        lat,
                        lon,
                        kind: amap_str(p.get("type")).split('|').next().unwrap_or("").to_string(),
                        tel: amap_str(p.get("tel")).split(';').next().unwrap_or("").to_string(),
                        distance: None,
                    })
                })
                .filter(|p| !p.name.is_empty())
                .take(LIMIT)
                .collect()
        })
        .unwrap_or_default())
}

pub fn parse_osm(v: &Value) -> Vec<Poi> {
    v.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|p| {
                    let display = p.get("display_name").and_then(Value::as_str).unwrap_or("");
                    let name = p.get("name").and_then(Value::as_str).filter(|n| !n.is_empty())
                        .unwrap_or_else(|| display.split(',').next().unwrap_or(""))
                        .trim()
                        .to_string();
                    // drop the name itself and the country/postcode tail from the address
                    let parts: Vec<&str> = display.split(',').map(str::trim).filter(|s| *s != name).collect();
                    let keep = parts.len().saturating_sub(2).clamp(1, 4).min(parts.len());
                    Some(Poi {
                        name,
                        address: parts[..keep].join(", "),
                        lat: p.get("lat")?.as_str()?.parse().ok()?,
                        lon: p.get("lon")?.as_str()?.parse().ok()?,
                        kind: p.get("type").and_then(Value::as_str).unwrap_or("").replace('_', " "),
                        tel: String::new(),
                        distance: None,
                    })
                })
                .filter(|p| !p.name.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

async fn get_json(c: &reqwest::Client, url: &str, q: &[(&str, String)]) -> Result<Value, String> {
    let r = c.get(url).query(q).send().await.map_err(|_| "unreachable".to_string())?;
    if !r.status().is_success() {
        return Err(format!("http {}", r.status().as_u16()));
    }
    r.json().await.map_err(|e| e.to_string())
}

async fn osm(c: &reqwest::Client, q: &str, lang: &str, near: Option<&weather::Place>) -> Result<Vec<Poi>, String> {
    let wait = LAST_OSM.lock().unwrap().map(|t| Duration::from_millis(1100).saturating_sub(t.elapsed()));
    if let Some(w) = wait.filter(|w| !w.is_zero()) {
        let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(w)).await;
    }
    *LAST_OSM.lock().unwrap() = Some(Instant::now());
    let mut params = vec![
        ("q", q.to_string()),
        ("format", "jsonv2".into()),
        // ask for more, keep the ones closest to the city centre
        ("limit", if near.is_some() { "20".into() } else { LIMIT.to_string() }),
        ("accept-language", if lang.starts_with("zh") { "zh-CN,zh,en".into() } else { "en".into() }),
    ];
    if let Some(p) = near {
        // ~25 km around the city centre
        let d = 0.25;
        params.push(("viewbox", format!("{},{},{},{}", p.lon - d, p.lat + d, p.lon + d, p.lat - d)));
        params.push(("bounded", "1".into()));
    }
    Ok(parse_osm(&get_json(c, NOMINATIM, &params).await?))
}

pub async fn search(query: &str, city: &str, lang: &str, market: &str) -> Result<PlaceResult, String> {
    let query: String = query.trim().chars().take(60).collect();
    if query.is_empty() {
        return Err("empty".into());
    }
    let c = weather::client()?;
    let center = if city.trim().is_empty() { None } else { weather::geocode(&c, city, lang).await.ok() };
    let cn = match market {
        "cn" => true,
        "intl" => false,
        _ => center.as_ref().map(|p| p.country_code == "CN").unwrap_or(lang.starts_with("zh")),
    };

    let (mut pois, source) = match genai::get_key("amap").ok().filter(|_| cn) {
        Some(key) => {
            let mut q = vec![
                ("keywords", query.clone()),
                ("offset", LIMIT.to_string()),
                ("extensions", "base".into()),
                ("output", "json".into()),
                ("key", key),
            ];
            if !city.trim().is_empty() {
                q.push(("city", weather::clean_city(city)));
            }
            (parse_amap(&get_json(&c, AMAP, &q).await?)?, "amap")
        }
        None => {
            let mut found = osm(&c, &query, lang, center.as_ref()).await?;
            // nothing nearby (or it's a landmark elsewhere): search everywhere
            if found.is_empty() && center.is_some() {
                found = osm(&c, &query, lang, None).await?;
            }
            (found, "osm")
        }
    };
    if let Some(p) = &center {
        for poi in &mut pois {
            poi.distance = Some(distance((p.lat, p.lon), (poi.lat, poi.lon)).round());
        }
        if source == "osm" {
            pois.sort_by(|a, b| a.distance.partial_cmp(&b.distance).unwrap_or(std::cmp::Ordering::Equal));
        }
    }
    pois.truncate(LIMIT);
    Ok(PlaceResult { pois, source, city: center })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_amap() {
        let v = json!({"status":"1","count":"2","info":"OK","pois":[
            {"name":"星巴克(国贸店)","type":"餐饮服务;咖啡厅;星巴克咖啡|购物服务","address":"建国门外大街1号","location":"116.458,39.909","tel":"010-1234;010-5678","cityname":"北京市","adname":"朝阳区"},
            {"name":"某咖啡","type":"餐饮服务","address":[],"location":"116.4,39.9","tel":[],"cityname":"北京市","adname":"东城区"},
            {"name":"坏数据","location":[]}
        ]});
        let p = parse_amap(&v).unwrap();
        assert_eq!(p.len(), 2);
        assert_eq!(p[0].address, "北京市朝阳区建国门外大街1号");
        assert_eq!(p[0].tel, "010-1234");
        assert_eq!(p[0].kind, "餐饮服务;咖啡厅;星巴克咖啡");
        assert_eq!((p[0].lat, p[0].lon), (39.909, 116.458));
        assert_eq!(p[1].address, "北京市东城区");
        assert!(parse_amap(&json!({"status":"0","info":"INVALID_USER_KEY"})).unwrap_err().starts_with("auth"));
    }

    #[test]
    fn parses_osm() {
        let v = json!([
            {"name":"West Lake","display_name":"West Lake, Xihu District, Hangzhou, Zhejiang, 310000, China","lat":"30.24","lon":"120.14","type":"lake"},
            {"name":"","display_name":"Blue Bottle Coffee, 1 Main St, Oakland, CA, USA","lat":"37.8","lon":"-122.27","type":"cafe"}
        ]);
        let p = parse_osm(&v);
        assert_eq!(p.len(), 2);
        assert_eq!(p[0].name, "West Lake");
        assert_eq!(p[0].address, "Xihu District, Hangzhou, Zhejiang");
        assert_eq!(p[1].name, "Blue Bottle Coffee");
        assert_eq!(p[1].kind, "cafe");
        assert!(parse_osm(&json!({"error": "x"})).is_empty());
    }

    #[test]
    fn measures_distance() {
        // Shanghai People's Square → the Bund, about 1.5 km
        let d = distance((31.2304, 121.4737), (31.2400, 121.4900));
        assert!((1500.0..2000.0).contains(&d), "{d}");
    }

    /// hits the real Nominatim API: `cargo test -- --ignored live_places`
    #[test]
    #[ignore]
    fn live_places() {
        let r = tauri::async_runtime::block_on(search("cafe", "London", "en", "intl")).unwrap();
        assert!(!r.pois.is_empty() && r.pois.len() <= LIMIT);
        assert!(r.pois.windows(2).all(|w| w[0].distance <= w[1].distance));
        let r = tauri::async_runtime::block_on(search("西湖", "杭州", "zh", "auto")).unwrap();
        assert!(!r.pois.is_empty());
        println!("{r:?}");
    }
}
