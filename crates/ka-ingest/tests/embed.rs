use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use httpmock::prelude::*;
use ka_ingest::embed::{EMBED_DIM, EmbedClient, EmbedError, embed_batch};

const TOKEN: &str = "SECRET-TOKEN-abc123";
const PATH: &str = "/accounts/acct1/ai/run/@cf/qwen/qwen3-embedding-0.6b";

fn client(base: &str) -> EmbedClient {
    EmbedClient::new(base, "acct1", TOKEN).with_backoff(Duration::from_millis(5))
}

fn ok_body(first: usize, n: usize) -> String {
    let rows: Vec<Vec<f32>> = (0..n)
        .map(|j| vec![(first + j) as f32; EMBED_DIM])
        .collect();
    serde_json::json!({"success": true, "result": {"shape": [n, EMBED_DIM], "data": rows}})
        .to_string()
}

/// Minimal scripted HTTP server: replies with the given statuses in order
/// (the last status repeats) and a 200 body for status 200.
fn scripted_server(statuses: Vec<u16>, ok: String) -> (String, Arc<Mutex<usize>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let hits = Arc::new(Mutex::new(0usize));
    let h = hits.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut s) = stream else { break };
            let mut buf = Vec::new();
            let mut tmp = [0u8; 4096];
            loop {
                let n = s.read(&mut tmp).unwrap_or(0);
                buf.extend_from_slice(&tmp[..n]);
                let text = String::from_utf8_lossy(&buf).to_string();
                if let Some(pos) = text.find("\r\n\r\n") {
                    let len = text[..pos]
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse::<usize>().unwrap())
                        })
                        .unwrap_or(0);
                    if buf.len() >= pos + 4 + len {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            let mut count = h.lock().unwrap();
            let status = *statuses.get(*count).unwrap_or(statuses.last().unwrap());
            *count += 1;
            drop(count);
            let body = if status == 200 {
                ok.clone()
            } else {
                "{}".to_string()
            };
            let resp = format!(
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = s.write_all(resp.as_bytes());
        }
    });
    (base, hits)
}

#[test]
fn embed_batches_of_32() {
    let server = MockServer::start();
    let texts: Vec<String> = (0..70).map(|i| format!("text-{i:03}")).collect();
    let mut mocks = Vec::new();
    for (first, n) in [(0usize, 32usize), (32, 32), (64, 6)] {
        let marker = format!("text-{first:03}");
        mocks.push(server.mock(|when, then| {
            when.method(POST)
                .path(PATH)
                .header("authorization", format!("Bearer {TOKEN}"))
                .body_contains(marker);
            then.status(200)
                .header("content-type", "application/json")
                .body(ok_body(first, n));
        }));
    }
    let out = embed_batch(&client(&server.base_url()), &texts).unwrap();
    assert_eq!(out.len(), 70);
    assert!(out.iter().all(|v| v.len() == EMBED_DIM));
    // order preserved across batches
    assert_eq!(out[0][0], 0.0);
    assert_eq!(out[33][0], 33.0);
    assert_eq!(out[69][0], 69.0);
    for m in &mocks {
        m.assert_hits(1);
    }
}

#[test]
fn retries_429_then_succeeds() {
    let (base, hits) = scripted_server(vec![429, 200], ok_body(0, 2));
    let out = embed_batch(&client(&base), &["a".into(), "b".into()]).unwrap();
    assert_eq!(out.len(), 2);
    assert_eq!(*hits.lock().unwrap(), 2);
}

#[test]
fn repeated_5xx_is_an_error() {
    let server = MockServer::start();
    let m = server.mock(|when, then| {
        when.method(POST).path(PATH);
        then.status(503).body(format!("upstream says {TOKEN}"));
    });
    let err = embed_batch(&client(&server.base_url()), &["a".into()]).unwrap_err();
    assert!(matches!(err, EmbedError::Status(503)), "{err:?}");
    // first try + 3 retries
    m.assert_hits(4);
}

#[test]
fn client_error_is_not_retried() {
    let server = MockServer::start();
    let m = server.mock(|when, then| {
        when.method(POST).path(PATH);
        then.status(401).body("nope");
    });
    let err = embed_batch(&client(&server.base_url()), &["a".into()]).unwrap_err();
    assert!(matches!(err, EmbedError::Status(401)), "{err:?}");
    m.assert_hits(1);
}

#[test]
fn wrong_row_count_or_dimension_is_an_error() {
    let server = MockServer::start();
    server.mock(|when, then| {
        when.method(POST).path(PATH);
        then.status(200).body(ok_body(0, 1));
    });
    let err = embed_batch(&client(&server.base_url()), &["a".into(), "b".into()]).unwrap_err();
    assert!(matches!(err, EmbedError::BadResponse(_)), "{err:?}");

    let server = MockServer::start();
    server.mock(|when, then| {
        when.method(POST).path(PATH);
        then.status(200).body(
            serde_json::json!({"success": true, "result": {"data": [[1.0, 2.0]]}}).to_string(),
        );
    });
    let err = embed_batch(&client(&server.base_url()), &["a".into()]).unwrap_err();
    assert!(matches!(err, EmbedError::BadResponse(_)), "{err:?}");
}

#[test]
fn token_not_in_error_messages() {
    let server = MockServer::start();
    server.mock(|when, then| {
        when.method(POST).path(PATH);
        then.status(500).body(format!("echo {TOKEN}"));
    });
    let c = client(&server.base_url());
    let err = embed_batch(&c, &["a".into()]).unwrap_err();
    assert!(!err.to_string().contains(TOKEN));
    assert!(!format!("{err:?}").contains(TOKEN));
    assert!(!format!("{c:?}").contains(TOKEN));

    // connection failure (nothing listens on port 1)
    let c = client("http://127.0.0.1:1");
    let err = embed_batch(&c, &["a".into()]).unwrap_err();
    assert!(!err.to_string().contains(TOKEN));
    assert!(!format!("{err:?}").contains(TOKEN));
}
