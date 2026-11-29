//! The xiaohongshu login window: www.xiaohongshu.com in a platform login window (see
//! `platform_login`), with no capability and so no IPC. Unlike bilibili the shell cannot tell a
//! login from a visitor session by cookie names, since the site hands visitors a `web_session`
//! too; it only reports candidates, and the backend decides by asking the platform. So the window
//! stays open across candidates until the main window closes it or the user does.
//!
//! A candidate is the moment `web_session` holds a value it did not hold at the first look after
//! the window opened (absent counts as a value) and that no earlier candidate of this window had.
//! Only SHA-256 digests of those values are kept for the comparison. Candidates go to the main
//! WebView alone: nothing is synced into its cookie store, and cookie names and values are never
//! logged.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;

use sha2::{Digest, Sha256};
use tauri::webview::Cookie;
use tauri::{AppHandle, Manager};

use crate::platform_login::{self, LoginCookies, LoginWindow, LoginWindowSpec, domain_of, log, remove_profile};

pub const SPEC: LoginWindowSpec = LoginWindowSpec {
    label: "xiaohongshu-login",
    login_url: "https://www.xiaohongshu.com/explore",
    cookie_url: "https://www.xiaohongshu.com/",
    title: "xiaohongshu",
    session_dir: "xiaohongshu",
};
/// Only cookies on this site and its subdomains are handed over.
const SITE_DOMAIN: &str = "xiaohongshu.com";
/// The site's session cookie; it changes when a visitor logs in.
const SESSION_COOKIE: &str = "web_session";

/// Tracks the session cookie of one window. Values are compared by digest only.
#[derive(Default)]
struct Candidates {
    /// The value at the first look, `Some(None)` when the cookie was absent.
    baseline: Option<Option<Vec<u8>>>,
    handed_out: Vec<Vec<u8>>,
}

impl Candidates {
    /// Records the session cookie's current value (`None` when absent or empty) and says whether
    /// it makes a new candidate. The first call only sets the baseline.
    fn offer(&mut self, session: Option<&str>) -> bool {
        let current = session.filter(|value| !value.is_empty()).map(|value| Sha256::digest(value.as_bytes()).to_vec());
        let Some(baseline) = &self.baseline else {
            self.baseline = Some(current);
            return false;
        };
        let Some(current) = current else { return false };
        if baseline.as_ref() == Some(&current) || self.handed_out.contains(&current) {
            return false;
        }
        self.handed_out.push(current);
        true
    }
}

