use tauri::{
    plugin::{Builder, PluginHandle, TauriPlugin},
    Manager, Runtime,
};

pub struct Mobile<R: Runtime>(pub PluginHandle<R>);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("taskrail-mobile")
        .setup(|app, api| {
            let handle =
                api.register_android_plugin("app.taskrail.mobilebridge", "MobilePlugin")?;
            app.manage(Mobile(handle));
            Ok(())
        })
        .build()
}
