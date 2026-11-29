//! The bilibili login window. It shows passport.bilibili.com in a platform login window (see
//! `platform_login`), which holds no capability and so gets no IPC; the trusted Rust side watches
//! its cookie store and hands the login cookies to the main WebView once. The main WebView
//! also keeps the minimal login set in its own cookie store, solely so the bilibili player
//! iframe shows the account; the shell clears it again on request.
//!
//! On Windows the shell writes and deletes those cookies through WebView2's cookie manager
//! itself. The `cookie` crate reports `Domain` without its leading dot and wry hands that on
//! to WebView2, which treats `bilibili.com` as host-only, so wry's cookie API would store a
//! cookie that neither player.bilibili.com nor api.bilibili.com receives, and could not delete
//! a real `.bilibili.com` cookie. Reading still goes through wry: the dot does not matter there.
//!
//! Cookie names and values are never logged and never written anywhere by the shell (shell.log
//! gets counts only); the profile directory is wiped before and after every attempt.

use std::path::PathBuf;
#[cfg(windows)]
use std::sync::mpsc;
#[cfg(windows)]
use std::time::Duration;

use tauri::webview::Cookie;
use tauri::webview::cookie::SameSite;
use tauri::webview::cookie::time::OffsetDateTime;
use tauri::{AppHandle, Manager, Url, WebviewWindow};
#[cfg(windows)]
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_COOKIE_SAME_SITE_KIND_LAX, COREWEBVIEW2_COOKIE_SAME_SITE_KIND_NONE,
    COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT, ICoreWebView2_2, ICoreWebView2CookieManager,
};
#[cfg(windows)]
use windows_core::{HSTRING, Interface};

use crate::platform_login::{self, LoginCookies, LoginWindow, LoginWindowSpec, domain_of, log, path_of, remove_profile};

pub const SPEC: LoginWindowSpec = LoginWindowSpec {
    label: "bilibili-login",
    login_url: "https://passport.bilibili.com/login",
    cookie_url: "https://www.bilibili.com/",
    title: "bilibili",
    session_dir: "bilibili",
};
const REQUIRED_COOKIES: [&str; 2] = ["SESSDATA", "bili_jct"];
const MAIN_LABEL: &str = "main";
/// The minimal login set the main WebView receives for the player iframe.
const PLAYER_COOKIES: [&str; 4] = ["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5"];
/// Where the self-check after a sync looks: the host the player iframe loads from, and the
/// host it calls for the account.
const PLAYER_URL: &str = "https://player.bilibili.com/";
const API_URL: &str = "https://api.bilibili.com/";
const SITE_DOMAIN: &str = "bilibili.com";
/// Where the player set is written, whatever domain the login window reported: bilibili sets
/// its login cookies here, and the player and API hosts are subdomains of it. The leading dot
/// is what makes WebView2 store a domain cookie rather than a host-only one.
#[cfg(windows)]
const PLAYER_COOKIE_DOMAIN: &str = ".bilibili.com";
/// How long the calling thread waits for the main thread to run a cookie-manager call.
#[cfg(windows)]
const COOKIE_MANAGER_WAIT: Duration = Duration::from_secs(5);

/// bilibili.com itself or one of its subdomains; a leading dot is ignored, and lookalikes
/// such as `notbilibili.com` do not match.
fn is_bilibili_domain(domain: &str) -> bool {
    platform_login::is_site_domain(domain, SITE_DOMAIN)
}

/// Whether a login-window cookie belongs to the set the main WebView receives. The cookies
/// come from the spec's `cookie_url`, so one without a domain is a www.bilibili.com cookie and stays.
fn is_player_cookie(cookie: &Cookie<'_>) -> bool {
    PLAYER_COOKIES.contains(&cookie.name()) && domain_of(cookie).is_none_or(is_bilibili_domain)
}

