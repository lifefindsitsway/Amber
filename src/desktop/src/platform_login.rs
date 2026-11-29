//! What the platform login windows share. Each window shows the platform's own login page in
//! a WebView2 profile of its own, holds no capability and so gets no IPC; the trusted Rust side
//! watches its cookie store and hands login cookies to the main WebView as Netscape text. Every
//! platform has its own profile directory, wiped before a window opens and after it closes.
//!
//! Cookie names and values are never logged and never written anywhere by the shell (shell.log
//! gets counts only).

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::webview::Cookie;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

const POLL_INTERVAL: Duration = Duration::from_secs(1);
/// How long to wait for the closed window's WebView to go away before wiping its profile.
const DESTROY_WAIT: Duration = Duration::from_secs(5);
/// The WebView2 browser process may hold profile files briefly after the window is gone.
const REMOVE_ATTEMPTS: u32 = 10;
const REMOVE_RETRY_DELAY: Duration = Duration::from_millis(300);

/// One platform's login window.
pub struct LoginWindowSpec {
    pub label: &'static str,
    pub login_url: &'static str,
    /// The cookies of this URL are what yt-dlp later sends to the platform.
    pub cookie_url: &'static str,
    /// The site name, not UI copy: it reads the same in every language.
    pub title: &'static str,
    /// The profile directory's name under `login-sessions/`.
    pub session_dir: &'static str,
}

#[derive(Serialize)]
pub struct LoginCookies {
    pub cookies: String,
}

/// One line of a Netscape cookies.txt file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NetscapeCookie {
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    /// Unix seconds; 0 marks a session cookie.
    pub expires: i64,
    pub name: String,
    pub value: String,
}

impl NetscapeCookie {
    /// The `cookie` crate drops the leading dot of `Domain`, so host-only and domain cookies
    /// look alike. Every cookie is written as a domain cookie: the platforms set their login
    /// cookies on their registrable domain (`.bilibili.com`, `.xiaohongshu.com`), and widening a
    /// host-only cookie to that host's subdomains is harmless for the requests yt-dlp makes.
    pub fn from_webview(cookie: &Cookie<'static>, fallback_host: &str) -> Self {
        let host = cookie.domain().unwrap_or(fallback_host).trim_start_matches('.');
        Self {
            domain: format!(".{host}"),
            path: path_of(cookie).to_owned(),
            secure: cookie.secure().unwrap_or(false),
            http_only: cookie.http_only().unwrap_or(false),
            expires: cookie.expires_datetime().map_or(0, |at| at.unix_timestamp().max(0)),
            name: cookie.name().to_owned(),
            value: cookie.value().to_owned(),
        }
    }
}

/// Netscape cookies.txt: a header line, then seven tab-separated fields per cookie with
/// `#HttpOnly_` marking http-only cookies; `includeSubdomains` is `TRUE` exactly when the
/// domain starts with a dot, as Python's cookie jar (used by yt-dlp) requires. Cookies whose
/// fields would break the line format are dropped.
pub fn format_netscape(cookies: &[NetscapeCookie]) -> String {
    let mut text = String::from("# Netscape HTTP Cookie File\n");
    let breaks_line = |field: &str| field.contains(['\t', '\r', '\n']);
    for cookie in cookies {
        if cookie.domain.is_empty()
            || cookie.name.is_empty()
            || [&cookie.domain, &cookie.path, &cookie.name, &cookie.value].into_iter().any(|field| breaks_line(field))
        {
            continue;
        }
        let flag = |value: bool| if value { "TRUE" } else { "FALSE" };
        text.push_str(&format!(
            "{}{}\t{}\t{}\t{}\t{}\t{}\t{}\n",
            if cookie.http_only { "#HttpOnly_" } else { "" },
            cookie.domain,
            flag(cookie.domain.starts_with('.')),
            cookie.path,
            flag(cookie.secure),
            cookie.expires,
            cookie.name,
            cookie.value
        ));
    }
    text
}

/// `site` itself or one of its subdomains; a leading dot is ignored, and lookalikes such as
/// `notbilibili.com` do not match. `site` is lowercase and has no leading dot.
pub fn is_site_domain(domain: &str, site: &str) -> bool {
    let domain = domain.trim_start_matches('.').to_ascii_lowercase();
    domain == site || domain.ends_with(&format!(".{site}"))
}

/// The cookie's domain without its leading dot, `None` when it has none.
pub fn domain_of<'a>(cookie: &'a Cookie<'_>) -> Option<&'a str> {
    cookie.domain().map(|domain| domain.trim_start_matches('.')).filter(|domain| !domain.is_empty())
}

