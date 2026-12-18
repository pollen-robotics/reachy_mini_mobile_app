use tauri::{plugin::TauriPlugin, Runtime};

#[derive(serde::Serialize, serde::Deserialize)]
pub struct LocalNetworkStatus {
    status: String,
}

#[cfg(target_os = "android")]
struct AndroidLocalNetwork<R: Runtime>(tauri::plugin::PluginHandle<R>);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("local-network-permission")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Manager;
                let handle = api.register_android_plugin(
                    "com.pollen_robotics.reachy_mini",
                    "LocalNetworkPermissionPlugin",
                )?;
                app.manage(AndroidLocalNetwork(handle));
            }
            #[cfg(not(target_os = "android"))]
            let _ = (app, api);
            Ok(())
        })
        .build()
}

#[tauri::command]
pub async fn prepare_local_connection<R: Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<LocalNetworkStatus, String> {
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        app.state::<AndroidLocalNetwork<R>>()
            .0
            .run_mobile_plugin_async("prepareLocalConnection", ())
            .await
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(LocalNetworkStatus {
            status: "notRequired".to_owned(),
        })
    }
}