/// How many of the player cookie names are present with a value.
fn count_player_cookies(cookies: &[Cookie<'static>]) -> usize {
    PLAYER_COOKIES
        .iter()
        .filter(|name| cookies.iter().any(|cookie| cookie.name() == **name && !cookie.value().is_empty()))
        .count()
}

/// A domainless cookie gets the host it was read from: wry cannot store a cookie without a
/// domain, and on Windows that host is where an earlier sync may have left a copy.
fn with_domain(cookie: &Cookie<'static>, fallback_host: &str) -> Cookie<'static> {
    let mut cookie = cookie.clone();
    if domain_of(&cookie).is_none() {
        cookie.set_domain(fallback_host.to_owned());
    }
    cookie
}

/// The same cookie, already expired: storing it makes the cookie store drop the original.
#[cfg(not(windows))]
fn expired(cookie: &Cookie<'static>) -> Cookie<'static> {
    let mut cookie = cookie.clone();
    cookie.set_value("");
    cookie.set_max_age(None);
    cookie.set_expires(OffsetDateTime::UNIX_EPOCH);
    cookie
}

/// The domain and host-only spellings of a domain, `[".x", "x"]`: WebView2 matches a cookie's
/// domain exactly, so deleting a cookie whose form is unknown takes both.
#[cfg(windows)]
fn domain_forms(domain: &str) -> [String; 2] {
    let bare = domain.strip_prefix('.').unwrap_or(domain);
    [format!(".{bare}"), bare.to_owned()]
}

/// The host-only domains a player cookie may already sit on in the main WebView: wry wrote the
/// set there, without the leading dot, before the shell wrote it itself. Such a copy reaches
/// neither the player nor the API host but would linger in the store.
#[cfg(windows)]
fn stale_domains(cookie: &Cookie<'_>) -> Vec<String> {
    let [_, bare] = domain_forms(PLAYER_COOKIE_DOMAIN);
    let mut domains = vec![bare];
    if let Some(own) = domain_of(cookie).filter(|own| !domains.iter().any(|known| known == own)) {
        domains.push(own.to_owned());
    }
    domains
}

/// Unix seconds the cookie expires at, `None` for a session cookie; `Max-Age` wins over
/// `Expires`, as in wry's own conversion.
#[cfg(windows)]
fn expires_at(cookie: &Cookie<'_>, now: OffsetDateTime) -> Option<i64> {
    match cookie.max_age() {
        Some(max_age) => Some(now.saturating_add(max_age).unix_timestamp()),
        None => cookie.expires_datetime().map(|at| at.unix_timestamp()),
    }
}

/// Runs `work` against the main WebView's cookie manager on the main thread and waits for its
/// result. `None` when the WebView is gone, the manager is unavailable or the main thread does
/// not answer in time. Must not be called on the main thread, which would wait for itself.
#[cfg(windows)]
fn with_cookie_manager<T: Send + 'static>(
    main: &WebviewWindow,
    work: impl FnOnce(&ICoreWebView2CookieManager) -> T + Send + 'static,
) -> Option<T> {
    let (sender, receiver) = mpsc::channel();
    main.with_webview(move |webview| {
        // SAFETY: plain COM calls on interfaces the live WebView hands out, on its own thread.
        let manager = unsafe { webview.controller().CoreWebView2() }
            .and_then(|core| core.cast::<ICoreWebView2_2>())
            .and_then(|core| unsafe { core.CookieManager() });
        // A dropped sender ends the wait at once.
        if let Ok(manager) = manager {
            let _ = sender.send(work(&manager));
        }
    })
    .ok()?;
    receiver.recv_timeout(COOKIE_MANAGER_WAIT).ok()
}

/// Writes one player cookie as a domain cookie on `PLAYER_COOKIE_DOMAIN`, after dropping the
/// host-only copies an earlier sync may have left.
#[cfg(windows)]
fn store_on_player_domain(manager: &ICoreWebView2CookieManager, cookie: &Cookie<'static>) -> windows_core::Result<()> {
    let name = HSTRING::from(cookie.name());
    let path = HSTRING::from(path_of(cookie));
    // SAFETY: plain COM calls with live string arguments, on the WebView's thread.
    unsafe {
        for domain in stale_domains(cookie) {
            // Best effort: nothing to delete is the usual case.
            let _ = manager.DeleteCookiesWithDomainAndPath(&name, &HSTRING::from(domain), &path);
        }
        let created =
            manager.CreateCookie(&name, &HSTRING::from(cookie.value()), &HSTRING::from(PLAYER_COOKIE_DOMAIN), &path)?;
        if let Some(expires) = expires_at(cookie, OffsetDateTime::now_utc()) {
            created.SetExpires(expires as f64)?;
        }
        if let Some(http_only) = cookie.http_only() {
            created.SetIsHttpOnly(http_only)?;
        }
        if let Some(same_site) = cookie.same_site() {
            created.SetSameSite(match same_site {
                SameSite::Lax => COREWEBVIEW2_COOKIE_SAME_SITE_KIND_LAX,
                SameSite::Strict => COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT,
                SameSite::None => COREWEBVIEW2_COOKIE_SAME_SITE_KIND_NONE,
            })?;
        }
        if let Some(secure) = cookie.secure() {
            created.SetIsSecure(secure)?;
        }
        manager.AddOrUpdateCookie(&created)
    }
}

/// Stores the player set in the main WebView; the number stored, `None` when unknown.
#[cfg(windows)]
fn store_player_cookies(main: &WebviewWindow, cookies: &[Cookie<'static>]) -> Option<usize> {
    let cookies = cookies.to_vec();
    with_cookie_manager(main, move |manager| {
        cookies.iter().filter(|cookie| store_on_player_domain(manager, cookie).is_ok()).count()
    })
}

#[cfg(not(windows))]
fn store_player_cookies(main: &WebviewWindow, cookies: &[Cookie<'static>]) -> Option<usize> {
    Some(cookies.iter().filter(|cookie| main.set_cookie((*cookie).clone()).is_ok()).count())
}

/// The main WebView's cookies on bilibili.com or one of its subdomains.
fn read_bilibili_cookies(main: &WebviewWindow) -> Result<Vec<Cookie<'static>>, String> {
    let cookies = main.cookies().map_err(|error| format!("could not read the main window's cookies: {error}"))?;
    Ok(cookies.into_iter().filter(|cookie| domain_of(cookie).is_some_and(is_bilibili_domain)).collect())
}

/// Deletes the main WebView's bilibili cookies in both domain forms, since the domain read
/// back has lost its dot. The caller counts what remains.
#[cfg(windows)]
fn remove_bilibili_cookies(main: &WebviewWindow) -> Result<(), String> {
    let cookies = read_bilibili_cookies(main)?;
    let _ = with_cookie_manager(main, move |manager| {
        for cookie in &cookies {
            let Some(domain) = domain_of(cookie) else { continue };
            let name = HSTRING::from(cookie.name());
            let path = HSTRING::from(path_of(cookie));
            for form in domain_forms(domain) {
                // SAFETY: a plain COM call with live string arguments, on the WebView's thread.
                let _ = unsafe { manager.DeleteCookiesWithDomainAndPath(&name, &HSTRING::from(form), &path) };
            }
        }
    });
    Ok(())
}

#[cfg(not(windows))]
fn remove_bilibili_cookies(main: &WebviewWindow) -> Result<(), String> {
    for cookie in read_bilibili_cookies(main)? {
        let _ = main.delete_cookie(cookie);
    }
    // The cookie crate reports a domain cookie without its leading dot, so a delete may not
    // match the stored cookie; overwriting it with an expired copy removes what is left.
    for cookie in read_bilibili_cookies(main)? {
        let _ = main.set_cookie(expired(&cookie));
    }
    Ok(())
}

/// How many player cookie names the main WebView would send to `url`, as text for the log.
fn present_for(main: &WebviewWindow, url: &str) -> String {
    Url::parse(url)
        .ok()
        .and_then(|url| main.cookies_for_url(url).ok())
        .map_or_else(|| "unknown".to_owned(), |found| count_player_cookies(&found).to_string())
}

/// Copies the minimal login set into the main WebView, then checks what the player's host
/// would receive. Runs on the login thread: the cookie APIs deadlock on the main thread on
/// Windows. A failure is logged and never fails the login, since yt-dlp gets its cookies
/// through the backend regardless.
fn sync_player_session(app: &AppHandle, cookies: &[Cookie<'static>], fallback_host: &str) {
    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
        log(app, "bilibili player session not synced: main window unavailable");
        return;
    };
    let kept: Vec<Cookie<'static>> =
        cookies.iter().filter(|cookie| is_player_cookie(cookie)).map(|cookie| with_domain(cookie, fallback_host)).collect();
    let stored = store_player_cookies(&main, &kept).map_or_else(|| "unknown".to_owned(), |stored| stored.to_string());
    // A cross-site iframe only receives cookies marked SameSite=None.
    let cross_site = kept.iter().filter(|cookie| cookie.same_site() == Some(SameSite::None)).count();
    let player = present_for(&main, PLAYER_URL);
    let api = present_for(&main, API_URL);
    let wanted = PLAYER_COOKIES.len();
    log(
        app,
        &format!(
            "bilibili player session synced: stored {stored} of {} cookies ({cross_site} SameSite=None); {player} of {wanted} present for the player, {api} of {wanted} for the API",
            kept.len()
        ),
    );
}

fn has_login(cookies: &[Cookie<'static>]) -> bool {
    REQUIRED_COOKIES
        .iter()
        .all(|required| cookies.iter().any(|cookie| cookie.name() == *required && !cookie.value().is_empty()))
}

fn run(app: &AppHandle, profile: PathBuf) -> Result<Option<String>, String> {
    if let Some(existing) = app.get_webview_window(SPEC.label) {
        let _ = existing.set_focus();
        return Err("the bilibili login window is already open".to_owned());
    }
    let login = LoginWindow::open(app, &SPEC, &profile, || {})?;
    let outcome = login.poll(|cookies| has_login(cookies).then(|| cookies.to_vec())).map(|found| {
        found.map(|cookies| {
            // Read, hand the player set to the main WebView, and only then wipe the login window.
            sync_player_session(app, &cookies, login.fallback_host());
            let _ = login.window.clear_all_browsing_data();
            login.netscape(&cookies)
        })
    });
    login.shut();
    drop(login);
    // Best effort: a profile that survives is wiped before the next attempt anyway.
    let _ = remove_profile(&profile);
    outcome
}

/// Opens the login window and resolves with Netscape cookies once `SESSDATA` and `bili_jct`
/// are present, or `None` when the user closes the window first.
#[tauri::command]
pub async fn open_bilibili_login(app: AppHandle) -> Result<Option<LoginCookies>, String> {
    let profile = platform_login::profile_dir(&app, &SPEC)?;
    tauri::async_runtime::spawn_blocking(move || run(&app, profile))
        .await
        .map_err(|error| format!("login task failed: {error}"))?
        .map(|cookies| cookies.map(|cookies| LoginCookies { cookies }))
}

fn clear_player_session(app: &AppHandle) -> Result<(), String> {
    let main = app.get_webview_window(MAIN_LABEL).ok_or("the main window is unavailable")?;
    remove_bilibili_cookies(&main)?;
    let remaining = read_bilibili_cookies(&main)?.len();
    log(app, &format!("bilibili player session cleared: {remaining} bilibili cookies remain"));
    if remaining == 0 { Ok(()) } else { Err(format!("{remaining} bilibili cookies could not be removed")) }
}

/// Removes every bilibili cookie from the main WebView: after the account is removed, all
/// credentials are reset, or a fresh login could not be stored. All names
/// go, not only the synced set, since the player iframe may have set cookies of its own.
#[tauri::command]
pub async fn clear_bilibili_player_session(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || clear_player_session(&app))
        .await
        .map_err(|error| format!("clear task failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_both_login_cookies() {
        let session = Cookie::new("SESSDATA", "fake");
        let csrf = Cookie::new("bili_jct", "fake");
        let other = Cookie::new("buvid3", "fake");
        assert!(!has_login(&[session.clone(), other.clone()]));
        assert!(!has_login(&[Cookie::new("SESSDATA", ""), csrf.clone()]));
        assert!(has_login(&[other, csrf, session]));
    }

    #[test]
    fn matches_bilibili_domains_only() {
        for domain in ["bilibili.com", ".bilibili.com", "www.bilibili.com", ".passport.bilibili.com", "Player.Bilibili.COM"] {
            assert!(is_bilibili_domain(domain), "{domain}");
        }
        for domain in ["", ".", "notbilibili.com", "bilibili.com.example.com", "example.com", "bilibili.cn"] {
            assert!(!is_bilibili_domain(domain), "{domain}");
        }
    }

    #[test]
    fn keeps_only_the_minimal_login_set_on_bilibili() {
        let on = |name: &str, domain: &str| Cookie::build((name.to_owned(), "fake")).domain(domain.to_owned()).build();
        for name in PLAYER_COOKIES {
            assert!(is_player_cookie(&on(name, ".bilibili.com")), "{name}");
            assert!(is_player_cookie(&on(name, "www.bilibili.com")), "{name}");
        }
        assert!(!is_player_cookie(&on("buvid3", ".bilibili.com")));
        assert!(!is_player_cookie(&on("sessdata", ".bilibili.com")));
        assert!(!is_player_cookie(&on("SESSDATA", ".example.com")));
        assert!(!is_player_cookie(&on("SESSDATA", "evilbilibili.com")));
        // Read from the spec's `cookie_url`, so a cookie without a domain is a www.bilibili.com cookie.
        assert!(is_player_cookie(&Cookie::new("SESSDATA", "fake")));
        assert!(is_player_cookie(&on("bili_jct", "")));
    }

    #[test]
    fn gives_a_domainless_cookie_its_host() {
        let filled = with_domain(&Cookie::new("SESSDATA", "fake"), "www.bilibili.com");
        assert_eq!(filled.domain(), Some("www.bilibili.com"));
        let kept = with_domain(&Cookie::build(("SESSDATA", "fake")).domain(".bilibili.com").build(), "www.bilibili.com");
        assert_eq!(kept.domain(), Some("bilibili.com"));
    }

    #[test]
    fn counts_player_cookie_names_with_a_value() {
        let cookies = [
            Cookie::new("SESSDATA", "fake"),
            Cookie::new("SESSDATA", "fake"),
            Cookie::new("bili_jct", ""),
            Cookie::new("DedeUserID", "fake"),
            Cookie::new("buvid3", "fake"),
        ];
        assert_eq!(count_player_cookies(&cookies), 2);
        assert_eq!(count_player_cookies(&[]), 0);
    }

    #[cfg(not(windows))]
    #[test]
    fn expires_a_cookie_without_changing_its_identity() {
        let original = Cookie::build(("SESSDATA", "fake")).domain(".bilibili.com").path("/").secure(true).build();
        let gone = expired(&original);
        assert_eq!((gone.name(), gone.domain(), gone.path(), gone.value()), ("SESSDATA", Some("bilibili.com"), Some("/"), ""));
        assert_eq!(gone.expires_datetime(), Some(OffsetDateTime::UNIX_EPOCH));
        assert_eq!(gone.max_age(), None);
    }

    #[cfg(windows)]
    #[test]
    fn writes_the_player_set_as_a_bilibili_domain_cookie() {
        assert!(PLAYER_COOKIE_DOMAIN.starts_with('.'));
        assert!(is_bilibili_domain(PLAYER_COOKIE_DOMAIN));
        for url in [PLAYER_URL, API_URL] {
            let host = Url::parse(url).unwrap().host_str().unwrap().to_owned();
            assert!(host.ends_with(PLAYER_COOKIE_DOMAIN), "{host}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn spells_a_domain_both_ways() {
        let both = [".bilibili.com".to_owned(), "bilibili.com".to_owned()];
        assert_eq!(domain_forms("bilibili.com"), both);
        assert_eq!(domain_forms(".bilibili.com"), both);
        assert_eq!(domain_forms("www.bilibili.com"), [".www.bilibili.com".to_owned(), "www.bilibili.com".to_owned()]);
    }

    #[cfg(windows)]
    #[test]
    fn finds_the_host_only_copies_an_earlier_sync_left() {
        let on = |domain: &str| Cookie::build(("SESSDATA", "fake")).domain(domain.to_owned()).build();
        assert_eq!(stale_domains(&on(".bilibili.com")), ["bilibili.com"]);
        assert_eq!(stale_domains(&on("bilibili.com")), ["bilibili.com"]);
        assert_eq!(stale_domains(&on("www.bilibili.com")), ["bilibili.com", "www.bilibili.com"]);
        assert_eq!(stale_domains(&Cookie::new("SESSDATA", "fake")), ["bilibili.com"]);
    }

    #[cfg(windows)]
    #[test]
    fn takes_the_expiry_from_max_age_first() {
        let now = OffsetDateTime::from_unix_timestamp(1_700_000_000).unwrap();
        let at = OffsetDateTime::from_unix_timestamp(1_798_761_600).unwrap();
        let max_age = tauri::webview::cookie::time::Duration::seconds(60);
        let both = Cookie::build(("SESSDATA", "fake")).max_age(max_age).expires(at).build();
        assert_eq!(expires_at(&both, now), Some(1_700_000_060));
        assert_eq!(expires_at(&Cookie::build(("SESSDATA", "fake")).expires(at).build(), now), Some(1_798_761_600));
        assert_eq!(expires_at(&Cookie::new("SESSDATA", "fake"), now), None);
    }

    #[test]
    fn keeps_the_login_window_spec() {
        assert_eq!(
            (SPEC.label, SPEC.login_url, SPEC.cookie_url, SPEC.title, SPEC.session_dir),
            ("bilibili-login", "https://passport.bilibili.com/login", "https://www.bilibili.com/", "bilibili", "bilibili")
        );
    }
}
