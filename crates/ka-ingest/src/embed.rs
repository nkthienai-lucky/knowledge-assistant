//! Workers AI embeddings over the Cloudflare REST API.

use std::fmt;
use std::thread::sleep;
use std::time::Duration;

use serde_json::Value;

/// Output dimension of `@cf/qwen/qwen3-embedding-0.6b`.
pub const EMBED_DIM: usize = 1024;
/// Texts per request.
pub const BATCH_SIZE: usize = 32;
/// Retries after the first attempt (waits `backoff`, 2x, 4x).
pub const MAX_RETRIES: u32 = 3;
pub const DEFAULT_BASE_URL: &str = "https://api.cloudflare.com/client/v4";
const MODEL: &str = "@cf/qwen/qwen3-embedding-0.6b";

/// Error text never carries the API token or response bodies.
#[derive(Debug, thiserror::Error)]
pub enum EmbedError {
    #[error("missing environment variable(s): {0}")]
    MissingEnv(String),
    #[error("embedding request failed with HTTP status {0}")]
    Status(u16),
    #[error("embedding request failed: {0}")]
    Transport(String),
    #[error("unexpected embedding response: {0}")]
    BadResponse(String),
}

pub struct EmbedClient {
    pub base_url: String,
    pub account_id: String,
    token: String,
    backoff: Duration,
}

// Manual Debug so the token can never be printed by accident.
impl fmt::Debug for EmbedClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EmbedClient")
            .field("base_url", &self.base_url)
            .field("account_id", &self.account_id)
            .field("token", &"<redacted>")
            .finish()
    }
}

impl EmbedClient {
    pub fn new(base_url: &str, account_id: &str, token: &str) -> Self {
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            account_id: account_id.to_string(),
            token: token.to_string(),
            backoff: Duration::from_secs(1),
        }
    }

    /// Reads `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`;
    /// `CLOUDFLARE_API_BASE_URL` optionally overrides the default base URL.
    pub fn from_env() -> Result<Self, EmbedError> {
        let get = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
        let (account, token) = (get("CLOUDFLARE_ACCOUNT_ID"), get("CLOUDFLARE_API_TOKEN"));
        let (Some(account), Some(token)) = (account.clone(), token.clone()) else {
            let missing: Vec<&str> = [
                ("CLOUDFLARE_ACCOUNT_ID", account.is_none()),
                ("CLOUDFLARE_API_TOKEN", token.is_none()),
            ]
            .iter()
            .filter(|(_, m)| *m)
            .map(|(k, _)| *k)
            .collect();
            return Err(EmbedError::MissingEnv(missing.join(", ")));
        };
        let base = std::env::var("CLOUDFLARE_API_BASE_URL")
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| DEFAULT_BASE_URL.to_string());
        Ok(Self::new(&base, &account, &token))
    }

    /// First retry wait; later waits double. Tests shorten it.
    pub fn with_backoff(mut self, backoff: Duration) -> Self {
        self.backoff = backoff;
        self
    }

    fn url(&self) -> String {
        format!(
            "{}/accounts/{}/ai/run/{MODEL}",
            self.base_url, self.account_id
        )
    }
}

/// Embed `texts` in batches of [`BATCH_SIZE`], keeping input order.
/// 429 and 5xx (and transport failures) are retried up to [`MAX_RETRIES`] times.
pub fn embed_batch(client: &EmbedClient, texts: &[String]) -> Result<Vec<Vec<f32>>, EmbedError> {
    let mut out = Vec::with_capacity(texts.len());
    for batch in texts.chunks(BATCH_SIZE) {
        out.extend(embed_one(client, batch)?);
    }
    Ok(out)
}

fn embed_one(client: &EmbedClient, batch: &[String]) -> Result<Vec<Vec<f32>>, EmbedError> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(120)))
        .build()
        .into();
    let url = client.url();
    let body = serde_json::json!({ "text": batch });

    let mut attempt = 0;
    loop {
        let result = agent
            .post(&url)
            .header("Authorization", format!("Bearer {}", client.token))
            .send_json(&body);
        let err = match result {
            Ok(mut resp) => {
                let status = resp.status().as_u16();
                if (200..300).contains(&status) {
                    let v: Value = resp
                        .body_mut()
                        .read_json()
                        .map_err(|e| EmbedError::BadResponse(e.to_string()))?;
                    return parse_vectors(&v, batch.len());
                }
                EmbedError::Status(status)
            }
            Err(e) => EmbedError::Transport(e.to_string()),
        };
        let retryable = match &err {
            EmbedError::Status(s) => *s == 429 || *s >= 500,
            EmbedError::Transport(_) => true,
            _ => false,
        };
        if !retryable || attempt >= MAX_RETRIES {
            return Err(err);
        }
        sleep(client.backoff * 2u32.pow(attempt));
        attempt += 1;
    }
}

fn parse_vectors(v: &Value, expected: usize) -> Result<Vec<Vec<f32>>, EmbedError> {
    let bad = |m: &str| EmbedError::BadResponse(m.to_string());
    let rows = v
        .pointer("/result/data")
        .and_then(Value::as_array)
        .ok_or_else(|| bad("missing result.data"))?;
    if rows.len() != expected {
        return Err(EmbedError::BadResponse(format!(
            "expected {expected} vectors, got {}",
            rows.len()
        )));
    }
    rows.iter()
        .map(|row| {
            let arr = row
                .as_array()
                .ok_or_else(|| bad("vector is not an array"))?;
            if arr.len() != EMBED_DIM {
                return Err(EmbedError::BadResponse(format!(
                    "expected {EMBED_DIM} dimensions, got {}",
                    arr.len()
                )));
            }
            arr.iter()
                .map(|n| {
                    n.as_f64()
                        .map(|f| f as f32)
                        .ok_or_else(|| bad("non-numeric vector value"))
                })
                .collect()
        })
        .collect()
}
