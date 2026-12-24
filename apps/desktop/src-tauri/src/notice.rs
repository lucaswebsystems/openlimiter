//! The one way a desktop notice is shown, and what became of it.

use std::sync::{Mutex, PoisonError};

/// How often one notice is offered to the desktop before it is given up.
pub const TRIES: u8 = 5;

/// Notices the desktop refused, held for the next pass. In memory only: they
/// are worth minutes, and what was saved about them never repeats them.
pub struct Refused<T>(Mutex<Vec<(T, u8)>>);

impl<T> Default for Refused<T> {
    fn default() -> Self {
        Self(Mutex::new(Vec::new()))
    }
}

impl<T> Refused<T> {
    pub fn is_empty(&self) -> bool {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).is_empty()
    }

    /// Offer what was refused before, then `fresh`. `offer` hears whether this
    /// is the last try and answers whether the notice is done with.
    pub fn pass(&self, fresh: impl IntoIterator<Item = T>, mut offer: impl FnMut(&T, bool) -> bool) {
        let mut waiting = std::mem::take(&mut *self.0.lock().unwrap_or_else(PoisonError::into_inner));
        waiting.extend(fresh.into_iter().map(|notice| (notice, TRIES)));
        waiting.retain_mut(|(notice, left)| {
            *left -= 1;
            !offer(notice, *left == 0) && *left > 0
        });
        self.0.lock().unwrap_or_else(PoisonError::into_inner).append(&mut waiting);
    }
}

/// Hand one notice to the desktop and wait for its answer: false when it was
/// refused, or when nothing answered in time.
///
/// The app id, the icon and the sound are what tauri-plugin-notification sent.
/// That plugin dropped the answer, and its page script asked the webview for a
/// permission no window here is granted.
///
/// macOS never says: notify-rust sends as its handle drops and keeps the
/// answer, so there true only means the notice was handed over.
#[cfg(not(test))]
pub fn show<R: tauri::Runtime>(app: &tauri::AppHandle<R>, title: &str, body: &str, sound: bool) -> bool {
    let mut notice = notify_rust::Notification::new();
    notice.summary(title).body(body).auto_icon();
    if sound {
        notice.sound_name("Default");
    }
    #[cfg(windows)]
    {
        // Windows shows nothing for an app id no installer registered, so a
        // build run out of its target folder goes without one.
        let built = tauri::utils::platform::current_exe().is_ok_and(|exe| {
            exe.parent().is_some_and(|folder| folder.ends_with("target/debug") || folder.ends_with("target/release"))
        });
        if !built {
            notice.app_id(&app.config().identifier);
        }
    }
    #[cfg(target_os = "macos")]
    let _ = notify_rust::set_application(if tauri::is_dev() { "com.apple.Terminal" } else { &app.config().identifier });
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = app;
    // A desktop with a stuck notice service may never answer. The caller
    // keeps the readings on screen, so it does not wait with it.
    let (answer, heard) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = answer.send(notice.show().is_ok());
    });
    heard.recv_timeout(std::time::Duration::from_secs(5)).unwrap_or(false)
}

/// A test never puts a notice on the real screen.
#[cfg(test)]
pub fn show<R: tauri::Runtime>(_: &tauri::AppHandle<R>, _: &str, _: &str, _: bool) -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refused_notice_comes_back_until_it_is_taken_or_given_up() {
        let refused = Refused::default();
        let mut asked = Vec::new();
        refused.pass(["first"], |notice, last| { asked.push((*notice, last)); false });
        assert!(!refused.is_empty());
        refused.pass(["second"], |notice, last| { asked.push((*notice, last)); *notice == "first" });
        assert_eq!(asked, [("first", false), ("first", false), ("second", false)]);
        let mut left = Vec::new();
        for _ in 0..TRIES * 2 {
            refused.pass([], |notice, last| { left.push((*notice, last)); false });
        }
        assert_eq!(left.len(), usize::from(TRIES - 1));
        assert_eq!(left.iter().filter(|(_, last)| *last).count(), 1);
        assert_eq!(left.last(), Some(&("second", true)));
        assert!(refused.is_empty());
    }
}