/// The cookie's path, `/` when it has none.
pub fn path_of<'a>(cookie: &'a Cookie<'_>) -> &'a str {
    cookie.path().filter(|path| !path.is_empty()).unwrap_or("/")
}

/// Appends a line to shell.log, in the supervisor's format. Messages carry counts only.
pub fn log(app: &AppHandle, message: &str) {
    let Ok(dir) = app.path().app_log_dir() else { return };
    let millis = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis());
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(dir.join("shell.log")) {
        let _ = writeln!(file, "{millis} {message}");
    }
}

/// The platform's profile directory under the app data directory.
pub fn profile_dir(app: &AppHandle, spec: &LoginWindowSpec) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| format!("app data directory unavailable: {error}"))?
        .join("login-sessions")
        .join(spec.session_dir))
}

/// Removes the profile directory, retrying while WebView2 still holds its files.
pub fn remove_profile(dir: &Path) -> Result<(), String> {
    let mut attempt = 0;
    loop {
        match fs::remove_dir_all(dir) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) => {
                attempt += 1;
                if attempt >= REMOVE_ATTEMPTS {
                    return Err(format!("could not remove the login profile: {error}"));
                }
                thread::sleep(REMOVE_RETRY_DELAY);
            }
        }
    }
}

fn wait_until(flag: &AtomicBool, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while !flag.load(Ordering::SeqCst) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(50));
    }
}

/// An open login window and the URL its cookies are read for.
pub struct LoginWindow {
    pub window: WebviewWindow,
    destroyed: Arc<AtomicBool>,
    cookie_url: Url,
    fallback_host: String,
}

