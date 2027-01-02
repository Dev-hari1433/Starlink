//! Hands the Java context to the libraries that ask Android for its network
//! settings. The app calls this before it starts the engine.
#![allow(unsafe_code)]

use std::{
    ffi::c_void,
    fs::File,
    os::fd::{FromRawFd, OwnedFd},
    path::Path,
    sync::OnceLock,
};

use jni::{
    EnvUnowned, JValue, JavaVM, jni_sig, jni_str,
    objects::{JClass, JObject},
    refs::Global,
};

/// `NativeBridge`, which other threads cannot find by its name.
static BRIDGE: OnceLock<(JavaVM, Global<JClass<'static>>)> = OnceLock::new();

/// See [`starlink_core::set_direct_opener`].
fn open_directly(path: &Path) -> Option<File> {
    let (vm, bridge) = BRIDGE.get()?;
    let path = path.to_str()?;
    let number = vm
        .attach_current_thread(|env| -> jni::errors::Result<i32> {
            let path = env.new_string(path)?;
            env.call_static_method(
                bridge,
                jni_str!("openPart"),
                jni_sig!("(Ljava/lang/String;)I"),
                &[JValue::Object(&path)],
            )?
            .i()
        })
        .inspect_err(|error| tracing::debug!(%error, "no direct way to the file"))
        .ok()?;
    // SAFETY: the Kotlin side detached the descriptor, so it is ours alone.
    (number >= 0).then(|| File::from(unsafe { OwnedFd::from_raw_fd(number) }))
}

/// `NativeBridge.install(context)` in Kotlin.
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_starlink_starlink_1app_NativeBridge_install<'local>(
    mut env: EnvUnowned<'local>,
    class: JClass<'local>,
    context: JObject<'local>,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        let bridge = env.new_global_ref(class)?;
        if BRIDGE.set((env.get_java_vm()?, bridge)).is_ok() {
            starlink_core::set_direct_opener(open_directly);
        }
        let vm = env.get_java_vm()?.get_raw().cast::<c_void>();
        let context = env.new_global_ref(context)?.into_raw().cast::<c_void>();
        // SAFETY: the virtual machine and the leaked global reference stay valid
        // until the process ends, and the app calls this once per process.
        unsafe { ndk_context::initialize_android_context(vm, context) };
        Ok(())
    })
    .resolve::<jni::errors::LogErrorAndDefault>();
}
