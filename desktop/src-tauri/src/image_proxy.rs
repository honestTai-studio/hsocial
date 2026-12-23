use reqwest::Client;
use std::time::Duration;
use tauri::http::{header, Request, Response, StatusCode};
use tokio::sync::Semaphore;
use tokio::time::timeout;
use url::Url;

const ALLOWED_HOST_SUFFIXES: &[&str] = &[
    "tiktokcdn.com",
    "tiktokcdn-us.com",
    "tiktokcdn-eu.com",
    "ytimg.com",
    "ggpht.com",
    "googleusercontent.com",
    "twimg.com",
    "githubusercontent.com",
];

const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;
static IMAGE_SLOTS: Semaphore = Semaphore::const_new(8);
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

pub fn build_http_client() -> Result<Client, reqwest::Error> {
    Client::builder()
        .connect_timeout(Duration::from_secs(3))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() < 4
                && validate_allowed_url(attempt.url().as_str()).is_some()
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .timeout(Duration::from_secs(8))
        .user_agent(USER_AGENT)
        .build()
}

fn platform_referer(platform: &str, target: &Url) -> String {
    match platform {
        "tiktok" => "https://www.tiktok.com/".to_string(),
        "x" => "https://x.com/".to_string(),
        "youtube" => "https://www.youtube.com/".to_string(),
        _ => format!("{}/", target.origin().ascii_serialization()),
    }
}

fn validate_allowed_url(raw: &str) -> Option<Url> {
    let parsed = Url::parse(raw).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    let allowed = ALLOWED_HOST_SUFFIXES
        .iter()
        .any(|suffix| host == *suffix || host.ends_with(&format!(".{suffix}")));
    if !allowed {
        return None;
    }
    Some(parsed)
}

fn empty_status(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_LENGTH, "0")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_TYPE, "text/plain")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Vec::new())
        .unwrap()
}

pub async fn handle_image_request(
    client: Option<Client>,
    req: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let Some(client) = client else {
        return empty_status(StatusCode::SERVICE_UNAVAILABLE);
    };
    timeout(Duration::from_secs(10), fetch_image(client, req))
        .await
        .unwrap_or_else(|_| empty_status(StatusCode::GATEWAY_TIMEOUT))
}

async fn fetch_image(client: Client, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let uri_str = req.uri().to_string();
    let Ok(parsed_req) = Url::parse(&uri_str) else {
        return empty_status(StatusCode::BAD_REQUEST);
    };

    let mut target_raw: Option<String> = None;
    let mut platform = String::new();
    for (k, v) in parsed_req.query_pairs() {
        if k == "url" {
            target_raw = Some(v.into_owned());
        } else if k == "platform" {
            platform = v.into_owned();
        }
    }

    let Some(target) = target_raw.as_deref().and_then(validate_allowed_url) else {
        return empty_status(StatusCode::BAD_REQUEST);
    };

    let referer = platform_referer(&platform, &target);
    let Ok(_slot) = IMAGE_SLOTS.acquire().await else {
        return empty_status(StatusCode::SERVICE_UNAVAILABLE);
    };
    let upstream = match client
        .get(target.as_str())
        .header(header::REFERER, referer)
        .header(
            header::ACCEPT,
            "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        )
        .send()
        .await
    {
        Ok(res) => res,
        Err(_) => return empty_status(StatusCode::BAD_GATEWAY),
    };

    image_response(upstream).await
}

async fn image_response(mut upstream: reqwest::Response) -> Response<Vec<u8>> {
    let status = upstream.status();
    if !status.is_success() {
        return empty_status(StatusCode::BAD_GATEWAY);
    }

    let content_type = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();

    if !content_type.starts_with("image/") || content_type == "image/svg+xml" {
        return empty_status(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    if upstream
        .content_length()
        .is_some_and(|size| size > MAX_IMAGE_BYTES as u64)
    {
        return empty_status(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let mut bytes = Vec::new();
    loop {
        match upstream.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() <= MAX_IMAGE_BYTES => {
                bytes.extend_from_slice(&chunk)
            }
            Ok(Some(_)) => return empty_status(StatusCode::PAYLOAD_TOO_LARGE),
            Ok(None) if !bytes.is_empty() => break,
            _ => return empty_status(StatusCode::BAD_GATEWAY),
        }
    }

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, bytes.len())
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CACHE_CONTROL, "public, max-age=300")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(bytes)
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn response_limits_and_headers() {
        tauri::async_runtime::block_on(async {
            let response = |mime: &str, size: usize| {
                Response::builder()
                    .header(header::CONTENT_TYPE, mime)
                    .body(vec![1u8; size])
                    .unwrap()
                    .into()
            };
            let image = image_response(response("image/png; charset=binary", 12)).await;
            assert_eq!(image.status(), StatusCode::OK);
            assert_eq!(image.headers()[header::CONTENT_LENGTH], "12");
            assert_eq!(image.headers()[header::CONTENT_TYPE], "image/png");
            assert_eq!(image.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
            assert_eq!(
                image.headers()[header::CACHE_CONTROL],
                "public, max-age=300"
            );
            for (mime, size, status) in [
                ("text/html", 1, StatusCode::UNSUPPORTED_MEDIA_TYPE),
                ("image/png", 0, StatusCode::BAD_GATEWAY),
                (
                    "image/jpeg",
                    MAX_IMAGE_BYTES + 1,
                    StatusCode::PAYLOAD_TOO_LARGE,
                ),
            ] {
                let result = image_response(response(mime, size)).await;
                assert_eq!(result.status(), status);
                assert_eq!(result.headers()[header::CACHE_CONTROL], "no-store");
                assert_eq!(result.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
                assert!(result.body().is_empty());
            }
        });
    }

    #[test]
    fn queue_time_counts_towards_timeout() {
        tauri::async_runtime::block_on(async {
            let slots = IMAGE_SLOTS.acquire_many(8).await.unwrap();
            assert!(IMAGE_SLOTS.try_acquire().is_err());
            let request = Request::builder()
                .uri("hsocial-img://localhost/?url=https%3A%2F%2Fi.ytimg.com%2Ftest.png")
                .body(Vec::new())
                .unwrap();
            let result = handle_image_request(Some(Client::new()), request).await;
            assert_eq!(result.status(), StatusCode::GATEWAY_TIMEOUT);
            drop(slots);
            assert_eq!(IMAGE_SLOTS.available_permits(), 8);
        });
    }
}