/// The cookies on xiaohongshu.com or one of its subdomains. The cookies come from the spec's
/// `cookie_url`, so one without a domain is a www.xiaohongshu.com cookie and stays.
fn site_cookies(cookies: &[Cookie<'static>]) -> Vec<Cookie<'static>> {
    cookies
        .iter()
        .filter(|cookie| domain_of(cookie).is_none_or(|domain| platform_login::is_site_domain(domain, SITE_DOMAIN)))
        .cloned()
        .collect()
}

fn session_value<'a>(cookies: &'a [Cookie<'static>]) -> Option<&'a str> {
    cookies.iter().find(|cookie| cookie.name() == SESSION_COOKIE).map(|cookie| cookie.value())
}

struct Session {
    id: u64,
    login: LoginWindow,
    profile: PathBuf,
    candidates: Mutex<Candidates>,
}

impl Session {
    /// Waits for the next candidate as Netscape cookies; `None` once the window is gone.
    fn next_candidate(&self, app: &AppHandle) -> Result<Option<String>, String> {
        let found = self.login.poll(|cookies| {
            let kept = site_cookies(cookies);
            let fresh = lock(&self.candidates).offer(session_value(&kept));
            fresh.then_some(kept)
        })?;
        Ok(found.map(|cookies| {
            log(app, &format!("xiaohongshu login candidate: {} cookies", cookies.len()));
            self.login.netscape(&cookies)
        }))
    }

    /// Closes the window if it is still open and wipes its profile.
    fn discard(&self, app: &AppHandle) {
        if !self.login.is_destroyed() {
            let _ = self.login.window.clear_all_browsing_data();
        }
        self.login.shut();
        if let Err(error) = remove_profile(&self.profile) {
            // Wiped before the next window opens anyway.
            log(app, &format!("xiaohongshu login profile not removed: {error}"));
        }
    }
}

/// The open window, if any. Opening, closing and the cleanup after the user closes the window
/// all hold the lock, so a new window never shares its profile with one being wiped.
#[derive(Default)]
pub struct XiaohongshuLogin {
    session: Mutex<Option<Arc<Session>>>,
    next_id: AtomicU64,
}

/// A poisoned lock only means another command panicked; the state it guards stays usable.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl XiaohongshuLogin {
    /// The open window, focused, or a new one.
    fn open_or_focus(&self, app: &AppHandle) -> Result<Arc<Session>, String> {
        let mut current = lock(&self.session);
        if let Some(session) = current.as_ref().filter(|session| !session.login.is_destroyed()) {
            let _ = session.login.window.set_focus();
            return Ok(Arc::clone(session));
        }
        // The user closed the previous window and its cleanup has not run yet.
        if let Some(stale) = current.take() {
            stale.discard(app);
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let profile = platform_login::profile_dir(app, &SPEC)?;
        let handle = app.clone();
        let login = LoginWindow::open(app, &SPEC, &profile, move || {
            let app = handle.clone();
            // The handler runs on the main thread; wiping the profile waits on the file system.
            thread::spawn(move || app.state::<XiaohongshuLogin>().closed_by_user(&app, id));
        })?;
        let session = Arc::new(Session { id, login, profile, candidates: Mutex::new(Candidates::default()) });
        *current = Some(Arc::clone(&session));
        Ok(session)
    }

    /// The window `id` is gone; wipes its profile unless the close command already did or a
    /// newer window has taken its place.
    fn closed_by_user(&self, app: &AppHandle, id: u64) {
        let mut current = lock(&self.session);
        if current.as_ref().is_some_and(|session| session.id == id)
            && let Some(session) = current.take()
        {
            session.discard(app);
        }
    }

    fn current(&self) -> Option<Arc<Session>> {
        lock(&self.session).clone()
    }

    fn close(&self, app: &AppHandle) -> Result<(), String> {
        let mut current = lock(&self.session);
        match current.take() {
            Some(session) => session.discard(app),
            // Nothing open: still wipe what an earlier run may have left.
            None => {
                if let Err(error) = remove_profile(&platform_login::profile_dir(app, &SPEC)?) {
                    log(app, &format!("xiaohongshu login profile not removed: {error}"));
                }
            }
        }
        Ok(())
    }
}

async fn blocking<T: Send + 'static>(
    app: AppHandle,
    work: impl FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || work(&app))
        .await
        .map_err(|error| format!("login task failed: {error}"))?
}

/// Opens the login window, or focuses the open one, and resolves with the first candidate login
/// as Netscape cookies, or `None` when the user closes the window first. The window stays open.
#[tauri::command]
pub async fn xiaohongshu_login_open(app: AppHandle) -> Result<Option<LoginCookies>, String> {
    blocking(app, |app| {
        let session = app.state::<XiaohongshuLogin>().open_or_focus(app)?;
        session.next_candidate(app)
    })
    .await
    .map(|cookies| cookies.map(|cookies| LoginCookies { cookies }))
}

/// The open window's next candidate login, or `None` once the user closes it; an error when no
/// window is open.
#[tauri::command]
pub async fn xiaohongshu_login_wait(app: AppHandle) -> Result<Option<LoginCookies>, String> {
    blocking(app, |app| {
        let session =
            app.state::<XiaohongshuLogin>().current().ok_or("the xiaohongshu login window is not open")?;
        session.next_candidate(app)
    })
    .await
    .map(|cookies| cookies.map(|cookies| LoginCookies { cookies }))
}

/// Closes the login window, if open, and wipes its session; closing twice is harmless.
#[tauri::command]
pub async fn xiaohongshu_login_close(app: AppHandle) -> Result<(), String> {
    blocking(app, |app| app.state::<XiaohongshuLogin>().close(app)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_cookie_appearing_after_an_empty_start_is_a_candidate() {
        let mut candidates = Candidates::default();
        assert!(!candidates.offer(None));
        assert!(!candidates.offer(None));
        assert!(!candidates.offer(Some("")));
        assert!(candidates.offer(Some("fake-login")));
        assert!(!candidates.offer(Some("fake-login")));
    }

    #[test]
    fn an_unchanged_session_cookie_is_never_a_candidate() {
        let mut candidates = Candidates::default();
        assert!(!candidates.offer(Some("fake-visitor")));
        for _ in 0..3 {
            assert!(!candidates.offer(Some("fake-visitor")));
        }
        // Gone and back again is still the value the window started with.
        assert!(!candidates.offer(None));
        assert!(!candidates.offer(Some("fake-visitor")));
    }

    #[test]
    fn every_new_value_is_a_candidate_once() {
        let mut candidates = Candidates::default();
        assert!(!candidates.offer(Some("fake-visitor")));
        assert!(candidates.offer(Some("fake-first")));
        assert!(candidates.offer(Some("fake-second")));
        // A value handed out before, or the baseline, does not come back as a candidate.
        assert!(!candidates.offer(Some("fake-first")));
        assert!(!candidates.offer(Some("fake-visitor")));
        assert!(!candidates.offer(None));
        assert!(!candidates.offer(Some("fake-second")));
        assert!(candidates.offer(Some("fake-third")));
    }

    #[test]
    fn the_first_look_only_sets_the_baseline() {
        let mut candidates = Candidates::default();
        assert!(!candidates.offer(Some("fake-already-there")));
        assert!(candidates.handed_out.is_empty());
    }

    #[test]
    fn keeps_only_xiaohongshu_cookies() {
        let on = |name: &str, domain: &str| Cookie::build((name.to_owned(), "fake")).domain(domain.to_owned()).build();
        let cookies = vec![
            on("web_session", ".xiaohongshu.com"),
            on("a1", "www.xiaohongshu.com"),
            on("theme", "edith.Xiaohongshu.COM"),
            on("web_session", "notxiaohongshu.com"),
            on("web_session", "xiaohongshu.com.example.com"),
            on("other", ".example.com"),
            Cookie::new("webId", "fake"),
        ];
        let kept = site_cookies(&cookies);
        let names: Vec<&str> = kept.iter().map(|cookie| cookie.name()).collect();
        assert_eq!(names, ["web_session", "a1", "theme", "webId"]);
    }

    #[test]
    fn finds_the_session_cookie_on_the_site_only() {
        let on = |domain: &str, value: &str| {
            Cookie::build((SESSION_COOKIE, value.to_owned())).domain(domain.to_owned()).build()
        };
        let lookalike_first = vec![on("evilxiaohongshu.com", "fake-foreign"), on(".xiaohongshu.com", "fake-own")];
        assert_eq!(session_value(&site_cookies(&lookalike_first)), Some("fake-own"));
        assert_eq!(session_value(&site_cookies(&[on("evilxiaohongshu.com", "fake-foreign")])), None);
    }

    #[test]
    fn keeps_the_login_window_spec() {
        assert_eq!(
            (SPEC.label, SPEC.login_url, SPEC.cookie_url, SPEC.title, SPEC.session_dir),
            (
                "xiaohongshu-login",
                "https://www.xiaohongshu.com/explore",
                "https://www.xiaohongshu.com/",
                "xiaohongshu",
                "xiaohongshu"
            )
        );
        assert_ne!(SPEC.label, crate::bilibili_login::SPEC.label);
        assert_ne!(SPEC.session_dir, crate::bilibili_login::SPEC.session_dir);
    }

    #[test]
    fn formats_a_candidate_as_netscape_cookies() {
        let session = Cookie::build((SESSION_COOKIE, "fake-session")).domain(".xiaohongshu.com").path("/").build();
        let line = platform_login::NetscapeCookie::from_webview(&session, "www.xiaohongshu.com");
        assert_eq!(
            platform_login::format_netscape(&[line]),
            "# Netscape HTTP Cookie File\n.xiaohongshu.com\tTRUE\t/\tFALSE\t0\tweb_session\tfake-session\n"
        );
    }
}
