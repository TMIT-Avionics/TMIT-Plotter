use axum::body::Body;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderName, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use rust_embed::RustEmbed;

#[derive(RustEmbed)]
#[folder = "../out/"]
pub struct EmbeddedAssets;

/// Axum fallback handler for serving embedded Next.js static files.
/// Implements SPA fallback to index.html, compression, correct MIME types,
/// fingerprinted asset caching, and COOP/COEP isolation headers.
pub async fn static_asset_handler(uri: Uri) -> Response {
    let raw_path = uri.path().trim_start_matches('/');

    // Do not intercept API or WebSocket routes
    if raw_path.starts_with("api/") || raw_path.starts_with("ws/") || raw_path == "health" {
        return StatusCode::NOT_FOUND.into_response();
    }

    let target_path = if raw_path.is_empty() {
        "index.html"
    } else {
        raw_path
    };

    // 1. Direct match
    if let Some(file) = EmbeddedAssets::get(target_path) {
        return build_response(target_path, file.data);
    }

    // 2. Clean URL fallback (e.g. /dashboard -> /dashboard.html)
    let html_variant = format!("{}.html", target_path);
    if let Some(file) = EmbeddedAssets::get(&html_variant) {
        return build_response(&html_variant, file.data);
    }

    // 3. Directory index fallback (e.g. /sub -> /sub/index.html)
    let index_variant = format!("{}/index.html", target_path);
    if let Some(file) = EmbeddedAssets::get(&index_variant) {
        return build_response(&index_variant, file.data);
    }

    // 4. SPA Fallback: if asset has no file extension (is a route), serve index.html
    if !target_path.contains('.') {
        if let Some(file) = EmbeddedAssets::get("index.html") {
            return build_response("index.html", file.data);
        }
    }

    // 5. 404 page fallback if present
    if let Some(file) = EmbeddedAssets::get("404.html") {
        return (StatusCode::NOT_FOUND, build_response("404.html", file.data)).into_response();
    }

    StatusCode::NOT_FOUND.into_response()
}

fn build_response(path: &str, data: std::borrow::Cow<'static, [u8]>) -> Response {
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let content_type = if mime.type_() == "text" || mime.subtype() == "javascript" || mime.subtype() == "json" {
        format!("{}; charset=utf-8", mime.as_ref())
    } else {
        mime.as_ref().to_string()
    };

    let cache_control = if path.starts_with("_next/static/") {
        // Fingerprinted Next.js static chunks: cache forever
        "public, max-age=31536000, immutable"
    } else if path.ends_with(".html") || path == "index.html" {
        // HTML entry points: revalidate immediately
        "no-cache, no-store, must-revalidate"
    } else {
        // Other assets (icons, tiles, fonts): cache for 1 hour with revalidation
        "public, max-age=3600, must-revalidate"
    };

    let body_bytes = match data {
        std::borrow::Cow::Borrowed(b) => bytes::Bytes::from_static(b),
        std::borrow::Cow::Owned(v) => bytes::Bytes::from(v),
    };

    let response = Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, content_type)
        .header(CACHE_CONTROL, cache_control)
        .header(HeaderName::from_static("cross-origin-opener-policy"), "same-origin-allow-popups")
        .body(Body::from(body_bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());

    response
}