impl LoginWindow {
    /// Wipes `profile`, since leftovers of a crashed attempt would otherwise log the user straight
    /// back in, then opens the platform's login page in it. `on_destroyed` runs on the main thread
    /// once the window is gone, whoever closed it; it must not block.
    pub fn open(
        app: &AppHandle,
        spec: &LoginWindowSpec,
        profile: &Path,
        on_destroyed: impl Fn() + Send + 'static,
    ) -> Result<Self, String> {
        remove_profile(profile)?;
        let url = Url::parse(spec.login_url).map_err(|error| error.to_string())?;
        let cookie_url = Url::parse(spec.cookie_url).map_err(|error| error.to_string())?;
        let fallback_host = cookie_url.host_str().unwrap_or_default().to_owned();
        let window = WebviewWindowBuilder::new(app, spec.label, WebviewUrl::External(url))
            .title(spec.title)
            .inner_size(960.0, 720.0)
            .center()
            .data_directory(profile.to_path_buf())
            // Keep the remote page on the web; it has no business with local or custom schemes.
            .on_navigation(|url| matches!(url.scheme(), "https" | "http"))
            .build()
            .map_err(|error| format!("could not open the login window: {error}"))?;
        let destroyed = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&destroyed);
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                flag.store(true, Ordering::SeqCst);
                on_destroyed();
            }
        });
        Ok(Self { window, destroyed, cookie_url, fallback_host })
    }

    pub fn is_destroyed(&self) -> bool {
        self.destroyed.load(Ordering::SeqCst)
    }

    /// The host a cookie without a domain was read from.
    pub fn fallback_host(&self) -> &str {
        &self.fallback_host
    }

    /// Reads the window's cookies every second until `check` returns a value; `None` once the
    /// window is gone. Runs on its own thread because reading cookies from the main thread or a
    /// synchronous command deadlocks on Windows (Tauri `Webview::cookies`).
    pub fn poll<T>(&self, mut check: impl FnMut(&[Cookie<'static>]) -> Option<T>) -> Result<Option<T>, String> {
        loop {
            thread::sleep(POLL_INTERVAL);
            if self.is_destroyed() {
                return Ok(None);
            }
            let cookies = match self.window.cookies_for_url(self.cookie_url.clone()) {
                Ok(cookies) => cookies,
                // The window was closed between the check and the read.
                Err(_) if self.is_destroyed() => return Ok(None),
                Err(error) => return Err(format!("could not read the login window's cookies: {error}")),
            };
            if let Some(found) = check(&cookies) {
                return Ok(Some(found));
            }
        }
    }

    /// The cookies as Netscape cookies.txt.
    pub fn netscape(&self, cookies: &[Cookie<'static>]) -> String {
        let lines: Vec<NetscapeCookie> =
            cookies.iter().map(|cookie| NetscapeCookie::from_webview(cookie, &self.fallback_host)).collect();
        format_netscape(&lines)
    }

    /// Closes the window unless the user already did, and waits for its WebView to go away so
    /// the profile can be wiped.
    pub fn shut(&self) {
        if !self.is_destroyed() {
            let _ = self.window.destroy();
            wait_until(&self.destroyed, DESTROY_WAIT);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cookie(domain: &str, name: &str, value: &str) -> NetscapeCookie {
        NetscapeCookie {
            domain: domain.to_owned(),
            path: "/".to_owned(),
            secure: false,
            http_only: false,
            expires: 0,
            name: name.to_owned(),
            value: value.to_owned(),
        }
    }

    #[test]
    fn formats_netscape_cookies() {
        let cookies = [
            NetscapeCookie { secure: true, http_only: true, expires: 1_798_761_600, ..cookie(".example.com", "session", "fake-1") },
            cookie("www.example.com", "theme", "dark"),
            NetscapeCookie { path: "/app".to_owned(), secure: true, ..cookie(".example.com", "csrf", "fake%2C2") },
        ];
        assert_eq!(
            format_netscape(&cookies),
            "# Netscape HTTP Cookie File\n\
             #HttpOnly_.example.com\tTRUE\t/\tTRUE\t1798761600\tsession\tfake-1\n\
             www.example.com\tFALSE\t/\tFALSE\t0\ttheme\tdark\n\
             .example.com\tTRUE\t/app\tTRUE\t0\tcsrf\tfake%2C2\n"
        );
    }

    #[test]
    fn drops_cookies_that_would_break_the_format() {
        let cookies = [
            cookie(".example.com", "bad", "a\tb"),
            cookie(".example.com", "bad\nname", "x"),
            cookie("", "nodomain", "x"),
            cookie(".example.com", "", "x"),
            cookie(".example.com", "good", ""),
        ];
        assert_eq!(format_netscape(&cookies), "# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tFALSE\t0\tgood\t\n");
        assert_eq!(format_netscape(&[]), "# Netscape HTTP Cookie File\n");
    }

    #[test]
    fn converts_webview_cookies_to_domain_cookies() {
        let expires = tauri::webview::cookie::time::OffsetDateTime::from_unix_timestamp(1_798_761_600).unwrap();
        let built = Cookie::build(("SESSDATA", "fake-value"))
            .domain(".example.com")
            .path("/")
            .secure(true)
            .http_only(true)
            .expires(expires)
            .build();
        let line = NetscapeCookie::from_webview(&built, "www.example.com");
        assert_eq!(line.domain, ".example.com");
        assert!(line.secure && line.http_only);
        assert_eq!(line.expires, 1_798_761_600);

        let host_only = Cookie::build(("theme", "dark")).domain("www.example.com").build();
        let line = NetscapeCookie::from_webview(&host_only, "fallback.example.com");
        assert_eq!(line.domain, ".www.example.com");
        assert_eq!((line.path.as_str(), line.expires, line.secure), ("/", 0, false));

        let no_domain = Cookie::new("a", "b");
        assert_eq!(NetscapeCookie::from_webview(&no_domain, "www.example.com").domain, ".www.example.com");
    }

    #[test]
    fn matches_a_site_and_its_subdomains_only() {
        for domain in ["example.com", ".example.com", "www.example.com", "A.Example.COM"] {
            assert!(is_site_domain(domain, "example.com"), "{domain}");
        }
        for domain in ["", ".", "notexample.com", "example.com.evil.test", "example.org"] {
            assert!(!is_site_domain(domain, "example.com"), "{domain}");
        }
    }

    #[test]
    fn removing_a_missing_profile_succeeds() {
        assert!(remove_profile(&std::env::temp_dir().join("amber-no-such-login-profile")).is_ok());
    }

    /// The login windows load remote pages and must get no IPC: the only capability file names
    /// the main window alone, and none grants by webview label or remote origin.
    #[test]
    fn login_windows_hold_no_capability() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let files: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(files, ["default.json"]);
        let capability: serde_json::Value = serde_json::from_str(&fs::read_to_string(dir.join("default.json")).unwrap()).unwrap();
        assert_eq!(capability["windows"], serde_json::json!(["main"]));
        assert!(capability.get("webviews").is_none());
        assert!(capability.get("remote").is_none());
        for label in [crate::bilibili_login::SPEC.label, crate::xiaohongshu_login::SPEC.label] {
            assert_ne!(label, "main");
        }
    }
}
