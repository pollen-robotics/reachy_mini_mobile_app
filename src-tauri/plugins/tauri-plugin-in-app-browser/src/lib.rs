//! Open a web page in the system's in-app browser.
//!
//! iOS presents an `SFSafariViewController`, Android a Chrome Custom Tab.
//! Both run outside the app's WebView, so they load plain-HTTP pages on the
//! LAN that the WebView refuses (mixed content from `tauri://localhost` on
//! iOS, cleartext traffic in Android release builds), and both keep the user
//! inside the app with a close button. Desktop has neither and gets
//! `Error::Unsupported`.

use serde::Serialize;
use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "com.pollen_robotics.inappbrowser";

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_in_app_browser);

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("no in-app browser on this platform")]
    Unsupported,
    #[error("only http and https pages can be opened")]
    InvalidUrl,
    #[cfg(mobile)]
    #[error(transparent)]
    PluginInvoke(#[from] tauri::plugin::mobile::PluginInvokeError),
}

impl Serialize for Error {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

#[derive(Serialize)]
struct OpenArgs {
    url: String,
}

struct InAppBrowser<R: Runtime> {
    #[cfg(mobile)]
    handle: tauri::plugin::PluginHandle<R>,
    #[cfg(not(mobile))]
    _runtime: std::marker::PhantomData<fn() -> R>,
}

#[tauri::command]
async fn open<R: Runtime>(app: tauri::AppHandle<R>, url: String) -> Result<(), Error> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(Error::InvalidUrl);
    }
    let state = app.state::<InAppBrowser<R>>();
    #[cfg(mobile)]
    {
        state
            .handle
            .run_mobile_plugin::<()>("open", OpenArgs { url })?;
        Ok(())
    }
    #[cfg(not(mobile))]
    {
        let _ = (state, OpenArgs { url });
        Err(Error::Unsupported)
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("in-app-browser")
        .invoke_handler(tauri::generate_handler![open])
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            let state = InAppBrowser {
                handle: api.register_android_plugin(PLUGIN_IDENTIFIER, "InAppBrowserPlugin")?,
            };
            #[cfg(target_os = "ios")]
            let state = InAppBrowser {
                handle: api.register_ios_plugin(init_plugin_in_app_browser)?,
            };
            #[cfg(not(mobile))]
            let state = {
                let _ = api;
                InAppBrowser::<R> {
                    _runtime: std::marker::PhantomData,
                }
            };
            app.manage(state);
            Ok(())
        })
        .build()
}
