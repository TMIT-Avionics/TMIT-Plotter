use axum::http::HeaderMap;
use std::net::IpAddr;
use tracing::warn;

/// Checks if an HTTP client is authorized to perform privileged operations
/// (serial connect/disconnect, tracker enable/disable, daemon shutdown).
///
/// Localhost is automatically authorized. Remote clients connecting over
/// Wi-Fi/Hotspot must provide the `X-TMIT-Token` header.
pub fn is_request_authorized(
    peer_ip: Option<IpAddr>,
    headers: &HeaderMap,
    configured_token: &str,
) -> bool {
    // 1. Localhost peer IP is always authorized
    if let Some(ip) = peer_ip {
        if ip.is_loopback() {
            return true;
        }
        // Non-loopback IP (remote Wi-Fi / Hotspot client):
        // NEVER trust client-supplied Host header; proceed strictly to token verification below.
    } else {
        // Fallback ONLY when peer_ip is not available (e.g. Tower mock unit tests)
        if let Some(host_val) = headers.get("host").and_then(|v| v.to_str().ok()) {
            let host = host_val.split(':').next().unwrap_or("").trim();
            if (host == "localhost" || host == "127.0.0.1" || host == "::1")
                && headers.get("x-forwarded-for").is_none()
            {
                return true;
            }
        }
    }

    // 2. Check X-TMIT-Token header
    if let Some(token) = headers.get("x-tmit-token").and_then(|v| v.to_str().ok()) {
        if token.trim() == configured_token.trim() {
            return true;
        }
    }

    // 3. Check query param or authorization bearer fallback
    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
        if let Some(token) = auth.strip_prefix("Bearer ") {
            if token.trim() == configured_token.trim() {
                return true;
            }
        }
    }

    false
}

/// Verifies that WebSocket upgrade Origin is a trusted local or private hotspot address.
/// Rejects Cross-Site WebSocket Hijacking attempts from untrusted public web domains.
pub fn is_valid_websocket_origin(headers: &HeaderMap) -> bool {
    let Some(origin_val) = headers.get("origin").and_then(|v| v.to_str().ok()) else {
        // Direct socket connections, native apps, or same-origin without header
        return true;
    };

    let Ok(origin_url) = origin_val.parse::<axum::http::Uri>() else {
        return false;
    };

    let Some(host) = origin_url.host() else {
        return false;
    };

    // 1. Localhost and loopback addresses
    if host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "0.0.0.0" {
        return true;
    }

    // 2. IP address checks for Private LAN & Hotspots (RFC 1918 & IPv6 ULA)
    if let Ok(ip) = host.parse::<IpAddr>() {
        match ip {
            IpAddr::V4(v4) => {
                if v4.is_loopback() || v4.is_private() || v4.is_link_local() {
                    return true;
                }
            }
            IpAddr::V6(v6) => {
                if v6.is_loopback() || v6.is_unicast_link_local() {
                    return true;
                }
            }
        }
    }

    warn!("Rejected WebSocket upgrade with untrusted origin: {}", origin_val);
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn test_loopback_is_always_authorized() {
        let mut headers = HeaderMap::new();
        let loopback_v4 = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1));
        let loopback_v6 = IpAddr::V6(Ipv6Addr::new(0, 0, 0, 0, 0, 0, 0, 1));

        // Loopback requires no token
        assert!(is_request_authorized(Some(loopback_v4), &headers, "secret-token"));
        assert!(is_request_authorized(Some(loopback_v6), &headers, "secret-token"));

        // Loopback with bogus host header is still authorized because peer is loopback
        headers.insert("host", HeaderValue::from_static("external.com"));
        assert!(is_request_authorized(Some(loopback_v4), &headers, "secret-token"));
    }

    #[test]
    fn test_remote_client_host_spoofing_prevented() {
        let mut headers = HeaderMap::new();
        let remote_ip = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 100));

        // Remote client spoofs Host: localhost
        headers.insert("host", HeaderValue::from_static("localhost:3000"));
        assert!(!is_request_authorized(Some(remote_ip), &headers, "secret-token"));

        // Remote client spoofs Host: 127.0.0.1
        headers.insert("host", HeaderValue::from_static("127.0.0.1:3000"));
        assert!(!is_request_authorized(Some(remote_ip), &headers, "secret-token"));

        // Remote client provides wrong token
        headers.insert("x-tmit-token", HeaderValue::from_static("wrong-token"));
        assert!(!is_request_authorized(Some(remote_ip), &headers, "secret-token"));

        // Remote client provides valid X-TMIT-Token
        headers.insert("x-tmit-token", HeaderValue::from_static("secret-token"));
        assert!(is_request_authorized(Some(remote_ip), &headers, "secret-token"));
    }

    #[test]
    fn test_remote_client_bearer_token() {
        let mut headers = HeaderMap::new();
        let remote_ip = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5));

        headers.insert("authorization", HeaderValue::from_static("Bearer secret-token"));
        assert!(is_request_authorized(Some(remote_ip), &headers, "secret-token"));

        headers.insert("authorization", HeaderValue::from_static("Bearer invalid"));
        assert!(!is_request_authorized(Some(remote_ip), &headers, "secret-token"));
    }

    #[test]
    fn test_websocket_origin_validation() {
        let mut headers = HeaderMap::new();

        // No origin header (native app / direct connection) is allowed
        assert!(is_valid_websocket_origin(&headers));

        // Localhost origin is allowed
        headers.insert("origin", HeaderValue::from_static("http://localhost:3000"));
        assert!(is_valid_websocket_origin(&headers));

        // Hotspot/LAN private origin is allowed
        headers.insert("origin", HeaderValue::from_static("http://192.168.4.1:3000"));
        assert!(is_valid_websocket_origin(&headers));

        // External/untrusted origin is rejected
        headers.insert("origin", HeaderValue::from_static("https://evil-hacker.com"));
        assert!(!is_valid_websocket_origin(&headers));
    }
}
